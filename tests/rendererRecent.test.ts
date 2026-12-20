// File > Open Recent, as the page keeps it.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noteRecent, recentFiles, recentKind, recentReadOnly } from '../src/renderer/src/recent'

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
  vi.stubGlobal('window', { querywright: { platform: 'win32', setRecentFiles } })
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

  it('is not read-only on a list kept by a version that did not note it, or when it is not listed', () => {
    stored.set('querywright.recent', JSON.stringify([{ path: 'C:\\data\\old.duckdb', kind: 'database' }]))
    expect(recentReadOnly('C:\\data\\old.duckdb')).toBe(false)
    expect(recentReadOnly('C:\\data\\never.duckdb')).toBe(false)
  })
})

describe('a script on the recent list', () => {
  it('is never read-only, whatever was kept', () => {
    stored.set('querywright.recent', JSON.stringify([{ path: 'C:\\work\\a.sql', kind: 'sql', readOnly: true }]))
    expect(recentFiles()).toEqual([{ path: 'C:\\work\\a.sql', kind: 'sql' }])
    noteRecent('C:\\work\\b.sql', 'sql', true)
    expect(recentReadOnly('C:\\work\\b.sql')).toBe(false)
  })
})
