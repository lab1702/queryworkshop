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

/** What decides whether the name of a schema in a trigger can stand without its database. */
export interface Surroundings {
  /** The names of all databases there are. */
  databases: string[]
  /** The tables and views of the trigger's own database, each with its schema. */
  tables: { schema: string; name: string }[]
  /** The database that is written before a schema that has the name of one, as SQL has it. */
  written: string
}

/** What is around the triggers of `database`; `written` is what is to stand before a schema that has the name of a database. */
export async function readSurroundings(connection: DuckDBConnection, database: string, written: string): Promise<Surroundings> {
  const rows = async (sql: string, values: string[] = []): Promise<CellValue[][]> =>
    (await connection.runAndReadAll(sql, values)).getRowsJson() as CellValue[][]
  const databases = (await rows('SELECT database_name FROM system.main.duckdb_databases()')).map(([name]) => String(name))
  const tables = await rows(
    `SELECT schema_name, table_name FROM system.main.duckdb_tables() WHERE database_name = $1
     UNION ALL
     SELECT schema_name, view_name FROM system.main.duckdb_views() WHERE database_name = $1 AND NOT internal`,
    [database]
  )
  return { databases, tables: tables.map(([schema, name]) => ({ schema: String(schema), name: String(name) })), written }
}

/** What the name of a table comes after. */
const BEFORE_TABLES = new Set(['into', 'from', 'join', 'update', 'using', ','])

/**
 * The CREATE statement of a trigger without the name of its own database before those of tables, which would mean that
 * database wherever it is run: DuckDB has no triggers that reach into another. As it was where the name is also used for
 * something else, such as an alias.
 *
 * DuckDB does not know a schema from a database of the same name, and would not make the trigger, or run what it does. There
 * the database stands before the schema, also where it did not.
 */
export function withoutDatabase(sql: string, database: string, around?: Surroundings): string {
  const tokens = placed(sql)
  const nameOf = (index: number): string => unquotedName(tokens[index]?.token ?? '')
  const isPart = (index: number): boolean => tokens[index]?.token === '.' && tokens[index + 1] !== undefined
  /** Where each name begins that has the given name in front. */
  const begunBy = (is: (name: string) => boolean): number[] =>
    tokens.flatMap(({ token }, index) => (is(unquotedName(token)) && tokens[index - 1]?.token !== '.' ? [index] : []))
  const isDatabase = (name: string): boolean => around?.databases.some((each) => sameName(each, name)) ?? false
  const has = (schema: string, name: string): boolean =>
    around?.tables.some((table) => sameName(table.schema, schema) && sameName(table.name, name)) ?? false

  const changes: { start: number; end: number; text: string }[] = []
  const named = begunBy((name) => sameName(name, database))
  if (named.some((index) => !isPart(index + 1))) return sql
  for (const index of named) {
    const { start } = tokens[index]
    if (isPart(index + 3) && isDatabase(nameOf(index + 2))) changes.push({ start, end: tokens[index].end, text: around!.written })
    // A schema of the same name as the database, which it was given only later.
    else if (!isPart(index + 3) && !has('main', nameOf(index + 2)) && has(database, nameOf(index + 2))) changes.push({ start, end: start, text: `${around!.written}.` })
    else changes.push({ start, end: tokens[index + 2].start, text: '' })
  }
  // A schema alone, but not where its name is also that of something else.
  const others = begunBy((name) => !sameName(name, database) && isDatabase(name))
  for (const index of others) {
    const isTable = isPart(index + 1) && !isPart(index + 3) && BEFORE_TABLES.has(tokens[index - 1]?.token) && has(nameOf(index), nameOf(index + 2))
    if (!isTable || others.some((other) => sameName(nameOf(other), nameOf(index)) && !isPart(other + 1))) continue
    changes.push({ start: tokens[index].start, end: tokens[index].start, text: `${around!.written}.` })
  }
  return changes.sort((a, b) => b.start - a.start).reduce((text, { start, end, text: put }) => text.slice(0, start) + put + text.slice(end), sql)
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
  const around = await readSurroundings(connection, from, ident(to))
  const lost: LostTrigger[] = []
  for (const [schema, table, name, sql] of triggers.map((row) => row.map(String))) {
    // Without the name of the file's database, which it need not have the next time it is opened, but where DuckDB would
    // not know the schema from a database.
    const parts = around.databases.some((database) => sameName(database, schema)) ? [to, schema, table] : [schema, table]
    const create = onTable(withoutDatabase(sql, from, around), parts.map(ident).join('.'))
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
