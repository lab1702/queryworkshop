/** What the engine asks of DuckDB for itself, given back as JSON. */
import type { DuckDBConnection } from '@duckdb/node-api'
import type { CellValue } from '../shared/protocol'

/** The rows that `sql` gives. Its $1, $2 and so on stand for `values`. */
export async function rowsOf(connection: DuckDBConnection, sql: string, values?: string[]): Promise<CellValue[][]> {
  return (await connection.runAndReadAll(sql, values)).getRowsJson() as CellValue[][]
}
