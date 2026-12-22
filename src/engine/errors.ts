/** The errors the engine gives in words of its own, and how any error is told to the page and to the log. */

import { ENGINE_LOG_MARK_VARIABLE } from '../shared/protocol'

/** What this process puts before a line for the log: see ENGINE_LOG_MARK_VARIABLE. Without one, nothing it writes is logged. */
let logMark = ''

/**
 * Takes the mark for the log from the environment the process was started with, and takes it out of
 * there, so that nothing the user runs can read it and print it.
 */
export function takeLogMark(env: NodeJS.ProcessEnv = process.env): void {
  logMark = env[ENGINE_LOG_MARK_VARIABLE] ?? ''
  delete env[ENGINE_LOG_MARK_VARIABLE]
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Writes a failure to the engine's log, as one line that begins with `what`, after the mark of takeLogMark. The log is kept in
 * a file, so it is not to have the user's SQL or data in it. DuckDB puts the statement an error is in after its first line, and names and
 * values within quotes in it: both are left out. Where in the engine's own code the error came from says the rest.
 */
export function logFailure(what: string, error: unknown): void {
  const message = errorText(error)
  // After the message: a line of the user's SQL in it may read as one of the places.
  const stack = error instanceof Error ? (error.stack ?? '').split(message).at(-1)! : ''
  const place = /^\s+at (.+)$/m.exec(stack)?.[1]
  // The mark is what has the line taken into the log: see ENGINE_LOG_MARK_VARIABLE.
  console.error(`${logMark}${what}: ${withoutQuoted(message.split(/[\r\n]/, 1)[0])}${place === undefined ? '' : ` (at ${place})`}`)
}

/** A line without what is in quotes in it. A value may have quotes of its own, so all from the first to the last is left out. */
function withoutQuoted(line: string): string {
  // One between two letters or digits is an apostrophe.
  const quotes = [...line.matchAll(/(?<!\w)['"`]|['"`](?!\w)/g)]
  if (quotes.length === 0) return line
  const [{ index: start, 0: mark }] = quotes
  const same = quotes.filter((quote) => quote[0] === mark)
  // Where one is not closed, the value goes on after the line.
  return `${line.slice(0, start)}(...)${same.length % 2 === 0 ? line.slice(same.at(-1)!.index + 1) : ''}`
}

/** `saving` is for a save as Parquet, which runs the query of the result again. */
export function notAttached(database: string, saving = false): Error {
  if (saving) return new Error(`Database "${database}" is not attached, so nothing was saved. Open it again, and run the query again before saving it as Parquet.`)
  return new Error(
    `Database "${database}" is not attached, so nothing was run. ` +
      'Open it again, or pick another database for this query window.'
  )
}

/**
 * For a query window whose database was detached, by a script say, and another attached under its name
 * since: a file of the same name opened from another folder, or ATTACH OR REPLACE. DuckDB keeps a
 * connection's database by its name alone, and would run the window's next script in that other one.
 * A dropdown only answers to a change, so the database is picked again by way of another. A result is
 * saved by running its query again, and is refused the same way: `saving` says so in words that fit it,
 * as the window must be put in that other database before its query can be run again there and saved.
 */
export function replacedMeanwhile(database: string, saving = false): Error {
  const since = `The database "${database}" this query window was in has been detached, and another database attached under its name since`
  if (saving) {
    return new Error(
      `${since}, so nothing was saved. To save a result from that one, pick another database for this query window and then ` +
        `"${database}" again, and run the query there before saving it as Parquet.`
    )
  }
  return new Error(
    `${since}, so nothing was run. To run in that one, pick another database for this query window and then "${database}" again.`
  )
}

/**
 * For a database file that cannot be closed for the transactions open in the query windows `tabIds`. The page, which
 * knows what those are called, says it with their names; this is for where it cannot.
 */
export function inTransactions(name: string, tabIds: string[]): Error {
  const text =
    tabIds.length === 1
      ? `A query window has an open transaction. Commit it or roll it back before closing "${name}".`
      : `${tabIds.length} query windows have open transactions. Commit them or roll them back before closing "${name}".`
  return Object.assign(new Error(text), { transactions: tabIds })
}

/** The query windows whose transactions an error says are in the way, if it says so. */
export function transactionsInTheWay(error: unknown): string[] | undefined {
  return error instanceof Error ? (error as { transactions?: string[] }).transactions : undefined
}

/** Marks an error as said of a request that was turned down before it changed anything. See `wasUntouched`. */
export function untouched(error: string | Error): Error {
  return Object.assign(typeof error === 'string' ? new Error(error) : error, { untouched: true as const })
}

/** Whether an error says the request it failed was turned down before it changed anything. */
export function wasUntouched(error: unknown): boolean {
  return error instanceof Error && (error as { untouched?: unknown }).untouched === true
}

/** For a script sent for one database to a query window that has since been put in another. */
export function movedMeanwhile(asked: string, now: string): Error {
  return new Error(
    `This query window was in "${asked}" when the script was sent, and has been moved to "${now}" since, so nothing was run. ` +
      'Run it again to run it there, or pick another database for this query window.'
  )
}

/**
 * Whether an error says that another transaction has changed what the statement was to change. DuckDB words it by what
 * each of the two did, and by whether it is found out at once or only as the change is committed.
 */
export function isConflict(error: string): boolean {
  return /^TransactionContext Error: (?:Failed to commit: )?(?:Conflict on |Catalog write-write conflict |Transaction conflict: |Attempting to modify table |Cannot create index with outstanding updates)/.test(
    error
  )
}

/** Whether a conflict can also be with what the same transaction did before: DuckDB makes no index on rows it has updated. */
export const mayBeOwn = (conflict: string): boolean => conflict.startsWith('TransactionContext Error: Cannot create index with outstanding updates')
