// The page's state is tested here; it is written against the API the preload script gives the page.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { attachNames, initialState, reducer, saveSql, saveTabs } from '../src/renderer/src/state'
import type { UnavailableDatabase } from '../src/renderer/src/state'

const stored = new Map<string, string>()

beforeEach(() => {
  stored.clear()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key)
  })
  vi.stubGlobal('crypto', { randomUUID: () => 'first' })
  vi.stubGlobal('window', { querywright: { platform: 'win32' } })
})
afterEach(() => void vi.unstubAllGlobals())

describe('a query window on a file', () => {
  const opened = (stamp?: { mtimeMs: number; size: number }): void => {
    const file = { path: 'C:\\work\\report.sql', encoding: 'utf8' as const, ...(stamp ? { stamp } : {}) }
    saveSql('report', 'select 1;')
    saveTabs(reducer(initialState(), { type: 'newTab', id: 'report', file }))
  }

  it('comes back knowing how its file looked when it was read or written', () => {
    opened({ mtimeMs: 1766102400123.4567, size: 9 })
    const tab = initialState().tabs.find((entry) => entry.id === 'report')
    expect(tab?.file).toEqual({ path: 'C:\\work\\report.sql', encoding: 'utf8', stamp: { mtimeMs: 1766102400123.4567, size: 9 } })
  })

  it('remembers how the file looked after a save', () => {
    opened({ mtimeMs: 1, size: 9 })
    const file = { path: 'C:\\work\\report.sql', encoding: 'utf8' as const, stamp: { mtimeMs: 2, size: 20 } }
    saveTabs(reducer(initialState(), { type: 'tabFile', tabId: 'report', file }))
    expect(initialState().tabs.find((entry) => entry.id === 'report')?.file?.stamp).toEqual({ mtimeMs: 2, size: 20 })
  })

  it('comes back without a stamp when none was kept, or what was kept is not one', () => {
    opened()
    expect(initialState().tabs.find((entry) => entry.id === 'report')?.file).toEqual({ path: 'C:\\work\\report.sql', encoding: 'utf8' })

    const saved = JSON.parse(stored.get('querywright.tabs')!) as { tabs: { file: unknown }[] }
    saved.tabs[1].file = { path: 'C:\\work\\report.sql', encoding: 'utf8', stamp: { mtimeMs: 'yesterday' } }
    stored.set('querywright.tabs', JSON.stringify(saved))
    expect(initialState().tabs.find((entry) => entry.id === 'report')?.file).toEqual({ path: 'C:\\work\\report.sql', encoding: 'utf8' })
  })
})

describe('attachNames', () => {
  const unavailable: UnavailableDatabase[] = [
    { name: 'sales', path: 'E:\\data\\sales.duckdb', readOnly: false, error: 'The file does not exist.' },
    { name: 'stock', path: 'E:\\data\\stock.duckdb', readOnly: true, error: 'The file does not exist.' }
  ]

  it('keeps the names of databases that are not available away from another file', () => {
    expect(attachNames(unavailable, 'C:\\other\\sales.duckdb')).toEqual({ alias: undefined, reserved: ['sales', 'stock'] })
  })

  it('asks for its own name back for a file that is listed as not available', () => {
    expect(attachNames(unavailable, 'E:\\data\\sales.duckdb')).toEqual({ alias: 'sales', reserved: ['stock'] })
    // The same file, as Windows sees it.
    expect(attachNames(unavailable, 'e:\\DATA\\Sales.duckdb')).toEqual({ alias: 'sales', reserved: ['stock'] })
  })

  it('tells upper and lower case apart where the file system does', () => {
    vi.stubGlobal('window', { querywright: { platform: 'linux' } })
    const listed = [{ ...unavailable[0], path: '/data/sales.duckdb' }]
    expect(attachNames(listed, '/data/Sales.duckdb')).toEqual({ alias: undefined, reserved: ['sales'] })
    expect(attachNames(listed, '/data/sales.duckdb')).toEqual({ alias: 'sales', reserved: [] })
  })
})
