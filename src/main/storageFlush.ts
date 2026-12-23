/**
 * How long after the page has stored something it is sent to disk, in milliseconds, and so how long after each other
 * that is done while the user goes on typing. Each time writes the whole text of the query windows that changed.
 */
export const FLUSH_MS = 2000

/**
 * Has what the page stores sent to disk soon. The browser does so only now and then, in a busy session about once a
 * minute, and what was typed since would be lost should the app be ended without warning. Gives what is to be called
 * each time the page has stored something; `flush` is then called once for all of it.
 */
export function storageFlush(flush: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null
  return () => {
    timer ??= setTimeout(() => {
      timer = null
      flush()
    }, FLUSH_MS)
  }
}
