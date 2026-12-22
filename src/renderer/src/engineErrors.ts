/**
 * What any request is rejected with when the engine turns it down. `untouched` says the engine
 * refused it before it changed anything, which only a reopen says of itself so far, as when the
 * database it was about was no longer attached by the time the request's turn came: a reopen that
 * fails so has not closed the file, unlike one that closed it and then could open it neither way.
 */
export class EngineError extends Error {
  readonly untouched: boolean

  constructor(message: string, untouched = false) {
    super(message)
    this.untouched = untouched
  }
}

/** Whether a request was refused before the engine changed anything: see `EngineError`. */
export function refusedUntouched(error: unknown): boolean {
  return error instanceof EngineError && error.untouched
}
