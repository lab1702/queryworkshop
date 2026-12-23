/**
 * What the page keeps in the browser's storage and can do without. The query windows and their text are not of that
 * kind: what does not fit of those is told, see `state/storage.ts`.
 *
 * The storage is given as a function, as only asking for it can fail already.
 */

/** What is kept under `key`, or null where nothing is, or it cannot be read. */
export function readKept(key: string, from: () => Storage = () => localStorage): unknown {
  try {
    return JSON.parse(from().getItem(key) ?? 'null')
  } catch {
    return null
  }
}

/** Keeps `value` under `key`. Without a word where that fails: what the page shows now is right all the same. */
export function keepQuietly(key: string, value: unknown, to: () => Storage = () => localStorage): void {
  try {
    to().setItem(key, JSON.stringify(value))
  } catch {
    // What was kept before stays.
  }
}
