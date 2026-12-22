/**
 * What the engine does about closing: telling the page which query windows
 * have an open transaction, so it can ask before they are lost, and letting
 * go of every database file before the process ends.
 */
import type { EngineSession } from './session'

/**
 * Whether a query window is inside BEGIN ... COMMIT, so that the page can ask
 * before it is lost. False when it cannot be told.
 */
export function openTransaction(session: EngineSession, tabId: string): Promise<boolean> {
  return session.openTransaction(tabId)
}

/**
 * How often the engine says it is still at work while DuckDB writes or opens a database file during a
 * shutdown. DuckDB does that work off the engine's own thread, so an engine that has stopped saying so
 * is stuck in something that holds the thread, and is killed a few seconds later.
 */
export const SHUTDOWN_BEAT_MS = 1000

/**
 * Ends the session for good: stops what is running, waits for it to unwind,
 * then writes what was committed into each attached file and closes every
 * connection and the database itself, which releases the files. `progress` is
 * called before and after each step, and every SHUTDOWN_BEAT_MS while a database
 * is being written out, while `opening` says one is being opened or closed, or while
 * a saved Parquet file is being put in place, or a transaction is being committed, so
 * that the main process waits for an engine whose files are still being worked on.
 * It is not called while only a cancelled query is let go of: that is quick, and
 * one that does not unwind is no reason to keep the app from quitting for minutes.
 */
export async function shutDown(
  session: EngineSession,
  pending: ReadonlySet<Promise<unknown>>,
  progress: () => void = () => undefined,
  opening: () => boolean = () => false
): Promise<void> {
  progress()
  let writing = false
  const beat = setInterval(() => {
    if (writing || opening() || session.isPlacing() || session.isCommitting()) progress()
  }, SHUTDOWN_BEAT_MS)
  const writeOut = async (): Promise<void> => {
    writing = true
    try {
      await session.checkpointAll(progress)
    } finally {
      writing = false
    }
  }
  try {
    session.cancelAll()
    // What is waited for below may be a database being opened or closed, which DuckDB cannot be
    // stopped in, and opening one whose .wal file is large takes as long as reading all of it.
    // The databases that are open already are written out first, so that if the engine is killed
    // meanwhile, what was committed in them is in their files and not left in their .wal files.
    await writeOut()
    // A connection must not be closed under a query that is still letting go of it.
    // What is being waited for may start more work, such as reading the catalog again.
    while (pending.size > 0) await Promise.allSettled([...pending])
    // Once more, now that nothing else is using them: the query windows' connections are closed,
    // which rolls back what they left open, and the databases opened meanwhile are written out too.
    session.closeTabs()
    await writeOut()
  } finally {
    clearInterval(beat)
  }
  // Closing the database itself holds the engine's thread, and is quick now that nothing is left to write.
  progress()
  session.close()
}
