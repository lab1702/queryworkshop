// Connections the engine kept from before a page reload, and a database that could not be put
// back after reopening it read-only or read-write.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initialState, keptConnections, loadDatabases, reducer, saveDatabases, strayTabs } from '../src/renderer/src/state'
import type { AppState } from '../src/renderer/src/state'
import type { CatalogDatabase, EngineEvent } from '../src/shared/protocol'

const stored = new Map<string, string>()

beforeEach(() => {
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
  vi.stubGlobal('crypto', { randomUUID: () => 'first' })
  vi.stubGlobal('window', { queryWorkshop: { platform: 'win32' } })
})
afterEach(() => void vi.unstubAllGlobals())

const engine = (state: AppState, event: EngineEvent): AppState => reducer(state, { type: 'engine', event, now: 0 })
const ready = (): AppState => engine(initialState(), { type: 'ready', duckdbVersion: 'v1', database: 'memory' })

describe('connections left from before a reload', () => {
  it('closes those of windows that did not come back, transaction or not', () => {
    const state = reducer(initialState(), { type: 'newTab', id: 'restored' })
    // 'opened' was opened and sent a run so recently that the state does not have it yet.
    const tabIds = ['first', 'restored', 'opened', 'lost']
    expect(strayTabs(state.tabs, tabIds, new Set(['opened']))).toEqual(['lost'])
  })

  it('looks at every connection the engine kept, not only those inside a transaction', () => {
    // A window that only made a temporary table is in no transaction, and is named only here.
    expect(keptConnections({ type: 'tabDatabases', databases: [{ tabId: 'lost', database: 'memory' }] })).toEqual(['lost'])
    expect(keptConnections({ type: 'transactions', tabIds: ['lost'] })).toEqual(['lost'])
    expect(keptConnections({ type: 'catalog', catalog: [] })).toEqual([])
  })

  it('does not close one twice when both lists name it', () => {
    const state = initialState()
    const addressed = new Set<string>()
    const closed: string[] = []
    // What the page does with each list: closing a window counts as asking the engine about it.
    for (const tabIds of [['first', 'lost'], ['lost']]) {
      for (const tabId of strayTabs(state.tabs, tabIds, addressed)) {
        closed.push(tabId)
        addressed.add(tabId)
      }
    }
    expect(closed).toEqual(['lost'])
  })
})

describe('a database that could not be reopened either way', () => {
  const sales: CatalogDatabase = { name: 'sales', path: '\\\\server\\share\\sales.duckdb', readOnly: false, objects: [], macros: [] }
  const memory: CatalogDatabase = { name: 'memory', path: null, readOnly: false, objects: [], macros: [] }
  const error = 'IO Error: Cannot open file'

  it('stays remembered as not available, in the mode it was open in', () => {
    let state = engine(ready(), { type: 'catalog', catalog: [memory, sales] })
    // The engine closed it, opened it neither way, and says so in the catalog before the reply.
    state = engine(state, { type: 'catalog', catalog: [memory] })
    state = reducer(state, { type: 'reopenFailed', database: sales, error })
    expect(state.unavailable).toEqual([{ name: 'sales', path: sales.path, readOnly: false, error }])
    saveDatabases(state.catalog, state.unavailable)
    expect(loadDatabases()).toEqual([{ name: 'sales', path: sales.path, readOnly: false }])
    // Opening it again takes it off the list, as for any database that was not available.
    state = engine(state, { type: 'catalog', catalog: [memory, { ...sales, readOnly: true }] })
    expect(state.unavailable).toEqual([])
  })

  it('changes nothing when the database is still open', () => {
    const state = engine(ready(), { type: 'catalog', catalog: [memory, sales] })
    expect(reducer(state, { type: 'reopenFailed', database: sales, error })).toBe(state)
  })

  it('changes nothing when the engine itself went away', () => {
    let state = engine(ready(), { type: 'catalog', catalog: [memory, sales] })
    state = engine(state, { type: 'fatal', text: 'The engine stopped.' })
    expect(reducer(state, { type: 'reopenFailed', database: sales, error })).toBe(state)
  })

  it('does not list one the app would not remember', () => {
    const state = engine(ready(), { type: 'catalog', catalog: [memory] })
    const remote = { ...sales, path: 's3://bucket/sales.duckdb' }
    expect(reducer(state, { type: 'reopenFailed', database: remote, error })).toBe(state)
    expect(reducer(state, { type: 'reopenFailed', database: { ...sales, reopenable: false }, error })).toBe(state)
  })

  it('takes the place of an earlier entry for the same file', () => {
    let state = engine(ready(), { type: 'catalog', catalog: [memory] })
    state = reducer(state, { type: 'unavailable', databases: [{ name: 'sales', path: sales.path!.toUpperCase(), readOnly: true, error: 'old' }] })
    state = reducer(state, { type: 'reopenFailed', database: sales, error })
    expect(state.unavailable).toEqual([{ name: 'sales', path: sales.path, readOnly: false, error }])
  })
})
