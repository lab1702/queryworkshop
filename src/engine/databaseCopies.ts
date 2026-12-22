/** Keeping COPY FROM DATABASE from what makes DuckDB fail for good, with everything in memory lost. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { quotedName as ident, unquotedName } from '../shared/names'
import type { CellValue } from '../shared/protocol'
import { scanSql } from '../shared/tokens'
import { quoter } from './scripting'

/** The database that a statement copies, with its rows or, with (SCHEMA) after it, without; undefined for any other statement. */
export function copiedDatabase(text: string | undefined): string | undefined {
  if (text === undefined || !/^\s*copy\s+from\s+database\s/i.test(text)) return undefined
  const name = scanSql(text).tokens[3]
  return name === undefined ? undefined : unquotedName(name)
}

/**
 * Throws where DuckDB would fail on copying the database, on an error it does not recover from. It makes the types in the
 * order it lists them in, by schema and name, and one made of another that comes later is then made of a type that is not there
 * yet. `connection` is one of its own, which this moves to the database: DuckDB lists only the dependencies of the current one.
 */
export async function requireCopyable(connection: DuckDBConnection, database: string): Promise<void> {
  const rows = async (sql: string): Promise<CellValue[][]> => (await connection.runAndReadAll(sql)).getRowsJson() as CellValue[][]
  try {
    await connection.run(`USE ${ident(database)}`)
  } catch {
    // Not attached: DuckDB says so itself.
    return
  }
  // In DuckDB's order, which is what this is about.
  const types = (await rows(
    'SELECT schema_name, type_name, type_oid FROM system.main.duckdb_types() WHERE NOT internal AND database_name = system.main.current_database()'
  )).map(([schema, name, oid], order) => ({ schema: String(schema), name: String(name), oid: String(oid), order }))
  if (types.length < 2) return
  const byOid = new Map(types.map((type) => [type.oid, type]))
  const early = (await rows('SELECT objid, refobjid FROM system.main.duckdb_dependencies()')).flatMap(([needed, by]) => {
    const [part, type] = [byOid.get(String(needed)), byOid.get(String(by))]
    return part && type && type.order < part.order ? [{ part, type }] : []
  })
  if (early.length === 0) return
  const quote = await quoter(connection)
  const called = ({ schema, name }: { schema: string; name: string }): string => (schema === 'main' ? [name] : [schema, name]).map(quote).join('.')
  const [{ part, type }] = early
  const [[definition]] = await rows(`SELECT system.main.typeof(CAST(NULL AS ${[database, type.schema, type.name].map(ident).join('.')}))`)
  throw new Error(
    `Nothing was copied. DuckDB cannot copy the type ${called(type)}, which is made of the type ${called(part)}: it would stop, and all that is in memory would be lost.\n` +
      `Make the type again without the other one first, or copy the tables one by one with CREATE TABLE ... AS FROM ...:\n` +
      `CREATE OR REPLACE TYPE ${[database, type.schema, type.name].map(quote).join('.')} AS ${String(definition)};`
  )
}
