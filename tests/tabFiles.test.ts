// A query window on a file, from one launch to the next: how the file looked, its line endings, and a save that
// failed or that the app was stopped in the middle of.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { incompleteTabFile, openedFile, savedTabFile } from '../src/renderer/src/state/model'
import type { AppState, QueryTab, TabFile } from '../src/renderer/src/state/model'
import { reducer } from '../src/renderer/src/state/reducer'
import { endSave, initialState, refreshableFile, saveSql, saveTabs, startSave } from '../src/renderer/src/state/storage'
import { stored, stubStorage } from './helpers/storage'

beforeEach(() => {
  stubStorage()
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

describe('a query window whose file a failed save left incomplete', () => {
  const file: TabFile = { path: 'C:\\scripts\\q.sql', encoding: 'utf8', stamp: { mtimeMs: 1, size: 10 } }

  it('is known by how the file looks now, and is whole again once a save succeeds', () => {
    const left = incompleteTabFile({ ...file, cr: true }, { mtimeMs: 2, size: 5 })
    expect(left).toEqual({ ...file, cr: true, stamp: { mtimeMs: 2, size: 5 }, incomplete: true })
    // A file that could not be looked at keeps the stamp the window had, from before the failed save.
    expect(incompleteTabFile(file, undefined)).toEqual({ ...file, incomplete: true, unfinished: true })
    expect(savedTabFile(left, { mtimeMs: 3, size: 16 })).toEqual({ ...file, cr: true, stamp: { mtimeMs: 3, size: 16 } })
  })

  it('is not shown the file again when the app starts, even without changes', () => {
    const tab = { id: 'a', dirty: false, file } as QueryTab
    expect(refreshableFile(tab)).toBe(file)
    expect(refreshableFile({ ...tab, dirty: true })).toBeNull()
    expect(refreshableFile({ ...tab, file: incompleteTabFile(file, undefined) })).toBeNull()
    expect(refreshableFile(undefined)).toBeNull()
  })

  it('comes back as such in the next session', () => {
    let state = reducer(initialState(), { type: 'newTab', id: 'q', file })
    state = reducer(state, { type: 'tabFile', tabId: 'q', file: incompleteTabFile(file, { mtimeMs: 2, size: 5 }) })
    state = reducer(state, { type: 'tabDirty', tabId: 'q', dirty: true })
    saveTabs(state)
    stored.set('queryworkshop.sql.q', 'select 2;')
    const again = initialState().tabs.find((tab) => tab.id === 'q')!
    expect(again).toMatchObject({ dirty: true, file: { incomplete: true, stamp: { mtimeMs: 2, size: 5 } } })
    expect(refreshableFile(again)).toBeNull()
  })
})

describe('a save the app is stopped in the middle of', () => {
  const file: TabFile = { path: 'C:\\scripts\\big.sql', encoding: 'utf8', stamp: { mtimeMs: 1, size: 10 } }
  const tab = (changes: Partial<QueryTab> = {}): QueryTab => ({ ...initialState().tabs[0], id: 'q', database: 'memory', ...changes })
  /** One query window, on `file`, with no changes of its own, and its text kept. */
  const onFile = (): AppState => {
    stored.clear()
    const state = { ...initialState(), tabs: [tab({ id: 'q', file })], activeId: 'q' }
    saveSql('q', 'select 1')
    saveTabs(state)
    return state
  }
  /** The query window as the next launch brings it back. */
  const relaunched = (): QueryTab => initialState().tabs.find((t) => t.id === 'q')!

  it('leaves the window keeping its text at the next launch, with changes, and the next save asking first', () => {
    const state = onFile()
    expect(refreshableFile(relaunched())).toEqual(file)
    startSave(state, 'q', file.path)
    // The app is stopped here: the next launch reads what was kept.
    const back = relaunched()
    // Its stamp is from before the stopped save, which the next save's question says.
    expect(back.file).toEqual({ ...file, incomplete: true, unfinished: true })
    expect(back.dirty).toBe(true)
    // Not shown the file as it is now, which may hold only part of the text.
    expect(refreshableFile(back)).toBeNull()
    endSave(state, 'q')
  })

  it('says, at each launch until a save succeeds, that a save of its own may be what changed the file', () => {
    const state = onFile()
    startSave(state, 'q', file.path)
    endSave({ ...state, tabs: [relaunched()] }, 'q')
    // Kept again as the next launch has it, and brought back once more.
    saveTabs({ ...state, tabs: [relaunched()] })
    expect(relaunched().file).toEqual({ ...file, incomplete: true, unfinished: true })
    // A save that fails again, where the file can be looked at, knows the file as it is now.
    const failed = incompleteTabFile(relaunched().file!, { mtimeMs: 5, size: 6 })
    expect(failed).toEqual({ ...file, stamp: { mtimeMs: 5, size: 6 }, incomplete: true })
    // And one where it cannot keeps the stamp from before, as the stopped one did.
    expect(incompleteTabFile(file, undefined)).toEqual({ ...file, incomplete: true, unfinished: true })
  })

  it('is still noted when the list of windows is kept again while the file is written', () => {
    const state = onFile()
    startSave(state, 'q', file.path)
    saveTabs(reducer(state, { type: 'newTab', id: 'other' }))
    expect(relaunched().file?.incomplete).toBe(true)
    endSave(state, 'q')
  })

  it('keeps the window from being shown the file while the file is written', () => {
    const state = onFile()
    startSave(state, 'q', file.path)
    expect(refreshableFile(state.tabs[0])).toBeNull()
    endSave(state, 'q')
    expect(refreshableFile(state.tabs[0])).toEqual(file)
  })

  it('is no longer noted once it is over, as the save left the file', () => {
    const state = onFile()
    startSave(state, 'q', file.path)
    const saved: TabFile = { ...file, stamp: { mtimeMs: 2, size: 12 } }
    endSave(state, 'q', saved)
    expect(relaunched().file).toEqual(saved)
    expect(relaunched().dirty).toBe(false)
    // A save that left the file incomplete is known as one, although the state did not have that yet.
    startSave(state, 'q', file.path)
    endSave(state, 'q', incompleteTabFile(file, { mtimeMs: 3, size: 4 }))
    expect(relaunched().file).toEqual({ ...file, stamp: { mtimeMs: 3, size: 4 }, incomplete: true })
    // And one that wrote nothing leaves the window as it was.
    const clean = onFile()
    startSave(clean, 'q', file.path)
    endSave(clean, 'q')
    expect(relaunched().file).toEqual(file)
    expect(relaunched().dirty).toBe(false)
  })

  it('leaves the window\'s own file alone when it saves to another file', () => {
    const state = onFile()
    startSave(state, 'q', 'C:\\scripts\\copy.sql')
    expect(relaunched().file).toEqual(file)
    endSave(state, 'q')
    // By the path as Windows spells it, whatever the case.
    startSave(state, 'q', 'c:\\SCRIPTS\\big.sql')
    expect(relaunched().file?.incomplete).toBe(true)
    endSave(state, 'q')
  })
})
