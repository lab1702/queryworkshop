/** Saying which query windows are in the way of closing a database file. */
import { transactionsOf } from './engineErrors'
import { errorText } from './problems'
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
  const names = shownNames(tabs)
  const known = tabs.filter((tab) => inOne.includes(tab.id)).map((tab) => names.get(tab.id)!.replace(/[\r\n]/g, ' '))
  const named = known.slice(0, inOne.length > MOST_NAMES ? MOST_NAMES - 1 : MOST_NAMES)
  const others = inOne.length - named.length
  if (named.length === 0) named.push(others === 1 ? 'A query window' : `${others} query windows`)
  else if (others > 0) named.push(others === 1 ? 'another query window' : `${others} others`)
  const all = named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`
  return inOne.length === 1
    ? `${all} has an open transaction. Commit it or roll it back before ${doing} "${name}".`
    : `${all} have open transactions. Commit them or roll them back before ${doing} "${name}".`
}
