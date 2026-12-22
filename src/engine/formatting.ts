/** Formatting a whole script, batch by batch. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { joinScript, scriptLine, splitScript } from '../shared/batches'
import type { FormatResult, PieceLine } from '../shared/protocol'
import { sameTokens } from '../shared/tokens'
import { errorInScript } from './errorPlaces'

/**
 * Reformats a script with DuckDB's own formatter, `duckdb_format_sql`, at
 * its default settings: the formatter the DuckDB CLI ships with. `GO` lines
 * stay where they are. A batch that does not parse is left untouched and
 * reported, since the formatter would rearrange it without complaint. So is
 * a batch whose formatted text would no longer mean the same. `pieces` is as in a `RunRequest`.
 */
export async function formatScript(connection: DuckDBConnection, script: string, pieces?: PieceLine[]): Promise<FormatResult> {
  const parts = splitScript(script)
  const batchCount = parts.filter((part) => part.kind === 'batch' && part.hasCode).length
  const problems: string[] = []

  for (const part of parts) {
    if (part.kind !== 'batch' || !part.hasCode) continue
    const where = batchCount > 1 ? `Batch starting at line ${scriptLine(part.startLine, pieces)}: ` : ''
    try {
      // Throws on a syntax error, which is then reported for this batch.
      await connection.extractStatements(part.sql)
      const reader = await connection.runAndReadAll('SELECT system.main.duckdb_format_sql($1)', [part.sql])
      let formatted = reader.getRows()[0]?.[0]
      if (typeof formatted !== 'string' || formatted.trim() === '') continue
      // The formatter works on text, not on a parse tree, and has no notion of GO.
      // Only layout (and the case of keywords) may differ from what was typed.
      if (!sameTokens(part.sql, formatted)) {
        problems.push(`${where}formatting would change more than the layout of this SQL, so it was left as it was.`)
        continue
      }
      if (splitScript(formatted).some((piece) => piece.kind === 'separator')) {
        problems.push(
          `${where}formatting would put the name "go" alone on a line, where it reads as a batch separator. ` +
            'Put it in double quotes and format again.'
        )
        continue
      }
      if (part.sql.endsWith('\n') && !formatted.endsWith('\n')) formatted += '\n'
      part.sql = formatted
    } catch (error) {
      // The batch is said also with a line: the status bar has room for the first line of this only.
      problems.push(where + errorInScript(error, part, pieces, { text: '' }).text)
    }
  }
  return { sql: joinScript(parts), problems }
}
