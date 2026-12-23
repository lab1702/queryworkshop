// What the page keeps for the next launch, and what it does when that does not fit.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeRisks } from '../src/renderer/src/state/closing'
import { isLocalPath } from '../src/renderer/src/state/paths'
import { reducer } from '../src/renderer/src/state/reducer'
import {
  forgetSavedDatabase,
  forgetStraySql,
  initialState,
  loadDatabases,
  saveDatabases,
  saveSql,
  saveTabs,
  sqlStorage,
  stageSql
} from '../src/renderer/src/state/storage'
import type { CatalogDatabase } from '../src/shared/protocol'

const stored = new Map<string, string>()
/** Keys that storage has no room for. */
let full: (key: string) => boolean = () => false

beforeEach(() => {
  stored.clear()
  full = () => false
  vi.stubGlobal('localStorage', {
    get length() {
      return stored.size
    },
    key: (index: number) => [...stored.keys()][index] ?? null,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (full(key)) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
      stored.set(key, value)
    },
    removeItem: (key: string) => void stored.delete(key)
  })
  vi.stubGlobal('crypto', { randomUUID: () => 'first' })
  vi.stubGlobal('window', { queryWorkshop: { platform: 'win32' } })
})
afterEach(() => {
  sqlStorage.onFull = null
  vi.unstubAllGlobals()
})

const database = (name: string, path: string | null): CatalogDatabase => ({ name, path, readOnly: false, objects: [], macros: [] })

describe('storage that is full', () => {
  it('does not stop the list of query windows from being saved again later', () => {
    const told = vi.fn()
    sqlStorage.onFull = told
    const state = reducer(initialState(), { type: 'newTab', id: 'second' })
    saveTabs(initialState())
    const before = stored.get('queryworkshop.tabs')

    full = (key) => key === 'queryworkshop.tabs'
    expect(() => saveTabs(state)).not.toThrow()
    expect(told).toHaveBeenCalledTimes(1)
    // The list that did fit is still there.
    expect(stored.get('queryworkshop.tabs')).toBe(before)

    full = () => false
    saveTabs(state)
    expect(initialState().tabs.map((tab) => tab.id)).toEqual(['first', 'second'])
  })

  it('counts query windows that would not come back because the list of them did not fit', () => {
    const state = reducer(initialState(), { type: 'newTab', id: 'second' })
    const file = { path: 'C:\\q\\a.sql', encoding: 'utf8' as const }
    const tabs = [state.tabs[0], { ...state.tabs[1], title: 'a.sql', file }]
    saveTabs(state)
    expect(closeRisks(tabs).unsaved).toEqual([])

    full = (key) => key === 'queryworkshop.tabs'
    saveTabs(state)
    // The window on a file loses nothing: its file is as it shows it. The other has only its place on the list.
    expect(closeRisks(tabs).unsaved).toEqual([tabs[0].title])
    expect(closeRisks([tabs[0], { ...tabs[1], dirty: true }]).unsaved).toEqual([tabs[0].title, 'a.sql'])

    full = () => false
    saveTabs(state)
    expect(closeRisks(tabs).unsaved).toEqual([])
  })

  it('does not stop the open databases from being remembered or forgotten', () => {
    const told = vi.fn()
    sqlStorage.onFull = told
    saveDatabases([database('sales', 'C:\\data\\sales.duckdb')], [])

    full = (key) => key === 'queryworkshop.databases'
    expect(() => saveDatabases([database('sales', 'C:\\data\\sales.duckdb'), database('other', 'C:\\data\\other.duckdb')], [])).not.toThrow()
    expect(() => forgetSavedDatabase('C:\\data\\sales.duckdb')).not.toThrow()
    expect(told).toHaveBeenCalledTimes(2)
    expect(loadDatabases().map((entry) => entry.name)).toEqual(['sales'])
  })
})

describe('query text left behind', () => {
  it('is removed when its query window is not among those the app started with', () => {
    saveSql('open', 'select 1;')
    saveSql('lost', 'select 2;')
    stored.set('queryworkshop.tabs', '{"tabs":[]}')
    stored.set('queryworkshop.databases', '[]')
    forgetStraySql(['open'])
    expect([...stored.keys()].sort()).toEqual(['queryworkshop.databases', 'queryworkshop.sql.open', 'queryworkshop.tabs'])
  })

  it('is all removed when the list of query windows could not be read', () => {
    saveSql('one', 'select 1;')
    saveSql('two', 'select 2;')
    stored.set('queryworkshop.tabs', '{not json')
    forgetStraySql(initialState().tabs.map((tab) => tab.id))
    expect([...stored.keys()]).toEqual(['queryworkshop.tabs'])
  })

  it('is kept for a query window that is being opened', () => {
    stageSql('opening', 'select 3;')
    forgetStraySql([])
    expect(stored.get('queryworkshop.sql.opening')).toBe('select 3;')
  })
})

describe('a query window whose file was lost', () => {
  const saved = (file: object): void => {
    saveSql('q', 'select 1;')
    stored.set('queryworkshop.tabs', JSON.stringify({ tabs: [{ id: 'q', title: 'a.sql', file: { path: 'C:\\q\\a.sql', encoding: 'utf8', ...file } }] }))
  }

  it.each(['gone', 'emptied'] as const)('comes back with its changes, and with how: %s', (lost) => {
    saved({ lost })
    expect(initialState().tabs[0]).toMatchObject({ dirty: true, file: { lost } })
    // As earlier versions kept it.
    saved({ [lost]: true })
    expect(initialState().tabs[0]).toMatchObject({ dirty: true, file: { lost } })
    expect(initialState().tabs[0].file).not.toHaveProperty(lost)
  })

  it('has no such mark where it was not', () => {
    saved({ lost: 'other' })
    expect(initialState().tabs[0].dirty).toBe(false)
    expect(initialState().tabs[0].file).not.toHaveProperty('lost')
  })
})

describe('a database a script attached by address', () => {
  it('is told from a file on this computer', () => {
    expect(isLocalPath('C:\\data\\sales.duckdb')).toBe(true)
    expect(isLocalPath('c:/data/sales.duckdb')).toBe(true)
    expect(isLocalPath('/home/me/sales.duckdb')).toBe(true)
    expect(isLocalPath('\\\\server\\share\\sales.duckdb')).toBe(true)
    expect(isLocalPath('https://host/data.duckdb')).toBe(false)
    expect(isLocalPath('s3://bucket/data.duckdb')).toBe(false)
    expect(isLocalPath('md:warehouse')).toBe(false)
  })

  it('is not remembered for the next launch, while files are', () => {
    saveDatabases(
      [database('memory', null), database('sales', 'C:\\data\\sales.duckdb'), database('remote', 'https://host/data.duckdb')],
      []
    )
    expect(loadDatabases()).toEqual([{ name: 'sales', path: 'C:\\data\\sales.duckdb', readOnly: false }])
  })
})
