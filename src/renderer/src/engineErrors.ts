/**
 * What any request is rejected with when the engine turns it down. `untouched` says the engine
 * refused it before it changed anything, which only a reopen says of itself so far, as when the
 * database it was about was no longer attached by the time the request's turn came: a reopen that
 * fails so has not closed the file, unlike one that closed it and then could open it neither way.
 */
export class EngineError extends Error {
  readonly untouched: boolean
  /** The query windows whose open transactions are why, by their ids: see `requireQuiet` of the engine's session. */
  readonly transactions: readonly string[]

  constructor(message: string, untouched = false, transactions: readonly string[] = []) {
    super(message)
    this.untouched = untouched
    this.transactions = transactions
  }
}

/** The query windows whose open transactions are why a request was refused; none for any other failure. */
export const transactionsOf = (error: unknown): readonly string[] => (error instanceof EngineError ? error.transactions : [])

/** Whether a request was refused before the engine changed anything: see `EngineError`. */
export function refusedUntouched(error: unknown): boolean {
  return error instanceof EngineError && error.untouched
}
