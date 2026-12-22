/** The rows at the start of a CSV file that DuckDB leaves out without a word. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { literalPattern } from '../shared/files'
import type { SkippedRows } from '../shared/protocol'
import { literal } from './text'

/**
 * How many rows DuckDB leaves out at the start of a CSV file, and whether it found names for the columns after them.
 * It begins at the row from which on all have as many values, which is right where there is a title above them. Where
 * the last row is too long, all rows before it are left out. So those left out are counted only where most have the
 * separator in them that it found, as rows have and a title or a comment seldom has: else the answer is 0.
 *
 * Only what DuckDB looks at to find out how to read a file is read of it, as for the preview itself.
 */
export async function readSkippedRows(connection: DuckDBConnection, path: string): Promise<SkippedRows> {
  const file = literal(literalPattern(path))
  // The lines are read whole: a file with the separator given for that in it, which is no text, is not one of rows.
  const lines =
    `system.main.read_csv(${file}, auto_detect = false, header = false, columns = {'line': 'VARCHAR'}, ` +
    `delim = e'\\x1f', quote = '', escape = '')`
  const reader = await connection.runAndReadAll(
    `WITH found AS MATERIALIZED (SELECT Delimiter AS separator, SkipRows AS skipped, HasHeader AS header FROM system.main.sniff_csv(${file})) ` +
      `SELECT skipped::INTEGER, header, (SELECT count(*) FROM (SELECT line FROM ${lines} LIMIT (SELECT skipped FROM found)) ` +
      'WHERE contains(line, separator))::INTEGER FROM found'
  )
  const [[skipped, header, separated]] = reader.getRows() as [[number, boolean, number]]
  return { rows: separated * 2 > skipped ? skipped : 0, header }
}
