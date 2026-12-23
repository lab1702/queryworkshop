/** The browser's storage, for the tests of what the page keeps, with or without the page drawn. */
import { vi } from 'vitest'

/** What is in `localStorage`, once `stubStorage` has been called. */
export const stored = new Map<string, string>()

/** Storage that keeps what it is given in `kept`, and has room for what `fits`, which the browser's own cannot be told. */
export function storageOver(
  kept: Map<string, string>,
  fits: (key: string, value: string) => boolean = () => true
): Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'> {
  return {
    get length() {
      return kept.size
    },
    key: (index) => [...kept.keys()][index] ?? null,
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => {
      if (!fits(key, value)) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
      kept.set(key, value)
    },
    removeItem: (key) => void kept.delete(key)
  }
}

/** An empty `localStorage`, with room for what `fits`. To be called in a `beforeEach`. */
export function stubStorage(fits?: (key: string, value: string) => boolean): void {
  stored.clear()
  vi.stubGlobal('localStorage', storageOver(stored, fits))
}
