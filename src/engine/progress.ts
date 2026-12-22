/** How far DuckDB is with a statement that takes long, for the status bar. */
import type { DuckDBConnection } from '@duckdb/node-api'

/** How often DuckDB is asked. Asking reads three numbers of the connection, and waits for nothing. */
export const PROGRESS_EVERY_MS = 500
/** From when on it is asked: most queries are over before that, and a number that is gone at once tells nothing. */
export const PROGRESS_AFTER_MS = 1000

/**
 * What a percentage DuckDB gives says of a statement, as a whole number, or null when it says nothing. DuckDB counts how
 * much of its tables a statement has read, and knows that not at all (-1), not from the start, or as good as all of it
 * long before the work is done, as where few rows each take long. So neither end of the scale is taken at its word.
 */
export function percentSaid(percentage: number): number | null {
  const whole = Math.floor(percentage)
  return whole >= 1 && whole <= 98 ? whole : null
}

/**
 * Has DuckDB keep count of its progress on a connection, which it does for its command line only. It is told first not
 * to print it, as it would to this process's output.
 */
export async function countProgress(connection: DuckDBConnection): Promise<void> {
  try {
    await connection.run('SET enable_progress_bar_print = false')
    await connection.run('SET enable_progress_bar = true')
  } catch {
    // Then no progress is said, and all else is as it was.
  }
}

/**
 * Tells `say` how far the statement a connection has just begun is, each time it is a percent further or more, and
 * null once it is over if anything was said of it. Returns what is to be called when it is over.
 */
export function watchProgress(connection: Pick<DuckDBConnection, 'progress'>, say: (percent: number | null) => void): () => void {
  const from = performance.now()
  let said = 0
  const timer = setInterval(() => {
    if (performance.now() - from < PROGRESS_AFTER_MS) return
    const percent = percentSaid(connection.progress.percentage)
    // Never back: DuckDB may find as it goes that there is more to do than it knew.
    if (percent !== null && percent > said) say((said = percent))
  }, PROGRESS_EVERY_MS)
  return () => {
    clearInterval(timer)
    if (said > 0) say(null)
  }
}
