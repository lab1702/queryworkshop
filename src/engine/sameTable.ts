/** Whether two names of a statement that ran are of the same table, as DuckDB finds it from the window the statement ran in. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { sameName } from '../shared/names'
import type { CellValue } from '../shared/protocol'
import type { ConnectionProfiling } from './profiling'

/**
 * Both names end alike. Only the temporary tables and those of the window's own database are looked through, and by functions of
 * DuckDB's own named in full: in an open transaction, a database it has not come to yet is still seen as it is once it does.
 * False where it is not certain, as after a SET search_path to several places.
 */
export async function sameTable(connection: DuckDBConnection, profiling: ConnectionProfiling, one: string[], other: string[]): Promise<boolean> {
  const name = one.at(-1)!
  const rows = async (sql: string, values: string[] = []): Promise<string[][]> =>
    ((await connection.runAndReadAll(sql, values)).getRowsJson() as CellValue[][]).map((row) => row.map(String))
  try {
    return await profiling.unprofiled(connection, async () => {
      const [[database, schema, searched]] = await rows(
        "VALUES (system.main.current_database(), system.main.current_schema(), system.main.current_setting('search_path'))"
      )
      if (searched.includes(',')) return false
      const schemasWith = async (place: string): Promise<string[]> =>
        (
          await rows(
            `SELECT schema_name FROM system.main.duckdb_tables() WHERE database_name = $1 AND system.main.lower(table_name) = system.main.lower($2)
             UNION ALL
             SELECT schema_name FROM system.main.duckdb_views() WHERE database_name = $1 AND system.main.lower(view_name) = system.main.lower($2)`,
            [place, name]
          )
        ).map(([found]) => found)
      const own = await schemasWith(database)
      const temporary = (await schemasWith('temp')).length > 0
      const has = (place: string): boolean => own.some((found) => sameName(found, place))
      const whole = (path: string[]): string[] | null => {
        if (path.length > 2) return path
        const place = path.length === 2 ? path[0] : undefined
        // A temporary table comes before any other, also where the schema is given as main.
        if (temporary && (place === undefined || sameName(place, 'main') || sameName(place, 'temp'))) return ['temp', 'main', name]
        if (place !== undefined) return has(place) ? [database, place, name] : [place, 'main', name]
        const found = [schema, 'main'].find(has)
        return found === undefined ? null : [database, found, name]
      }
      const [first, second] = [whole(one), whole(other)]
      return first !== null && second !== null && first.every((part, index) => sameName(part, second[index]))
    })
  } catch {
    // As in a transaction that has failed, or where a cancel came meanwhile.
    return false
  }
}
