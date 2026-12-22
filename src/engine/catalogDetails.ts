/** What Object Explorer shows of a database beyond its tables, views, columns and macros: keys, constraints, indexes, triggers, sequences, types and schemas. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { foldName, quotedName, sameName } from '../shared/names'
import type { CatalogColumn, CatalogDatabase, CatalogIndex, CatalogObject, CellValue } from '../shared/protocol'
import { scanSql } from '../shared/tokens'

// DuckDB's own functions, named in full, and no other, for the reason `readContents` gives.
const rowsOf = async (connection: DuckDBConnection, sql: string): Promise<CellValue[][]> =>
  (await connection.runAndReadAll(sql)).getRowsJson() as CellValue[][]

/**
 * Adds to `entries`, by their names, their sequences, types and schemas. `named` is a condition on the
 * database's name, as for `readContents`: DuckDB does not open a database that it leaves out. They are in the
 * order `readContents` has tables in.
 */
export async function readSchemas(
  connection: DuckDBConnection,
  entries: ReadonlyMap<string, CatalogDatabase>,
  named?: string
): Promise<void> {
  // DuckDB does not say of a sequence whether it is internal: it has none of its own.
  const sequences = await rowsOf(
    connection,
    `SELECT database_name, schema_name, sequence_name, comment, start_value, increment_by FROM system.main.duckdb_sequences()
     ${named === undefined ? '' : `WHERE database_name ${named}`}
     ORDER BY 1 ASC, system.main.lower(schema_name) ASC, 2 ASC, system.main.lower(sequence_name) ASC, 3 ASC`
  )
  for (const [database, schema, name, comment, start, increment] of sequences) {
    const entry = entries.get(String(database))
    if (!entry) continue
    ;(entry.sequences ??= []).push({ schema: String(schema), name: String(name), start: String(start), increment: String(increment), ...commented(comment) })
  }
  const types = await rowsOf(
    connection,
    `SELECT database_name, schema_name, type_name, comment, logical_type FROM system.main.duckdb_types()
     WHERE NOT internal ${named === undefined ? '' : `AND database_name ${named}`}
     ORDER BY 1 ASC, system.main.lower(schema_name) ASC, 2 ASC, system.main.lower(type_name) ASC, 3 ASC`
  )
  const definitions = await definitionsOf(connection, types)
  for (const [index, [database, schema, name, comment]] of types.entries()) {
    const entry = entries.get(String(database))
    if (entry) (entry.types ??= []).push({ schema: String(schema), name: String(name), definition: definitions[index], ...commented(comment) })
  }
  // Every database has a main, which says nothing.
  const schemas = await rowsOf(
    connection,
    `SELECT database_name, schema_name FROM system.main.duckdb_schemas()
     WHERE NOT internal AND schema_name <> 'main' ${named === undefined ? '' : `AND database_name ${named}`}
     ORDER BY 1 ASC, system.main.lower(schema_name) ASC, 2 ASC`
  )
  for (const [database, schema] of schemas) {
    const entry = entries.get(String(database))
    if (entry) (entry.schemas ??= []).push(String(schema))
  }
}

/** How much of what a type is made of is listed, in characters: an ENUM can have thousands of values. */
const LONGEST_DEFINITION = 300

/** What each of `types`, rows of its database, schema and name, is made of: DuckDB has no list with that. */
async function definitionsOf(connection: DuckDBConnection, types: CellValue[][]): Promise<string[]> {
  if (types.length === 0) return []
  const asked = types.map((row) => `system.main.typeof(CAST(NULL AS ${row.slice(0, 3).map((part) => quotedName(String(part))).join('.')}))`)
  try {
    const [[all]] = await rowsOf(connection, `SELECT [${asked.join(', ')}]`)
    return texts(all).map((text) => (text.length > LONGEST_DEFINITION ? `${text.slice(0, LONGEST_DEFINITION)}…` : text))
  } catch {
    // One dropped since they were listed, say. The next reading has it right.
    return types.map((row) => String(row[4]))
  }
}

/** DuckDB's lists of the keys, of the indexes and of the triggers of every database, each row with DuckDB's numbers for its database and its table. */
export interface KeyRows {
  keys: CellValue[][]
  indexes: CellValue[][]
  triggers: CellValue[][]
}

/**
 * Reads the keys, indexes and triggers of every database that is attached. DuckDB goes through all of them for these lists,
 * also where only one is asked for, so they are not to be asked while one cannot be read: each would wait for a
 * locked SQLite file for some seven seconds.
 */
export async function readKeys(connection: DuckDBConnection): Promise<KeyRows> {
  const rows = {
    keys: await rowsOf(
      connection,
      `SELECT database_oid, table_oid, schema_name, table_name, constraint_type, constraint_column_names, referenced_table, expression
       FROM system.main.duckdb_constraints() WHERE constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE', 'CHECK')
       ORDER BY database_oid ASC, constraint_index ASC`
    ),
    // The expressions are one text. As a list, each is a column's name as SQL has it, or an expression in brackets of its own.
    indexes: await rowsOf(
      connection,
      `SELECT database_oid, table_oid, schema_name, table_name, index_name, is_unique, TRY_CAST(expressions AS VARCHAR[]), comment
       FROM system.main.duckdb_indexes()
       ORDER BY database_oid ASC, schema_name ASC, system.main.lower(index_name) ASC, index_name ASC`
    ),
    triggers: await rowsOf(
      connection,
      `SELECT database_oid, NULL, schema_name, table_name, trigger_name, action_timing, event_manipulation, columns, sql
       FROM system.main.duckdb_triggers()
       ORDER BY database_oid ASC, schema_name ASC, system.main.lower(trigger_name) ASC, trigger_name ASC`
    )
  }
  if (rows.triggers.length === 0) return rows
  // DuckDB does not give the number of a trigger's table in that list.
  const tables = await rowsOf(connection, 'SELECT database_oid, schema_name, table_name, table_oid FROM system.main.duckdb_tables()')
  const oids = new Map(tables.map(([database, schema, name, oid]) => [JSON.stringify([database, schema, name]), oid]))
  const triggers = rows.triggers.map(([database, , schema, table, ...rest]) => [database, oids.get(JSON.stringify([database, schema, table])) ?? null, schema, table, ...rest])
  return { ...rows, triggers }
}

/**
 * Adds the keys, indexes and triggers of `rows` to the tables of `entries`, which are by DuckDB's number for each database.
 * `oids` has DuckDB's number for each table that keeps one: the rows can be of an earlier reading, and a table made
 * again since under the same name has none of what the one before it had. Any other table, as one of a SQLite file, goes
 * by its name, and can so be shown with a key it no longer has: without that, every such table would lose its keys
 * whenever another database is locked.
 */
export function addKeys(
  { keys, indexes, triggers }: KeyRows,
  entries: ReadonlyMap<string, CatalogDatabase>,
  oids: ReadonlyMap<CatalogObject, string>
): void {
  if (keys.length === 0 && indexes.length === 0 && triggers.length === 0) return
  const id = (...parts: CellValue[]): string => JSON.stringify(parts)
  const tables = new Map<string, CatalogObject>()
  const spelled = new Map<string, string>()
  for (const [database, { objects }] of entries) {
    for (const object of objects) {
      if (object.kind !== 'table') continue
      const oid = oids.get(object)
      tables.set(oid === undefined ? id(database, object.schema, object.name) : id(database, oid), object)
      spelled.set(id(database, object.schema, foldName(object.name)), object.name)
    }
  }
  const tableOf = (database: CellValue, oid: CellValue, schema: CellValue, name: CellValue): CatalogObject | undefined =>
    tables.get(id(database, oid)) ?? tables.get(id(database, schema, name))
  for (const [database, oid, schema, table, type, names, referenced, expression] of keys) {
    const columns = tableOf(database, oid, schema, table)?.columns ?? []
    // DuckDB has the names in a constraint as they were written there, which can be in another case than the column's or table's own.
    const named = texts(names)
    const constraint = type === 'CHECK' ? `CHECK ${inBrackets(String(expression))}` : `UNIQUE (${named.join(', ')})`
    // A check names a column as often as its expression does.
    for (const name of new Set(named)) {
      const column = columns.find((each) => sameName(each.name, name))
      if (!column) continue
      if (type === 'PRIMARY KEY') column.primaryKey = true
      else if (type === 'UNIQUE' && named.length === 1) column.unique = true
      else if (type === 'UNIQUE' || type === 'CHECK') (column.constraints ??= []).push(constraint)
      // DuckDB has no foreign keys from one schema to another.
      else noteReference(column, String(schema), spelled.get(id(database, schema, foldName(String(referenced)))) ?? String(referenced))
    }
  }
  for (const [database, oid, schema, table, name, unique, expressions, comment] of indexes) {
    const object = tableOf(database, oid, schema, table)
    if (!object) continue
    const index: CatalogIndex = {
      name: String(name),
      unique: unique === true,
      on: texts(expressions).map((each) => (each.startsWith('(') && each.endsWith(')') ? each.slice(1, -1) : each)),
      ...commented(comment)
    }
    ;(object.indexes ??= []).push(index)
  }
  for (const [database, oid, schema, table, name, timing, event, columns, sql] of triggers) {
    const object = tableOf(database, oid, schema, table)
    const of = texts(columns)
    const when = `${String(timing)} ${String(event)}${of.length > 0 ? ` OF ${of.join(', ')}` : ''}`
    if (object) (object.triggers ??= []).push({ name: String(name), when, sql: String(sql) })
  }
}

/** An expression in brackets, which DuckDB has around most of them already. */
function inBrackets(expression: string): string {
  let depth = 0
  const { tokens } = scanSql(expression)
  const around = tokens[0] === '(' && tokens.every((token, index) => {
    depth += token === '(' ? 1 : token === ')' ? -1 : 0
    return depth > 0 || index === tokens.length - 1
  })
  return around ? expression : `(${expression})`
}

/** Notes the table a foreign key of the column is to. A column can be in two, which may both be to the same table. */
function noteReference(column: CatalogColumn, schema: string, name: string): void {
  if (column.references?.some((each) => each.name === name)) return
  ;(column.references ??= []).push({ schema, name })
}

/** A comment made with COMMENT ON, for what the catalog lists; nothing where there is none. */
export function commented(comment: CellValue): { comment?: string } {
  return typeof comment === 'string' && comment !== '' ? { comment } : {}
}

function texts(list: CellValue): string[] {
  return Array.isArray(list) ? list.map(String) : []
}
