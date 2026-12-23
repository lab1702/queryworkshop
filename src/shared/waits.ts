/** Waiting for something that may never end. */

/** Resolves once all of `waits` have settled, or after `ms`, whichever comes first. Never rejects. */
export function settledWithin(waits: Promise<unknown>[], ms: number): Promise<void> {
  if (waits.length === 0) return Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  return Promise.race([Promise.allSettled(waits).then(() => undefined), late]).finally(() => clearTimeout(timer))
}
