// A result that is cut off at the row limit, from the engine through to what the page knows of it.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_ROW_LIMIT, EngineSession } from '../src/engine/session'
import { reducer } from '../src/renderer/src/state/reducer'
import { initialState } from '../src/renderer/src/state/storage'
import type { QueryTab } from '../src/renderer/src/state/model'
import type { CellValue } from '../src/shared/protocol'

let session: EngineSession | undefined

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
  vi.stubGlobal('crypto', { randomUUID: () => 'first' })
})
afterEach(() => {
  session?.close()
  session = undefined
  vi.unstubAllGlobals()
})

/** Runs a script in an engine with the given row limit; the tab as the page has it afterwards, and the rows it was sent. */
async function ran(sql: string, rowLimit: number): Promise<{ tab: QueryTab; rows: CellValue[][][] }> {
  session = await EngineSession.open(':memory:', { rowLimit })
  let state = reducer(initialState(), { type: 'runStarted', tabId: 'first', runId: 'run', now: 0 })
  const rows: CellValue[][][] = []
  await session.run({ type: 'run', tabId: 'first', runId: 'run', sql }, (event) => {
    if (event.type === 'rows') (rows[event.resultId] ??= []).push(...event.rows)
    state = reducer(state, { type: 'engine', event, now: 1 })
  })
  return { tab: state.tabs[0], rows }
}

describe('the row limit', () => {
  it('is the 200,000 rows the README promises, when the engine is not told otherwise', () => {
    expect(DEFAULT_ROW_LIMIT).toBe(200_000)
  })

  it('marks a result that was cut off, which is what Save Results As goes by', async () => {
    const { tab, rows } = await ran('select * from range(10)', 3)
    expect(tab.status).toBe('ok')
    expect(tab.results).toMatchObject([{ rowCount: 3, done: true, truncated: true }])
    // The count the status bar shows is the number of rows the grid was given.
    expect(rows[0]).toHaveLength(3)
    expect(tab.messages).toEqual([{ severity: 'info', text: '(first 3 rows shown; the result was cut off at the row limit)' }])
  })

  it('does not mark a result that just fits', async () => {
    const { tab, rows } = await ran('select * from range(3)', 3)
    expect(tab.results).toMatchObject([{ rowCount: 3, done: true, truncated: false }])
    expect(rows[0]).toHaveLength(3)
    expect(tab.messages.map((message) => message.text).join('\n')).not.toContain('cut off')
  })

  it('marks each result of a script on its own', async () => {
    const { tab, rows } = await ran('select * from range(2); select * from range(9); select 1', 4)
    expect(tab.results.map(({ rowCount, truncated }) => ({ rowCount, truncated }))).toEqual([
      { rowCount: 2, truncated: false },
      { rowCount: 4, truncated: true },
      { rowCount: 1, truncated: false }
    ])
    expect(rows.map((result) => result.length)).toEqual([2, 4, 1])
  })
})
