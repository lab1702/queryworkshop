// File > Open Recent, as the page keeps it.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noteDatabase, noteRecent, recentFiles, recentKind, recentReadOnly } from '../src/renderer/src/recent'

const stored = new Map<string, string>()
const setRecentFiles = vi.fn()

beforeEach(() => {
  stored.clear()
  setRecentFiles.mockClear()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key)
  })
  vi.stubGlobal('window', { queryWorkshop: { platform: 'win32', setRecentFiles } })
})
afterEach(() => void vi.unstubAllGlobals())

describe('a database on the recent list', () => {
  it('is remembered as read-only when that is how it was open', () => {
    noteRecent('C:\\data\\prod.duckdb', 'database', true)
    noteRecent('C:\\data\\scratch.duckdb', 'database')
    expect(recentReadOnly('c:\\data\\PROD.duckdb')).toBe(true)
    expect(recentReadOnly('C:\\data\\scratch.duckdb')).toBe(false)
    expect(recentKind('C:\\data\\prod.duckdb')).toBe('database')
  })

  it('goes by how it was opened last', () => {
    noteRecent('C:\\data\\prod.duckdb', 'database', true)
    noteRecent('C:\\data\\prod.duckdb', 'database', false)
    expect(recentReadOnly('C:\\data\\prod.duckdb')).toBe(false)
    noteRecent('C:\\data\\prod.duckdb', 'database', true)
    expect(recentReadOnly('C:\\data\\prod.duckdb')).toBe(true)
    expect(recentFiles()).toEqual([{ path: 'C:\\data\\prod.duckdb', kind: 'database', readOnly: true }])
  })

  it('is listed once, by its real path, when it was opened by a short name or a link', () => {
    const short = 'C:\\Users\\RUNNER~1\\data\\prod.duckdb'
    const real = 'C:\\Users\\runneradmin\\data\\prod.duckdb'
    noteRecent('C:\\work\\a.sql', 'sql')
    noteDatabase(short, real, true)
    expect(recentFiles()).toEqual([{ path: real, kind: 'database', readOnly: true }, { path: 'C:\\work\\a.sql', kind: 'sql' }])
    // Reopen Read-Write notes it by the path the catalog has, and no entry is left that says read-only.
    noteRecent(real, 'database', false)
    expect(recentFiles().map((entry) => recentReadOnly(entry.path))).toEqual([false, false])
    // An entry by the short name, as an earlier version kept one, goes when the file is opened from it.
    stored.set('queryworkshop.recent', JSON.stringify([{ path: short, kind: 'database', readOnly: true }, { path: real, kind: 'database' }]))
    noteDatabase(short, real, false)
    expect(recentFiles()).toEqual([{ path: real, kind: 'database' }])
    noteDatabase(real, real, true)
    expect(recentFiles()).toEqual([{ path: real, kind: 'database', readOnly: true }])
  })

  it('is not read-only on a list kept by a version that did not note it, or when it is not listed', () => {
    stored.set('queryworkshop.recent', JSON.stringify([{ path: 'C:\\data\\old.duckdb', kind: 'database' }]))
    expect(recentReadOnly('C:\\data\\old.duckdb')).toBe(false)
    expect(recentReadOnly('C:\\data\\never.duckdb')).toBe(false)
  })
})

describe('a script on the recent list', () => {
  it('is never read-only, whatever was kept', () => {
    stored.set('queryworkshop.recent', JSON.stringify([{ path: 'C:\\work\\a.sql', kind: 'sql', readOnly: true }]))
    expect(recentFiles()).toEqual([{ path: 'C:\\work\\a.sql', kind: 'sql' }])
    noteRecent('C:\\work\\b.sql', 'sql', true)
    expect(recentReadOnly('C:\\work\\b.sql')).toBe(false)
  })
})

describe('a data file on the recent list', () => {
  it('is known as one, also beside a script of the same kind of name', () => {
    noteRecent('C:\\data\\big.csv', 'data')
    noteRecent('C:\\work\\notes.txt', 'sql')
    expect(recentFiles()).toEqual([{ path: 'C:\\work\\notes.txt', kind: 'sql' }, { path: 'C:\\data\\big.csv', kind: 'data' }])
    expect(recentKind('c:\\data\\BIG.csv')).toBe('data')
    expect(recentKind('C:\\work\\notes.txt')).toBe('sql')
    expect(recentKind('C:\\data\\never.parquet')).toBe('data')
    expect(setRecentFiles).toHaveBeenLastCalledWith(['C:\\work\\notes.txt', 'C:\\data\\big.csv'])
  })

  it('leaves the list of an earlier version as it is, and junk out', () => {
    const old = [{ path: 'C:\\a.sql', kind: 'sql' }, { path: 'C:\\b.duckdb', kind: 'database' }]
    const junk = [null, 5, 'x', [], {}, { path: 5, kind: 'data' }, { path: 'C:\\a.exe', kind: 'data' }, { path: 'C:\\c.csv', kind: 'csv' }]
    stored.set('queryworkshop.recent', JSON.stringify([...junk, ...old]))
    expect(recentFiles()).toEqual(old)
    noteRecent('C:\\d.csv', 'data')
    expect(recentFiles().slice(1)).toEqual(old)
    for (const broken of ['{', '{}', 'null', '7']) {
      stored.set('queryworkshop.recent', broken)
      expect(recentFiles()).toEqual([])
    }
  })
})
