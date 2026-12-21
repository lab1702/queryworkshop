// A query window whose file a failed save left incomplete, what the page says closing would lose
// before the engine has told it of the transactions it kept, and closing one window then, Ctrl+R
// with the keyboard on the splitter, and a database the app is given to open.
/// <reference path="../src/renderer/src/env.d.ts" />
// The page module brings in the editor, which loads its worker as Vite does.
/// <reference types="vite/client" />
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  closeRisks,
  forgetSql,
  incompleteTabFile,
  initialState,
  pageCloseRisks,
  reducer,
  refreshableFile,
  savedTabFile,
  saveSql,
  saveTabs,
  tabCloseWarnings,
  UNKNOWN_TRANSACTION_WARNING
} from '../src/renderer/src/state'
import type { AppState, QueryTab, TabFile } from '../src/renderer/src/state'
import type { EngineEvent } from '../src/shared/protocol'

// The editor needs Monaco, which needs a real page; what is tried here needs no editor.
vi.mock('../src/renderer/src/components/Editor', () => ({ Editor: () => null }))

// Read with LF line ends, as a Windows checkout may have CRLF, which the patterns below do not expect.
const source = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const appSource = source('../src/renderer/src/App.tsx')
const editorSource = source('../src/renderer/src/components/Editor.tsx')
const part = (pattern: RegExp, text = appSource): string => pattern.exec(text)?.[0] ?? ''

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
  vi.stubGlobal('window', { queryWorkshop: { platform: 'win32', onEngineExited: () => undefined }, addEventListener: () => undefined })
})
afterEach(() => void vi.unstubAllGlobals())

const engine = (state: AppState, event: EngineEvent): AppState => reducer(state, { type: 'engine', event, now: 0 })
const file: TabFile = { path: 'C:\\scripts\\q.sql', encoding: 'utf8', stamp: { mtimeMs: 1, size: 10 } }

describe('a query window whose file a failed save left incomplete', () => {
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

  it('stays changed whatever is undone, and is saved again to the file the failed save left', () => {
    const saving = part(/const saveNow = useCallback\([\s\S]*?\n {2}\)\n/)
    expect(saving).toMatch(/if \(!outcome\.written && outcome\.incomplete === undefined\) \{/)
    expect(saving).toMatch(
      /const left = incompleteTabFile\(file, outcome\.stamp\)[\s\S]*written\.current\.set\(tabId, \{ before: open\.file, after: left \}\)\s*dispatch\(\{ type: 'tabFile', tabId, file: left \}\)\s*editor\.markUnsaved\(tabId\)/
    )
    expect(saving).toMatch(/the file on disk may now be incomplete/)
    expect(saving).toMatch(/file = savedTabFile\(file, outcome\.stamp\)/)
    // -1 is never a version of the text, so undoing cannot make the tab match it.
    const unsaved = part(/markUnsaved\(tabId\) \{[\s\S]*?\n {4}\}/, editorSource)
    expect(unsaved).toMatch(/savedVersions\.current\.set\(tabId, -1\)/)
    expect(unsaved).toMatch(/dirtyRef\.current\.onDirty\(tabId, true\)/)
  })

  it('says so when it is closed with its changes', () => {
    const asking = part(/export async function askToCloseTab\([\s\S]*?\n\}\n/)
    expect(asking).toMatch(/confirmSave\(asked\.title, saved === null && asked\.file\.incomplete === true\)/)
  })

  it('is left alone by the look at the files as the app starts', () => {
    expect(appSource).toMatch(/const found = \(\): TabFile \| null => refreshableFile\(/)
  })
})

describe('what the page says closing would lose', () => {
  const restored = (): AppState => {
    const state = reducer(initialState(), { type: 'newTab', id: 'kept' })
    return engine(state, { type: 'ready', duckdbVersion: 'v1', database: 'memory' })
  }

  it('says the transactions are not known until the engine has told it of those it kept', () => {
    const state = restored()
    expect(state.transactionsKnown).toBe(false)
    expect(pageCloseRisks(state)).toEqual({ ...closeRisks(state.tabs), transactionsUnknown: true })
    const told = engine(state, { type: 'transactions', tabIds: ['kept'] })
    expect(pageCloseRisks(told)).toEqual({ ...closeRisks(told.tabs), transactions: 1 })
    expect(pageCloseRisks(told).transactionsUnknown).toBeUndefined()
  })

  it('still names the windows whose changes were not kept before the engine has told it', () => {
    // It used to answer null then, and the main process, asking only the engine, said nothing of them.
    vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
      throw new Error('full')
    })
    expect(saveSql('kept', 'select 1;')).toBe(false)
    try {
      const state = reducer(restored(), { type: 'tabDirty', tabId: 'kept', dirty: true })
      const title = state.tabs.find((tab) => tab.id === 'kept')!.title
      expect(pageCloseRisks(state)).toMatchObject({ unsaved: [title], transactionsUnknown: true })
    } finally {
      forgetSql('kept')
    }
  })

  it('is what the page has once it is told that none are in one', () => {
    const told = engine(restored(), { type: 'transactions', tabIds: [] })
    expect(told.transactionsKnown).toBe(true)
    expect(pageCloseRisks(told)).toEqual({ running: 0, exporting: 0, transactions: 0, unsaved: [] })
  })

  it('is what the page has once the engine has stopped, which ends every transaction', () => {
    const stopped = engine(restored(), { type: 'fatal', text: 'The database engine stopped unexpectedly.' })
    expect(pageCloseRisks(stopped)).toEqual(closeRisks(stopped.tabs))
  })

  it('goes to the main process through the page state, and a window waits for it before it is closed', () => {
    expect(appSource).toMatch(/onCloseRequested\(\(\) => \{[\s\S]*?return pageCloseRisks\(stateRef\.current\)/)
    const closing = part(/const closeTab = useCallback\([\s\S]*?\n {2}\)\n/)
    expect(closing).toMatch(
      /const heard = tab\.runId !== null \|\| !startingTabIds\.current\.has\(tabId\) \|\| \(await transactionsHeard\(\)\)[\s\S]*?await askToCloseTab\(\(\) => stateRef\.current\.tabs\.find\(\(t\) => t\.id === tabId\), heard, \{/
    )
    const asking = part(/export async function askToCloseTab\([\s\S]*?\n\}\n/)
    expect(asking).toMatch(/const known = find\(\)[\s\S]*?const warnings = tabCloseWarnings\(known, heard\)/)
    expect(appSource).toMatch(/if \(state\.transactionsKnown\) for \(const resolve of transactionsWaiting\.current\.splice\(0\)\) resolve\(\)/)
  })

  it('is not waited for when a window made since the page started is closed', () => {
    // Its id is new, so the engine cannot have kept a connection or transaction for it.
    expect(appSource).toMatch(/const startingTabIds = useRef\(new Set\(state\.tabs\.map\(\(t\) => t\.id\)\)\)/)
    expect(appSource).not.toMatch(/startingTabIds\.current\.(add|delete|clear)\(/)
  })

  it('is waited for only so long when a window is closed', () => {
    // It used to be waited for with no end, and closing the window did nothing, without a word, until it came.
    const waiting = part(/const transactionsHeard = useCallback\([\s\S]*?\n {2}\)\n/)
    expect(waiting).toMatch(/setTimeout\(\(\) => \{[\s\S]*?resolve\(false\)\s*\}, TRANSACTIONS_WAIT_MS\)/)
    expect(appSource).toMatch(/const TRANSACTIONS_WAIT_MS = \d+/)
  })
})

describe('a query window closed before the engine has said which windows are in a transaction', () => {
  const tab = (fields: Partial<QueryTab>): QueryTab => ({ ...initialState().tabs[0], status: 'ok', ...fields })

  it('warns that it may have one', () => {
    expect(tabCloseWarnings(tab({}), false)).toEqual([UNKNOWN_TRANSACTION_WARNING])
    expect(tabCloseWarnings(tab({}))).toEqual([])
  })

  it('says only what is known of one that has run something here, or is known to be in one', () => {
    expect(tabCloseWarnings(tab({ runId: 'run' }), false)).toEqual([])
    expect(tabCloseWarnings(tab({ transaction: true }), false)).toEqual(tabCloseWarnings(tab({ transaction: true })))
    expect(tabCloseWarnings(tab({ transaction: true }), false)).not.toContain(UNKNOWN_TRANSACTION_WARNING)
  })
})

describe('hiding the results pane with the keyboard on the splitter above it', () => {
  it('gives the keyboard to the editor, the splitter being part of what is hidden', () => {
    // The element whose contents are looked at holds the splitter as well as the pane.
    expect(appSource).toMatch(/<div className="results-part" ref=\{resultsRef\}[^>]*>\s*<Splitter\s+direction="horizontal"\s+label="Results height"/)
    expect(appSource).not.toMatch(/className="results-wrap" ref=\{resultsRef\}/)
    expect(appSource).toMatch(
      /case 'toggleResults':[\s\S]*?if \(current\.resultsVisible && resultsRef\.current\?\.contains\(document\.activeElement\)\) editorRef\.current\?\.focus\(\)/
    )
  })
})

describe('a database file the app is given to open', () => {
  it('opens read-write, and only File > Open Recent opens one read-only again', async () => {
    const { recentAttachMode } = await import('../src/renderer/src/App')
    expect(recentAttachMode(true, true)).toBe('open')
    expect(recentAttachMode(true, false)).toBe('open')
    expect(recentAttachMode(false, true)).toBe('readOnly')
    expect(recentAttachMode(false, false)).toBe('open')
    expect(appSource).toMatch(/onOpenRecent\(\(path, launched\) => \{/)
    expect(appSource).toMatch(/attachDatabase\(path, recentAttachMode\(launched, recentReadOnly\(path\)\), request, launched\)/)
  })
})

describe('an empty script', () => {
  it('is known by the blanks DuckDB skips, not by JavaScript trim()', () => {
    expect(appSource).toContain("trimBlanks(script.sql) === '') return")
    expect(appSource).not.toMatch(/\.trim\(\) === ''/)
  })
})
