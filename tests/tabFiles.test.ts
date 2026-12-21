// The page's state is tested here; it is written against the API the preload script gives the page.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initialState, openedFile, reducer, saveSql, saveTabs } from '../src/renderer/src/state'

const stored = new Map<string, string>()

beforeEach(() => {
  stored.clear()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key)
  })
  vi.stubGlobal('crypto', { randomUUID: () => 'first' })
  vi.stubGlobal('window', { queryWorkshop: { platform: 'win32' } })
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

    const saved = JSON.parse(stored.get('queryworkshop.tabs')!) as { tabs: { file: unknown }[] }
    saved.tabs[1].file = { path: 'C:\\work\\report.sql', encoding: 'utf8', stamp: { mtimeMs: 'yesterday' } }
    stored.set('queryworkshop.tabs', JSON.stringify(saved))
    expect(initialState().tabs.find((entry) => entry.id === 'report')?.file).toEqual({ path: 'C:\\work\\report.sql', encoding: 'utf8' })
  })
})

describe('a query window on a file whose lines end in CR', () => {
  const read = { text: 'select 1;\rselect 2;\r', encoding: 'utf8' as const, converted: false, stamp: { mtimeMs: 1, size: 20 } }

  it('has the text with line endings the editor can hold, and knows to put the CR back', () => {
    expect(openedFile('C:\\work\\mac.sql', read)).toEqual({
      text: 'select 1;\nselect 2;\n',
      file: { path: 'C:\\work\\mac.sql', encoding: 'utf8', stamp: { mtimeMs: 1, size: 20 }, cr: true }
    })
    // Not said of a file the editor holds as it is.
    expect(openedFile('C:\\work\\pc.sql', { ...read, text: 'select 1;\r\nselect 2;\r\n' }).file).toEqual({
      path: 'C:\\work\\pc.sql',
      encoding: 'utf8',
      stamp: { mtimeMs: 1, size: 20 }
    })
  })

  it('still knows it at the next launch', () => {
    const { text, file } = openedFile('C:\\work\\mac.sql', read)
    saveSql('mac', text)
    saveTabs(reducer(initialState(), { type: 'newTab', id: 'mac', file }))
    expect(initialState().tabs.find((entry) => entry.id === 'mac')?.file).toEqual(file)

    // Only when it was kept as that: anything else is a file like any other.
    const saved = JSON.parse(stored.get('queryworkshop.tabs')!) as { tabs: { file: { cr?: unknown } }[] }
    saved.tabs[1].file.cr = 'yes'
    stored.set('queryworkshop.tabs', JSON.stringify(saved))
    expect(initialState().tabs.find((entry) => entry.id === 'mac')?.file).toEqual({ ...file, cr: undefined })
  })
})
