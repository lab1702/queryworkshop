/** The scripts Object Explorer's right-click menu writes for a table or a view, and what those for a macro share with them. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { joinScript, splitScript } from '../shared/batches'
import { PREVIEW_ROWS } from '../shared/files'
import { nameInSql, quotedName as ident } from '../shared/names'
import type { CellValue, ScriptAction } from '../shared/protocol'
import { errorText } from '../shared/text'
import { sameTokens, trimBlanks, withoutBlanks } from '../shared/tokens'
import { UNSURE_COLUMNS, commentsAgain, namesInView, orReplace, ownColumns, viewParts } from './replacing'
import { rowsOf } from './rows'
import { literal } from './text'
import { onTable, readSurroundings, triggerParts, withoutDatabase } from './triggers'

/**
 * Writes a script for a table or view, as Object Explorer's right-click menu
 * offers. Names are qualified with database and schema, so the script means
 * the same whichever database it is run in. CREATE is the exception, also with
 * OR REPLACE: DuckDB reports it relative to the object's database, so that it can
 * make the object again in another. What was said of it with COMMENT ON is said again.
 */
export async function scriptObject(
  connection: DuckDBConnection,
  request: { action: ScriptAction; database: string; schema: string; name: string }
): Promise<string> {
  const { action, database, schema, name } = request
  const rows = (sql: string, values = [database, schema, name]): Promise<CellValue[][]> => rowsOf(connection, sql, values)

  // DuckDB's own functions are named in full throughout, for the reason `readVocabulary` gives.
  const found = await rows(
    `SELECT 'table', sql, comment FROM system.main.duckdb_tables() WHERE database_name = $1 AND schema_name = $2 AND table_name = $3
     UNION ALL
     SELECT 'view', sql, comment FROM system.main.duckdb_views() WHERE database_name = $1 AND schema_name = $2 AND view_name = $3`
  )
  if (found.length === 0) {
    throw new Error(`"${schema}.${name}" no longer exists in "${database}". Refresh Object Explorer.`)
  }
  const [kind, createSql, comment] = found[0] as [string, string | null, string | null]

  const quote = await quoter(connection)
  const target = [database, schema, name].map(quote).join('.')
  const format = (sql: string): Promise<string> => formatted(connection, sql)
  const columns = async (): Promise<{ name: string; type: string }[]> => {
    const listed = await rows(
      `SELECT column_name, data_type FROM system.main.duckdb_columns()
       WHERE database_name = $1 AND schema_name = $2 AND table_name = $3 ORDER BY column_index ASC`
    )
    // DuckDB lists none for some views, as those of a SQLite file: it is asked what the view gives. Where it cannot say, as for
    // a view whose table is gone, there are none, and running what is written then says why.
    const known = listed.length > 0 ? listed : await viewColumns().catch(() => [])
    return known.map(([column, type]) => ({ name: String(column), type: String(type) }))
  }
  /**
   * The names and types of a view's columns. Fails for a view that no longer works, as when its table has gone. DuckDB looks at
   * what the view reads for it, which can be a file far away: it is asked only where the catalog lists none, and never for
   * a script with the CREATE statement. Of a SQLite file, whose views those are, DuckDB has looked at all of them by then:
   * it does so when it lists them.
   */
  const viewColumns = (): Promise<CellValue[][]> =>
    rows('SELECT name, type FROM system.main.pragma_table_info($1) ORDER BY cid ASC', [[database, schema, name].map(ident).join('.')])

  /** The columns that can be given a comment, with the one each has. What a view reads is not looked at for them. */
  const commentedColumns = async (): Promise<ReturnType<typeof ownColumns<{ name: string; comment: CellValue }>>> => {
    const listed = (
      await rows(
        `SELECT column_name, comment FROM system.main.duckdb_columns()
         WHERE database_name = $1 AND schema_name = $2 AND table_name = $3 ORDER BY column_index ASC`
      )
    ).map(([column, said]) => ({ name: String(column), comment: said }))
    if (kind === 'table' || listed.every((column) => typeof column.comment !== 'string')) return { own: listed, unsure: false }
    const parts = viewParts(createSql ?? '')
    if (!parts) return ownColumns(listed, [])
    // Where it can make nothing of the query, its names are not known.
    const [[tree]] = await rows('SELECT CAST(system.main.json_serialize_sql(CAST($1 AS VARCHAR)) AS VARCHAR)', [parts.query]).catch(() => [['{}']])
    return ownColumns(listed, namesInView(parts.names, String(tree), listed.length))
  }

  switch (action) {
    case 'selectTop':
      return `SELECT * FROM ${target} LIMIT ${PREVIEW_ROWS};`
    case 'summarize': {
      const known = await columns()
      return known.length > 0 ? summarizeQuery(target, known, quote) : `SUMMARIZE ${target};`
    }
    case 'drop':
      return `DROP ${kind === 'view' ? 'VIEW' : 'TABLE'} ${target};`
    case 'select': {
      // One column per line, as SSMS writes it, so columns are easy to remove.
      const list = (await columns()).map((column) => quote(column.name)).join(',\n       ')
      return `SELECT ${list || '*'}\nFROM ${target};`
    }
    case 'insert': {
      if (kind !== 'table') throw new Error(`"${schema}.${name}" is a view; rows cannot be inserted into it.`)
      const writable: { name: string; type: string }[] = []
      for (const column of await columns()) {
        // A generated column takes no value. DuckDB's catalog does not mark
        // them, but it refuses to plan an insert into one. Nothing is run.
        try {
          const probe = await connection.prepare(`INSERT INTO ${target} (${quote(column.name)}) VALUES (NULL)`)
          probe.destroySync()
          writable.push(column)
        } catch (error) {
          if (!/generated column/i.test(errorText(error))) writable.push(column)
        }
      }
      const names = writable.map((column) => quote(column.name)).join(', ')
      // SSMS-style placeholders, to be replaced with values. What is in them comes from the database,
      // which may not be the user's: written as it is, a name could hold a quote or a comment that
      // swallows the rest of the script, or a line "GO" and a batch of its own after it.
      const values = writable.map((column) => `<${placeholderName(column.name)}, ${placeholderType(column.type)}>`).join(', ')
      return separatorsQuoted(`INSERT INTO ${target} (${names})\nVALUES (${values});`)
    }
    case 'create':
    case 'createOrReplace': {
      const replacing = action === 'createOrReplace'
      if (replacing && kind !== 'view') throw new Error(`"${schema}.${name}" is a table; replacing it would delete its rows.`)
      if (typeof createSql !== 'string' || createSql.trim() === '') {
        throw new Error(`DuckDB has no CREATE statement for "${schema}.${name}".`)
      }
      const statements = [createSql]
      const commentedIndexes: { name: string; comment: CellValue }[] = []
      if (kind === 'table') {
        const indexes = await rows(
          `SELECT sql, index_name, comment FROM system.main.duckdb_indexes()
           WHERE database_name = $1 AND schema_name = $2 AND table_name = $3 AND sql IS NOT NULL
           ORDER BY system.main.lower(index_name) ASC, index_name ASC`
        )
        for (const [sql, index, said] of indexes) {
          statements.push(String(sql))
          commentedIndexes.push({ name: String(index), comment: said })
        }
      }
      // DuckDB writes "schema.name". If a database has the schema's name too,
      // that is ambiguous and the script would not run: name the database as well.
      // Only the object's own name is seen to. What a view's query names is written the
      // same way and is left as it is, since finding the names in it would take a parser:
      // a view that selects from its own schema still gives a script that has to be
      // touched up by hand when that schema shares its name with a database.
      const inFull = await schemaIsDatabase(connection, schema)
      if (inFull) {
        for (const [index, statement] of statements.entries()) {
          const lead = index > 0 ? ' ON ' : kind === 'view' ? 'CREATE VIEW ' : 'CREATE TABLE '
          // What DuckDB writes after the name: a table's columns at once, a view's after a space, or its AS.
          const next = kind === 'view' ? ' ' : '('
          // Whichever way DuckDB spelled the two names; anything else is left alone.
          for (const spelling of [schema, ident(schema)].flatMap((s) => [name, ident(name)].map((n) => `${s}.${n}`))) {
            const at = statement.indexOf(`${lead}${spelling}${next}`)
            if (index === 0 ? at !== 0 : at === -1) continue
            statements[index] = `${statement.slice(0, at)}${lead}${target}${statement.slice(at + lead.length + spelling.length)}`
            break
          }
        }
      }
      const laidOut: string[] = []
      for (const statement of statements) laidOut.push(await format(statement))
      if (kind === 'table') {
        const triggers = await rows(
          `SELECT sql FROM system.main.duckdb_triggers()
           WHERE database_name = $1 AND schema_name = $2 AND table_name = $3 AND sql IS NOT NULL
           ORDER BY system.main.lower(trigger_name) ASC, trigger_name ASC`
        )
        const on = [...(inFull ? [database, schema] : createdIn(database, schema)), name].map(quote).join('.')
        const around = triggers.length > 0 ? await readSurroundings(connection, database, quote(database)) : undefined
        for (const [sql] of triggers) laidOut.push(await formattedTrigger(connection, onTable(withoutDatabase(String(sql), database, around), on)))
      }
      if (replacing) laidOut[0] = orReplace(laidOut[0])
      // Of a new object under the name its CREATE has for it, which is of whichever database the script is run in. What is
      // replaced is where it was, and named in full.
      const called = (own: string): string => [...(replacing || inFull ? [database, schema] : createdIn(database, schema)), own].map(quote).join('.')
      const columnComments = await commentedColumns()
      const comments = commentsAgain([
        { on: `${kind === 'view' ? 'VIEW' : 'TABLE'} ${called(name)}`, comment },
        ...columnComments.own.map((column) => ({ on: `COLUMN ${called(name)}.${quote(column.name)}`, comment: column.comment })),
        ...commentedIndexes.map((index) => ({ on: `INDEX ${called(index.name)}`, comment: index.comment }))
      ])
      if (columnComments.unsure) comments.unshift(UNSURE_COLUMNS)
      if (comments.length > 0) laidOut.push(comments.join('\n'))
      // DuckDB writes the names in its CREATE statements as they were typed, and the formatter
      // puts a column of a view's query on a line of its own: a name "go" could be left alone there.
      return separatorsQuoted(laidOut.join('\n\n'))
    }
  }
}

/**
 * What comes before a name in the CREATE statements DuckDB writes: nothing for what is in main or is temporary, else
 * the schema.
 */
export function createdIn(database: string, schema: string): string[] {
  return database === 'temp' || schema === 'main' ? [] : [schema]
}

/**
 * Lower-case words that need quotes to be used as a name, read from DuckDB when first needed and
 * kept for the connection they were read on.
 */
const keywordsOf = new WeakMap<DuckDBConnection, Set<string>>()

/** Writes a name as it is when DuckDB reads it as that name, and in double quotes otherwise. */
export async function quoter(connection: DuckDBConnection): Promise<(identifier: string) => string> {
  let keywords = keywordsOf.get(connection)
  if (!keywords) {
    // Words that cannot stand as a name without quotes. Words DuckDB lists as unreserved can.
    const words = await rowsOf(
      connection,
      `SELECT keyword_name FROM system.main.duckdb_keywords() WHERE keyword_category <> 'unreserved'`
    )
    keywords = new Set(words.map(([word]) => String(word).toLowerCase()))
    keywordsOf.set(connection, keywords)
  }
  const reserved = keywords
  return (identifier) => nameInSql(identifier, reserved)
}

/** Whether a database has the name of a schema, so that "schema.name" could mean either. */
export async function schemaIsDatabase(connection: DuckDBConnection, schema: string): Promise<boolean> {
  const rows = await rowsOf(
    connection,
    'SELECT 1 FROM system.main.duckdb_databases() WHERE system.main.lower(database_name) = system.main.lower($1) LIMIT 1',
    [schema]
  )
  return rows.length > 0
}

/**
 * A statement laid out by DuckDB's own formatter, `duckdb_format_sql`, or as it was. The formatter
 * upper-cases a name that is also a keyword (a column called "first"), which would rename it in a
 * new table: its layout is used only when layout is all it changed.
 */
export async function formatted(connection: DuckDBConnection, sql: string): Promise<string> {
  const result = (await rowsOf(connection, 'SELECT system.main.duckdb_format_sql($1)', [sql]))[0]?.[0]
  if (typeof result !== 'string') return sql
  return sameTokens(sql, result) && withoutBlanks(sql) === withoutBlanks(result) ? trimBlanks(result) : sql
}

/** The CREATE statement of a trigger laid out: DuckDB's formatter would begin a line at the INSERT of AFTER INSERT. */
export async function formattedTrigger(connection: DuckDBConnection, sql: string): Promise<string> {
  const [head, body] = triggerParts(sql)
  return body === '' ? head : `${head}\n${await formatted(connection, body)}`
}

/**
 * Puts a name "go" that stands alone on a line in double quotes, where it
 * would otherwise read as a batch separator. Its spelling is kept, and a
 * quoted name is the same name to DuckDB.
 */
export function separatorsQuoted(sql: string): string {
  const parts = splitScript(sql)
  if (!parts.some((part) => part.kind === 'separator')) return sql
  return joinScript(
    parts.map((part) =>
      part.kind === 'separator' ? { ...part, text: part.text.replace(/go/i, (word) => `"${word}"`) } : part
    )
  )
}

/**
 * A column's name for a placeholder of Script as INSERT: as it is when it is
 * made of letters, digits, underscores and spaces, which is to say nearly
 * always, and in double quotes otherwise.
 */
export function placeholderName(name: string): string {
  return /^[\p{L}\p{N}_ ]+$/u.test(name) ? name : ident(name)
}

/**
 * A column's type as DuckDB writes it, for a placeholder of Script as INSERT.
 * Kept as it is when it holds no more than words, numbers, brackets and commas
 * and strings or quoted names that end on the line they start on: then it can
 * neither end the placeholder nor leave a string or a comment open. Anything
 * else, as the name of a type of the user's own, is put in double quotes.
 */
export function placeholderType(type: string): string {
  // A string's closing quote may not be followed by another: a doubled quote is always one inside the
  // string. That is how SQL reads it, and it leaves the pattern one way to match. With two, a crafted
  // name of many doubled quotes would keep the test busy for as long as anyone cared to wait.
  return /^(?:[A-Za-z0-9_ .,()[\]]|'(?:[^'\\\r\n]|'')*'(?!')|"(?:[^"\\\r\n]|"")*"(?!"))*$/.test(type) ? type : ident(type)
}

/** The column types SUMMARIZE averages and takes the standard deviation of, as duckdb_columns() names them. */
const SUMMARIZED_NUMBERS = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|DECIMAL\(\d+,\d+\))$/

/** And those it averages but takes no standard deviation of. Not TIME_NS, an INTERVAL or a BIGNUM. */
const SUMMARIZED_TIMES = /^(DATE|TIME|TIME WITH TIME ZONE|TIMESTAMP|TIMESTAMP_S|TIMESTAMP_MS|TIMESTAMP_NS|TIMESTAMP WITH TIME ZONE)$/

/**
 * The query DuckDB 2.0 runs for `SUMMARIZE target`, written out: the same rows, in the same
 * columns of the same types. SUMMARIZE calls min, avg, count and the rest by their bare names,
 * and a query window of a database looks for those in that database before DuckDB's own: a
 * macro of the file, or a temporary one, named avg would answer for avg. Here every function
 * and operator is named in full, which only DuckDB's own answers to. A comparison, a CASE and a
 * cast are not looked up by name.
 */
function summarizeQuery(target: string, columns: { name: string; type: string }[], quote: (name: string) => string): string {
  const call = (name: string, ...args: string[]): string => `system.main.${name}(${args.join(', ')})`
  const text = (expression: string): string => `CAST(${expression} AS VARCHAR)`
  const none = 'CAST(NULL AS VARCHAR)'
  const summaries = columns.map(({ name, type }) => {
    const column = quote(name)
    const number = SUMMARIZED_NUMBERS.test(type)
    const averaged = number || SUMMARIZED_TIMES.test(type)
    const quantile = (fraction: string): string =>
      averaged ? text(call('approx_quantile', column, `CAST(${fraction} AS FLOAT)`)) : none
    // As SUMMARIZE works it out: the share of the rows that are NULL, as 100 * (1 - count / count(*)).
    const counted = `CAST(${text(call('count', column))} AS DOUBLE)`
    const share = call('"/"', counted, `CAST(${call('count_star')} AS DOUBLE)`)
    const percentage = call('"*"', call('"-"', 'CAST(1 AS DOUBLE)', share), 'CAST(100 AS DOUBLE)')
    const fields: [string, string][] = [
      ['column_name', literal(name)],
      ['column_type', literal(type)],
      ['min', text(call('min', column))],
      ['max', text(call('max', column))],
      ['approx_unique', `CAST(${text(call('approx_count_distinct', column))} AS BIGINT)`],
      ['avg', averaged ? text(call('avg', column)) : none],
      ['std', number ? text(call('stddev', column)) : none],
      ['q25', quantile('0.25')],
      ['q50', quantile('0.5')],
      ['q75', quantile('0.75')],
      ['count', call('count_star')],
      ['null_percentage', `CAST(CASE WHEN ${call('count_star')} > 0 THEN ${percentage} ELSE CAST(NULL AS DOUBLE) END AS DECIMAL(9,2))`]
    ]
    return `        system.main.struct_pack(\n${fields.map(([field, value]) => `            ${field} := ${value}`).join(',\n')}\n        )`
  })
  return (
    // Not naming the object: a name with a line break in it would end the comment.
    "-- What SUMMARIZE gives, written out with DuckDB's own functions named in full, so that\n" +
    '-- no macro of the same name as one of them answers in its place.\n' +
    'SELECT summary.*\nFROM (\n    SELECT system.main.unnest(system.main.list_value(\n' +
    `${summaries.join(',\n')}\n    )) AS summary\n    FROM ${target}\n);`
  )
}
