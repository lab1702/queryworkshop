/** Keeping COPY FROM DATABASE from what makes DuckDB fail for good, with everything in memory lost. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { quotedName as ident, unquotedName } from '../shared/names'
import type { CellValue } from '../shared/protocol'
import { scanSql } from '../shared/tokens'
import { byName } from './databases'
import { quoter } from './scripting'
import { literal } from './text'

/** A copy of a database, from the one that is named to the other, and whether the rows go with it. */
export interface DatabaseCopy {
  from: string
  to: string
  rows: boolean
}

/**
 * What a statement copies a database from and to, with its rows or, with (SCHEMA) after it, without; undefined for any other
 * statement. By its tokens, as comments can stand before and between the words.
 */
export function copiedDatabase(text: string | undefined): DatabaseCopy | undefined {
  if (text === undefined) return undefined
  const starts: number[] = []
  const { tokens } = scanSql(text, starts)
  // DuckDB makes the first of the other, and takes both.
  const isPragma = tokens[0] === 'pragma' && /^["`]?copy_database["`]?$/i.test(tokens[1] ?? '') && tokens[2] === '('
  if (tokens[3] === undefined || (!isPragma && tokens.slice(0, 3).join(' ') !== 'copy from database')) return undefined
  const to = tokens.findIndex((token, index) => index > 3 && token === (isPragma ? ',' : 'to')) + 1
  // As it is typed. PRAGMA copy_database takes a string too.
  const nameAt = (index: number): string => {
    const written = text.slice(starts[index], starts[index] + tokens[index].length)
    return written.startsWith("'") ? written.slice(1, -1).replaceAll("''", "'") : unquotedName(written)
  }
  // Not with (SCHEMA) after it. (DATA), which is for tables that are there already, is not told from it: that only asks once too often.
  const rows = isPragma || tokens[to + 1] !== '('
  return { from: nameAt(3), to: to > 0 && to < tokens.length ? nameAt(to) : '', rows }
}

/** How many tables the error writes a statement for. */
const TABLES_WRITTEN = 20

/**
 * Throws where DuckDB would fail on copying the database, on an error it does not recover from. It makes the types in the
 * order it lists them in, by schema and name, and one made of another that comes later is then made of a type that is not there
 * yet. `connection` is one of its own, which this moves to the database: DuckDB lists only the dependencies of the current one.
 */
export async function requireCopyable(connection: DuckDBConnection, { from, to }: Pick<DatabaseCopy, 'from' | 'to'>): Promise<void> {
  const rows = async (sql: string): Promise<CellValue[][]> => (await connection.runAndReadAll(sql)).getRowsJson() as CellValue[][]
  // DuckDB finds a database in any letter case, but lists what is in it under the name it has.
  const names = (await rows('SELECT database_name FROM system.main.duckdb_databases()')).map(([name]) => String(name))
  const database = byName(names, (name) => name, from)
  // Not attached: DuckDB says so itself.
  if (database === undefined) return
  try {
    // By its schema main, as the name alone can also be that of a schema of the home database. Not every kind of database has one.
    await connection.run(`USE ${ident(database)}.main`).catch(() => connection.run(`USE ${ident(database)}`))
  } catch {
    // Detached in the meantime.
    return
  }
  // In DuckDB's order, which is what this is about.
  const types = (await rows(
    `SELECT schema_name, type_name, type_oid FROM system.main.duckdb_types() WHERE NOT internal AND database_name = ${literal(database)}`
  )).map(([schema, name, oid], order) => ({ schema: String(schema), name: String(name), oid: String(oid), order }))
  if (types.length < 2) return
  const byOid = new Map(types.map((type) => [type.oid, type]))
  const uses = (await rows('SELECT objid, refobjid FROM system.main.duckdb_dependencies()')).map((ids) => ids.map(String))
  const early = uses.flatMap(([needed, by]) => {
    const [part, type] = [byOid.get(needed), byOid.get(by)]
    return part && type && type.order < part.order ? [{ part, type }] : []
  })
  if (early.length === 0) return
  const quote = await quoter(connection)
  const called = ({ schema, name }: { schema: string; name: string }): string => (schema === 'main' ? [name] : [schema, name]).map(quote).join('.')
  const [{ part, type }] = early
  const why =
    `Nothing was copied. DuckDB cannot copy the type ${called(type)}, which is made of the type ${called(part)}: ` +
    'it would stop, and all that is in memory would be lost.\n'

  // A type can be made again only where nothing uses it: first those that are made of it.
  const again = new Set<string>()
  let used = false
  const make = (oid: string): void => {
    if (again.has(oid)) return
    if (!byOid.has(oid)) {
      used = true
      return
    }
    for (const [needed, by] of uses) if (needed === oid) make(by)
    again.add(oid)
  }
  for (const each of early) make(each.type.oid)
  if (!used) {
    const statements: string[] = []
    for (const oid of again) {
      const { schema, name } = byOid.get(oid)!
      const [[definition]] = await rows(`SELECT system.main.typeof(CAST(NULL AS ${[database, schema, name].map(ident).join('.')}))`)
      statements.push(`CREATE OR REPLACE TYPE ${[database, schema, name].map(quote).join('.')} AS ${String(definition)};`)
    }
    throw new Error(`${why}Make what is made of another type again without it first:\n${statements.join('\n')}`)
  }

  const tables = (
    await rows(
      `SELECT schema_name, table_name FROM system.main.duckdb_tables() WHERE NOT internal AND database_name = ${literal(database)}
       ORDER BY 1 ASC, 2 ASC`
    )
  ).map((row) => row.map(String))
  const shown = tables.slice(0, TABLES_WRITTEN)
  const schemas = [...new Set(shown.map(([schema]) => schema))].filter((schema) => schema !== 'main')
  const statements = [
    ...schemas.map((schema) => `CREATE SCHEMA IF NOT EXISTS ${[to, schema].map(quote).join('.')};`),
    ...shown.map(([schema, name]) => `CREATE TABLE ${[to, schema, name].map(quote).join('.')} AS FROM ${[database, schema, name].map(quote).join('.')};`)
  ]
  const more = tables.length - shown.length
  throw new Error(
    `${why}Tables use the type, so copy them one by one, which keeps their rows but not their keys and indexes, nor what else is in ${quote(database)}. ` +
      `Where ${quote(to)} is not open, make it with New Database first:\n${statements.join('\n')}` +
      (more > 0 ? `\nand so on for ${more === 1 ? 'the other table' : `the ${more} other tables`}.` : '')
  )
}
