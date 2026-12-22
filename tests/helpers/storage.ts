/** What the page keeps for the next launch, for the tests of its state that draw no page. */
import { vi } from 'vitest'

/** What is in `localStorage`, once `stubStorage` has been called. */
export const stored = new Map<string, string>()

/** An empty `localStorage`. For `beforeEach`. */
export function stubStorage(): void {
  stored.clear()
  vi.stubGlobal('localStorage', {
    get length() {
      return stored.size
    },
    key: (index: number) => [...stored.keys()][index] ?? null,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key)
  })
}
