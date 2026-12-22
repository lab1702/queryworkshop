/** Triggers: their CREATE statements written for another place than they were made in, and made again in a copy of a database. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { quotedName as ident, sameName, unquotedName } from '../shared/names'
import type { CellValue, LostTrigger } from '../shared/protocol'
import { scanSql } from '../shared/tokens'
import { errorText } from './errors'

/** A token of a statement and where it is. */
interface Placed {
  token: string
  start: number
  end: number
}

/** The tokens of a statement as DuckDB writes it, which has no comments, with their places. */
function placed(sql: string): Placed[] {
  // Words come out of the scanner in lower case, and what is in quotes as it is. No letter may move another.
  const lowered = sql.replace(/\p{Lu}/gu, (letter) => (letter.toLowerCase().length === letter.length ? letter.toLowerCase() : letter))
  let from = 0
  return scanSql(sql).tokens.flatMap((token) => {
    const found = [lowered.indexOf(token, from), sql.indexOf(token, from)].filter((index) => index >= 0)
    if (found.length === 0) return []
    const start = Math.min(...found)
    from = start + token.length
    return [{ token, start, end: from }]
  })
}

/**
 * The CREATE statement of an index or a trigger with `target` as the table it is on. DuckDB keeps that of a trigger as it was
 * typed, which can be a name that only means the table in the schema or the database the user was in.
 */
export function onTable(sql: string, target: string): string {
  const tokens = placed(sql)
  const on = tokens.findIndex(({ token }) => token === 'on')
  if (on < 0 || tokens[on + 1] === undefined) return sql
  let last = on + 1
  while (tokens[last + 1]?.token === '.' && tokens[last + 2]) last += 2
  return sql.slice(0, tokens[on + 1].start) + target + sql.slice(tokens[last].end)
}

/**
 * The CREATE statement of a trigger without the name of its own database before those of tables, which would mean that
 * database wherever it is run: DuckDB has no triggers that reach into another. As it was where the name is also used for
 * something else, such as an alias.
 */
export function withoutDatabase(sql: string, database: string): string {
  const tokens = placed(sql)
  const named = tokens.flatMap(({ token }, index) => (sameName(unquotedName(token), database) && tokens[index - 1]?.token !== '.' ? [index] : []))
  if (named.some((index) => tokens[index + 1]?.token !== '.' || !tokens[index + 2])) return sql
  return named.reduceRight((text, index) => text.slice(0, tokens[index].start) + text.slice(tokens[index + 2].start), sql)
}

/** The CREATE statement of a trigger in two: up to FOR EACH ROW or STATEMENT, and what it does. */
export function triggerParts(sql: string): [head: string, body: string] {
  const tokens = placed(sql)
  const each = tokens.findIndex(({ token }, index) => token === 'for' && tokens[index + 1]?.token === 'each')
  const end = tokens[each + 2]?.end
  return each < 0 || end === undefined ? [sql, ''] : [sql.slice(0, end), sql.slice(end).trim()]
}

/**
 * Makes the triggers of the database `from` again in `to`, a copy of it: COPY FROM DATABASE leaves them out without a
 * word. To be done once the rows are there, on which they would fire. Resolves to those that DuckDB would not make.
 *
 * DuckDB looks up a name without a schema in the schema of whoever sets the trigger off, each time, and wants to find it as
 * the trigger is made too, but does not keep where. So it is made from any schema that has the names, and is the same trigger.
 */
export async function copyTriggers(connection: DuckDBConnection, from: string, to: string): Promise<LostTrigger[]> {
  const rows = async (sql: string, values: string[]): Promise<CellValue[][]> =>
    (await connection.runAndReadAll(sql, values)).getRowsJson() as CellValue[][]
  // DuckDB's own functions are named in full, for the reason `readVocabulary` gives.
  const triggers = await rows(
    `SELECT schema_name, table_name, trigger_name, sql FROM system.main.duckdb_triggers() WHERE database_name = $1
     ORDER BY 1 ASC, 2 ASC, trigger_oid ASC`,
    [from]
  )
  if (triggers.length === 0) return []
  const schemas = (await rows('SELECT schema_name FROM system.main.duckdb_schemas() WHERE database_name = $1 AND NOT internal ORDER BY 1 ASC', [to])).map(
    ([schema]) => String(schema)
  )
  const databases = (await rows('SELECT database_name FROM system.main.duckdb_databases()', [])).map(([name]) => String(name))
  const lost: LostTrigger[] = []
  for (const [schema, table, name, sql] of triggers.map((row) => row.map(String))) {
    // Without the name of the file's database, which it need not have the next time it is opened, but where DuckDB would
    // not know the schema from a database.
    const parts = databases.some((database) => sameName(database, schema)) ? [to, schema, table] : [schema, table]
    const create = onTable(withoutDatabase(sql, from), parts.map(ident).join('.'))
    let problem: string | undefined
    let made = false
    for (const place of new Set(['main', schema, ...schemas])) {
      try {
        await connection.run(`USE ${ident(to)}.${ident(place)}`)
        await connection.run(create)
        made = true
        break
      } catch (error) {
        problem ??= errorText(error)
      }
    }
    if (!made) lost.push({ name, table: `${schema}.${table}`, why: problem ?? '' })
  }
  return lost
}
