// Running queries, apart from the page: what is run while the window's database is being switched, and who is told
// how a run ended.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineEvent, EngineRequest, QueryWorkshopApi } from '../src/shared/protocol'
import type { EditorHandle } from '../src/renderer/src/components/Editor'
import { pageOf } from '../src/renderer/src/page'
import { queryRuns } from '../src/renderer/src/runs'
import { reducer } from '../src/renderer/src/state/reducer'
import { initialState } from '../src/renderer/src/state/storage'
import { databaseSwitches } from '../src/renderer/src/switches'
import type { SwitchResult } from '../src/renderer/src/switches'

let ids = 0
beforeEach(() => {
  const kept = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key)
  })
  vi.stubGlobal('crypto', { randomUUID: () => `id${++ids}` })
})
afterEach(() => void vi.unstubAllGlobals())

/** The runs of a page of one query window, whose state is what the actions make of it at once. */
function started() {
  let state = initialState()
  const sent: EngineRequest[] = []
  const waiting: string[][] = []
  const closing = new Set<string>()
  const switches = databaseSwitches(() => undefined)
  const page = pageOf({
    state: () => state,
    dispatch: (action) => void (state = reducer(state, action)),
    editor: () => ({ getRunText: () => ({ sql: 'select 1' }), runStarts: () => undefined }) as unknown as EditorHandle,
    api: {} as QueryWorkshopApi,
    engine: { send: (request) => void sent.push(request), request: () => new Promise(() => undefined) },
    switches
  })
  const runs = queryRuns(page, { isClosing: (id) => closing.has(id), onWaiting: (tabIds) => waiting.push([...tabIds]) })
  const tab = () => state.tabs[0]
  /** Begins a switch of the window that ends as the test says. */
  const switching = (database: string): ((result: SwitchResult) => void) => {
    let end: (result: SwitchResult) => void = () => undefined
    void switches.begin(tab().id, database, () => new Promise((resolve) => (end = resolve)))
    return (result) => end(result)
  }
  return { page, runs, sent, waiting, closing, tab, switching, notice: () => state.notice }
}
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve))

describe('a run that waits for the switches of its query window', () => {
  it('is told of as it starts and ends waiting, and is sent to the database the switch says', async () => {
    const { runs, sent, waiting, tab, switching } = started()
    const end = switching('shop')
    runs.execute(tab(), 'actual')
    expect(runs.waits(tab().id)).toBe(true)
    expect(waiting).toEqual([[tab().id]])
    await settle()
    end({ name: 'Shop' })
    await settle()
    expect(waiting).toEqual([[tab().id], []])
    expect(sent).toMatchObject([{ type: 'run', tabId: tab().id, sql: 'select 1', database: 'Shop', plan: 'actual' }])
  })

  it('is the first one asked for, however often it is asked for', async () => {
    const { runs, sent, waiting, tab, switching } = started()
    const end = switching('shop')
    runs.execute(tab(), 'actual')
    runs.execute(tab(), undefined)
    expect(waiting).toHaveLength(1)
    await settle()
    end({ name: 'shop' })
    await settle()
    expect(sent).toMatchObject([{ type: 'run', plan: 'actual' }])
  })

  it('is not sent, and that is said, in a window that has started something else or is being closed', async () => {
    const said = (why: string): object => ({
      text: `The query was not run: this query window was ${why} when it had switched databases.`,
      error: true
    })
    const busy = started()
    const end = busy.switching('shop')
    busy.runs.execute(busy.tab(), undefined)
    busy.page.dispatch({ type: 'exporting', tabId: busy.tab().id, runId: 'saving', now: 0 })
    await settle()
    end({ name: 'shop' })
    await settle()
    expect(busy.sent).toEqual([])
    expect(busy.notice()).toEqual(said('busy'))

    const closed = started()
    const ends = closed.switching('shop')
    closed.runs.execute(closed.tab(), undefined)
    closed.closing.add(closed.tab().id)
    await settle()
    ends({ name: 'shop' })
    await settle()
    expect(closed.sent).toEqual([])
    expect(closed.notice()).toEqual(said('being closed'))
  })

  it('is dropped without a word when its window is closed', async () => {
    const { runs, sent, tab, switching, notice } = started()
    const end = switching('shop')
    runs.execute(tab(), undefined)
    runs.forget(tab().id)
    await settle()
    end({ name: 'shop' })
    await settle()
    expect(sent).toEqual([])
    expect(notice()).toBeNull()
  })
})

describe('who opened a query window to run something', () => {
  const ended = (runId: string, status: 'ok' | 'error'): EngineEvent =>
    ({ type: 'runEnd', tabId: 'any', runId, status, elapsedMs: 1, database: 'memory' }) as EngineEvent

  it('is told once how that run ended, and of no other', () => {
    const { runs, sent } = started()
    const told: string[] = []
    runs.openQueryWindow('copy', 'memory', true, (status) => told.push(status))
    const run = sent[0]
    expect(run).toMatchObject({ type: 'run', sql: 'copy', database: 'memory' })
    runs.heard(ended('another', 'ok'))
    expect(told).toEqual([])
    const { runId } = run as { runId: string }
    runs.heard(ended(runId, 'error'))
    runs.heard(ended(runId, 'ok'))
    expect(told).toEqual(['error'])
  })

  it('is told that the engine stopped with it', () => {
    const { runs } = started()
    const told: string[] = []
    runs.openQueryWindow('copy', 'memory', true, (status) => told.push(status))
    runs.heard({ type: 'fatal', text: 'It stopped.' })
    runs.heard({ type: 'fatal', text: 'It stopped.' })
    expect(told).toEqual(['stopped'])
  })
})
