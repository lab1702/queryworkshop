/** Saying which query windows have an open transaction that is in the way of something. */
import type { Conflict } from '../../shared/protocol'
import { withHint } from '../../shared/hints'
import { errorText } from '../../shared/text'
import { transactionsOf } from './engineErrors'
import type { QueryTab } from './state/model'
import { shownNames } from './tabNames'

/** No more windows than this are named: the status bar has one line. */
const MOST_NAMES = 5

/**
 * Why the engine would not close the file of the database `name`, for `doing`, as `detaching`. Where that is for the
 * transactions open in some query windows, those are named: the engine says which windows they are, whatever the page
 * has heard of them by now, and the page has their names. They need not be in that database, nor have used it. A window
 * the page does not know is counted without a name, and any other reason is as the engine gave it.
 */
export function whyNotClosed(error: unknown, tabs: QueryTab[], doing: string, name: string): string {
  const inOne = transactionsOf(error)
  if (inOne.length === 0) return errorText(error)
  const all = windowNames(inOne, tabs)
  return inOne.length === 1
    ? `${all} has an open transaction. Commit it or roll it back before ${doing} "${name}".`
    : `${all} have open transactions. Commit them or roll them back before ${doing} "${name}".`
}

/**
 * The error of a change that another transaction is in the way of, with a hint that says what that is about, and which
 * query windows have one open. It need not be theirs: it may have been committed since, or be of a query still running.
 */
export function withConflict(error: string, { tabIds, own }: Conflict, tabs: QueryTab[]): string {
  const start = 'another transaction has changed the same rows or table. DuckDB does not wait for it as SQL Server does.'
  // That this window's own has to be rolled back first is what Messages says next.
  const again = own ? 'then run all of this transaction again.' : 'then run this again.'
  if (tabIds.length === 0) return withHint(error, `${start} If a query is running in another window, let it end, and ${again}`)
  const open = tabIds.length === 1 ? 'has a transaction open: commit it or roll it back there' : 'have transactions open: commit them or roll them back there'
  return withHint(error, `${start} ${windowNames(tabIds, tabs)} ${open}, and ${again}`)
}

/** The names of the query windows with changes in an open transaction, which no other connection sees, as the one that reads the catalog. */
export function uncommittedNames(tabs: QueryTab[]): string[] {
  const names = shownNames(tabs)
  return tabs.filter((tab) => tab.transaction && !tab.transactionFailed).map((tab) => names.get(tab.id)!.replace(/[\r\n]/g, ' '))
}

/** What the query windows `inOne` are called, as the subject of a sentence. */
function windowNames(inOne: readonly string[], tabs: QueryTab[]): string {
  const names = shownNames(tabs)
  const known = tabs.filter((tab) => inOne.includes(tab.id)).map((tab) => names.get(tab.id)!.replace(/[\r\n]/g, ' '))
  const named = known.slice(0, inOne.length > MOST_NAMES ? MOST_NAMES - 1 : MOST_NAMES)
  const others = inOne.length - named.length
  if (named.length === 0) named.push(others === 1 ? 'A query window' : `${others} query windows`)
  else if (others > 0) named.push(others === 1 ? 'another query window' : `${others} others`)
  return named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`
}
