/** What the engine does once DuckDB has given up on all its databases: it says so once, and ends. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ENGINE_INVALIDATED } from '../src/shared/protocol'
import type { RunEvent, RunRequest } from '../src/shared/protocol'
import { startEngine, stopEngine } from './helpers/engineProcess'

afterEach(() => {
  stopEngine()
  vi.restoreAllMocks()
})

const FATAL = 'INTERNAL Error: Failure while replaying WAL file'
const failing = async ({ tabId, runId }: RunRequest, emit: (event: RunEvent) => void): Promise<object> => {
  emit({ tabId, runId, type: 'message', severity: 'error', text: FATAL })
  emit({ tabId, runId, type: 'runEnd', status: 'error', elapsedMs: 1, database: 'memory' })
  return { done: [] }
}
const ends = (toMain: Record<string, unknown>[]): number => toMain.filter(({ type }) => type === ENGINE_INVALIDATED).length

describe('an engine whose DuckDB cannot go on', () => {
  it('ends once the page has heard of the statement that did it, and begins nothing more', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const attach = vi.fn(async () => undefined)
    const { page, toMain } = await startEngine({ run: failing, attach, isInvalidated: async () => true })
    page.ask({ type: 'run', tabId: 'a', runId: '1', sql: 'attach' })
    await vi.waitFor(() => expect(page.told('ending')).toHaveLength(1))
    expect(page.told('runEnd')).toMatchObject([{ runId: '1', transaction: false }])
    expect(ends(toMain)).toBe(0)
    page.ask({ type: 'attach', requestId: 'r', path: 'a', readOnly: false, create: false })
    page.ask({ type: 'endingHeard' })
    await vi.waitFor(() => expect(ends(toMain)).toBe(1))
    expect(attach).not.toHaveBeenCalled()
    expect(page.told('catalogFailed')).toEqual([])
  })

  it('ends also where the page does not answer, and once for all that fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { page, toMain } = await startEngine({ run: failing, isInvalidated: async () => true })
    page.ask({ type: 'run', tabId: 'a', runId: '1', sql: 'attach' })
    page.ask({ type: 'run', tabId: 'b', runId: '2', sql: 'select 1' })
    await vi.waitFor(() => expect(ends(toMain)).toBe(1), { timeout: 15_000 })
    expect(page.told('ending')).toHaveLength(1)
  })

  it('is asked, and goes on where only the error reads like one', async () => {
    const { page, toMain } = await startEngine({ run: failing })
    page.ask({ type: 'run', tabId: 'a', runId: '1', sql: 'select error()' })
    await vi.waitFor(() => expect(page.told('runEnd')).toHaveLength(1))
    page.ask({ type: 'refreshCatalog', requestId: 'r' })
    await vi.waitFor(() => expect(page.told('reply')).toHaveLength(1))
    expect(page.told('ending')).toEqual([])
    expect(ends(toMain)).toBe(0)
  })
})
