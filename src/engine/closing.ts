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
 * Ends the session for good: stops what is running, waits for it to unwind,
 * then closes every connection and the database itself, which writes what was
 * committed into each attached file and releases it.
 */
export async function shutDown(session: EngineSession, pending: ReadonlySet<Promise<unknown>>): Promise<void> {
  session.cancelAll()
  // A connection must not be closed under a query that is still letting go of it.
  // What is being waited for may start more work, such as reading the catalog again.
  while (pending.size > 0) await Promise.allSettled([...pending])
  session.close()
}
