/** What closing a query window or the app would lose, and which connections are to be closed. */
import { EXPORT_WARNING } from '../../../shared/closing'
import type { CloseRisks } from '../../../shared/closing'
import type { EngineEvent } from '../../../shared/protocol'
import type { AppState, QueryTab } from './model'
import { unkept } from './storage'
import { shownNames } from '../tabNames'

/**
 * What closing the app now would lose. Query text is not on the list as long
 * as it was kept for the next launch; changes that did not fit in storage are.
 */
export function closeRisks(tabs: QueryTab[]): CloseRisks {
  // As the tabs show them.
  const shown = shownNames(tabs)
  const named = (some: QueryTab[]): string[] => some.map(({ id, title }) => shown.get(id) ?? title)
  const names = {
    running: named(tabs.filter((tab) => tab.status === 'running')),
    exporting: named(tabs.filter((tab) => tab.exporting !== null)),
    // A running script may be about to commit or roll back; it is counted as running only.
    transactions: named(tabs.filter((tab) => tab.transaction && tab.status !== 'running'))
  }
  return {
    running: names.running.length,
    exporting: names.exporting.length,
    transactions: names.transactions.length,
    // Without its place on the kept list a window does not come back, though its text was kept.
    // Only one that is on a file and has no changes loses nothing by that.
    unsaved: named(tabs.filter((tab) => (tab.dirty && unkept.sql.has(tab.id)) || (unkept.tabs && (tab.dirty || tab.file === null)))),
    ...(names.running.length + names.exporting.length + names.transactions.length > 0 ? { names } : {})
  }
}

/**
 * What closing the app now would lose, as the page answers the main process. While the engine
 * has not yet said which query windows are inside a transaction, the answer says so: the main
 * process then asks the engine for those, and is still told of the rest, such as the windows
 * whose changes were not kept.
 */
export function pageCloseRisks(state: AppState): CloseRisks {
  const risks = closeRisks(state.tabs)
  return state.transactionsKnown ? risks : { ...risks, transactionsUnknown: true }
}

/**
 * Said of a query window that is closed before the engine has said whether it is inside a
 * transaction, and that has not run anything in this page to say so itself.
 */
export const UNKNOWN_TRANSACTION_WARNING =
  'The database engine has not yet said whether this query window has an open transaction. If it has, it will be rolled back.'

/** Said of a query window with an open transaction that is closed: see `mayCommit`. */
export const TRANSACTION_WARNING = 'This query window has an open transaction. Closing rolls it back.'

/**
 * Whether closing a query window can be asked about with a commit as one of the answers: it has a transaction that can
 * be committed, and does nothing else that would have to end first.
 */
export const mayCommit = (tab: QueryTab): boolean =>
  tab.transaction && tab.transactionFailed !== true && tab.status !== 'running' && tab.exporting === null

/**
 * What closing one query window now would lose: its running query or the work in its open transaction, which
 * go with its connection. Its text is not on the list: closing a window that
 * is not on a file does not ask, as Reopen Closed Query brings it back. `transactionsKnown`
 * false says that the engine has not yet said which windows it kept a transaction
 * for, as just after a reload.
 */
export function tabCloseWarnings(tab: QueryTab, transactionsKnown = true): string[] {
  const warnings: string[] = []
  // As in `closeRisks`: what a running script leaves open is not known yet.
  if (tab.status === 'running') warnings.push('This query window is running a query. Closing cancels it.')
  else if (tab.transaction) {
    warnings.push(
      tab.transactionFailed
        ? 'The transaction in this query window has failed. Its changes are lost, whether you close the window or not.'
        : TRANSACTION_WARNING
    )
  }
  if (tab.exporting !== null) warnings.push(EXPORT_WARNING)
  // A window that has run something here was told at the end of that run, and one that is
  // running is warned of already.
  if (!transactionsKnown && !tab.transaction && tab.runId === null) warnings.push(UNKNOWN_TRANSACTION_WARNING)
  return warnings
}

/**
 * The query windows the engine holds a connection for that this page has no window for.
 * After a reload a window may not have come back, and nothing else would ever close its
 * connection: its temporary tables and the rest would be held for as long as the engine
 * runs, and a transaction it left open would stand in the way of detaching a database.
 * A window this page has asked the engine anything about is its own, also one opened so
 * recently that it is not in `tabs` yet; one it closed was closed then.
 */
export function strayTabs(tabs: QueryTab[], tabIds: string[], addressed: ReadonlySet<string>): string[] {
  return tabIds.filter((tabId) => !addressed.has(tabId) && !tabs.some((tab) => tab.id === tabId))
}

/**
 * The query windows an engine event says the engine has kept a connection for, from before
 * the page connected. `tabDatabases` names every one of them, `transactions` only those inside
 * a transaction: both are looked at, as either may be the only one sent.
 */
export function keptConnections(event: EngineEvent): string[] {
  if (event.type === 'tabDatabases') return event.databases.map(({ tabId }) => tabId)
  if (event.type === 'transactions') return event.tabIds
  return []
}
