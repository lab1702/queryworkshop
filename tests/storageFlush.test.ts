// What the page stores is sent to disk soon, and not each time.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FLUSH_MS, storageFlush } from '../src/main/storageFlush'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

it('is sent to disk once for all that is stored meanwhile, also while that goes on', () => {
  const flush = vi.fn()
  const stored = storageFlush(flush)
  vi.advanceTimersByTime(FLUSH_MS * 10)
  expect(flush).not.toHaveBeenCalled()
  for (let at = 0; at < 10; at++) {
    stored()
    vi.advanceTimersByTime(FLUSH_MS / 2)
  }
  expect(flush).toHaveBeenCalledTimes(5)
  // Nothing is stored any more.
  vi.advanceTimersByTime(FLUSH_MS * 10)
  expect(flush).toHaveBeenCalledTimes(5)
})
