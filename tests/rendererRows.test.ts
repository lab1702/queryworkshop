// The rows of results, which the page keeps outside its state, and what becomes of them when a window closes.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reducer } from '../src/renderer/src/state/reducer'
import { dropRows, keepRows, rowStore } from '../src/renderer/src/state/rows'
import { initialState } from '../src/renderer/src/state/storage'
import type { AppState } from '../src/renderer/src/state/model'
import type { EngineEvent } from '../src/shared/protocol'

beforeEach(() => {
  rowStore.clear()
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal('crypto', { randomUUID: () => 'first' })
  vi.stubGlobal('window', { queryWorkshop: { platform: 'win32' } })
})
afterEach(() => void vi.unstubAllGlobals())

const column = { name: 'n', type: 'BIGINT', align: 'right' as const }
// Each test has a run of its own: what was dropped of a run stays dropped.
const rowsOf = (runId: string, resultId: number, count: number): EngineEvent => ({
  type: 'rows',
  tabId: 'first',
  runId,
  resultId,
  rows: Array.from({ length: count }, (_, n) => [n])
})
/** What the page does with each thing the engine says: the rows are kept, and the state follows. */
const hears = (state: AppState, event: EngineEvent): AppState => {
  keepRows(state.tabs, event)
  return reducer(state, { type: 'engine', event, now: 0 })
}
/** A window whose run `runId` has sent the start of a result and two of its rows. */
const streaming = (runId: string): AppState => {
  let state = reducer(initialState(), { type: 'runStarted', tabId: 'first', runId, now: 0 })
  state = hears(state, { type: 'resultStart', tabId: 'first', runId, resultId: 0, columns: [column] })
  return hears(state, rowsOf(runId, 0, 2))
}

describe('the rows of a result', () => {
  it('are kept as they arrive, for the run the window is showing', () => {
    const state = streaming('one')
    expect(rowStore.get('one:0')).toEqual([[0], [1]])
    keepRows(state.tabs, rowsOf('one', 0, 1))
    expect(rowStore.get('one:0')).toEqual([[0], [1], [0]])
    // Not those of a run the window has left behind, or of a window that is not there.
    keepRows(state.tabs, rowsOf('older', 0, 1))
    keepRows(state.tabs, { ...rowsOf('one', 0, 1), tabId: 'gone' } as EngineEvent)
    expect([...rowStore.keys()]).toEqual(['one:0'])
  })

  it('are not kept once the window was closed, though the page has not drawn that yet', () => {
    // The state the page last drew still has the window, running.
    const drawn = streaming('shut')
    dropRows(drawn.tabs[0])
    expect(rowStore.size).toBe(0)
    // Rows that were on their way arrive before the page draws again.
    keepRows(drawn.tabs, rowsOf('shut', 0, 3))
    keepRows(drawn.tabs, rowsOf('shut', 1, 3))
    expect(rowStore.size).toBe(0)
  })

  it('are dropped with the window also for a result the page has not drawn yet', () => {
    const drawn = streaming('early')
    // A second result has started and sent rows; the state that lists it is not drawn yet.
    hears(drawn, { type: 'resultStart', tabId: 'first', runId: 'early', resultId: 1, columns: [column] })
    keepRows(drawn.tabs, rowsOf('early', 1, 3))
    expect([...rowStore.keys()]).toEqual(['early:0', 'early:1'])
    dropRows(drawn.tabs[0])
    expect(rowStore.size).toBe(0)
  })

  it('of another window, or of a run with a longer name, stay when one is dropped', () => {
    const drawn = streaming('mine')
    rowStore.set('mine-more:0', [[1]])
    rowStore.set('two:0', [[2]])
    dropRows(drawn.tabs[0])
    expect([...rowStore.keys()]).toEqual(['mine-more:0', 'two:0'])
  })

  it('are kept again for the next run of a window whose last one had ended', () => {
    let state = streaming('done')
    state = hears(state, { type: 'runEnd', tabId: 'first', runId: 'done', status: 'ok', elapsedMs: 1, database: 'memory' } as EngineEvent)
    dropRows(state.tabs[0])
    state = reducer(state, { type: 'runStarted', tabId: 'first', runId: 'two', now: 0 })
    state = hears(state, { type: 'resultStart', tabId: 'first', runId: 'two', resultId: 0, columns: [column] })
    hears(state, rowsOf('two', 0, 2))
    expect([...rowStore.keys()]).toEqual(['two:0'])
  })
})
