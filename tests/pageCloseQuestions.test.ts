// What is asked before a query window or the app closes: what it warns would be lost, also before the engine has
// said which windows are in a transaction, and what is asked again when the window was used while it was saved.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineEvent } from '../src/shared/protocol'
import {
  closeRisks,
  pageCloseRisks,
  tabCloseWarnings,
  UNKNOWN_TRANSACTION_WARNING
} from '../src/renderer/src/state/closing'
import { reducer } from '../src/renderer/src/state/reducer'
import { forgetSql, initialState, saveSql } from '../src/renderer/src/state/storage'
import type { AppState, QueryTab } from '../src/renderer/src/state/model'
import { askToCloseTab } from '../src/renderer/src/windowClosing'
import type { SaveResult } from '../src/renderer/src/windowClosing'
import { stubStorage } from './helpers/storage'

// The preload script is loaded against a stand-in for Electron, to see what it asks the main process.
const electron = vi.hoisted(() => ({
  invoke: vi.fn(async (..._args: unknown[]): Promise<unknown> => true),
  exposed: {} as Record<string, unknown>
}))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (key: string, api: unknown) => void (electron.exposed[key] = api) },
  ipcRenderer: { invoke: electron.invoke, on: () => undefined, send: () => undefined, removeListener: () => undefined },
  webUtils: { getPathForFile: () => '' }
}))

let ids = 0
beforeEach(() => {
  stubStorage()
  vi.stubGlobal('crypto', { randomUUID: () => `id${++ids}` })
  vi.stubGlobal('window', { queryWorkshop: { platform: 'win32' } })
})
afterEach(() => void vi.unstubAllGlobals())

const engine = (state: AppState, event: EngineEvent): AppState => reducer(state, { type: 'engine', event, now: 0 })

describe('closing one query window', () => {
  const tab = (changes: Partial<QueryTab> = {}): QueryTab => ({ ...initialState().tabs[0], ...changes })

  it('asks about nothing when the window has no run or transaction under way', () => {
    // Its text is not asked about, even unsaved: a window that is not on a file has always closed without asking.
    expect(tabCloseWarnings(tab({ dirty: true, status: 'ok' }))).toEqual([])
  })

  it('warns that an open transaction will be rolled back', () => {
    expect(tabCloseWarnings(tab({ status: 'ok', transaction: true }))).toEqual([
      '1 query window has an open transaction. It will be rolled back.'
    ])
  })

  it('warns that a running query will be cancelled', () => {
    expect(tabCloseWarnings(tab({ status: 'running', transaction: true }))).toEqual([
      '1 query window is running a query. It will be cancelled.'
    ])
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

describe('asking before one query window is closed', () => {
  it('asks the main process, which shows the system dialog, with the window and what would be lost', async () => {
    // Not the page's own confirm box, which looks like no other question the app asks.
    await import('../src/preload/index')
    const api = electron.exposed.queryWorkshop as { confirmClose(name: string, warnings: string[]): Promise<boolean> }
    const warnings = ['1 query window is running a query. It will be cancelled.']
    await expect(api.confirmClose('SQLQuery1.sql', warnings)).resolves.toBe(true)
    expect(electron.invoke).toHaveBeenCalledWith('dialog:confirmClose', 'SQLQuery1.sql', warnings)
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
})

describe('a query window on a file that is saved as it is closed', () => {
  const tab = (changes: Partial<QueryTab> = {}): QueryTab => ({ ...initialState().tabs[0], id: 'q', database: 'memory', ...changes })

  const file = { path: 'C:\\scripts\\report.sql', encoding: 'utf8' as const }

  /**
   * The questions asked, with the answers given, how each save goes (saved, unless said otherwise)
   * and what happens while the text is saved. A save leaves the window as `find` gives it still
   * changed, as the page state is until it is drawn again after the save.
   */
  function questions(
    window: { tab: QueryTab | undefined },
    answers: {
      close?: boolean[]
      save?: ('save' | 'discard' | 'cancel')[]
      saved?: SaveResult[]
      whileSaving?: ((tab: QueryTab) => QueryTab)[]
    }
  ) {
    const asked: { close: string[][]; save: number; saved: number; incomplete?: boolean } = { close: [], save: 0, saved: 0 }
    return {
      asked,
      ask: {
        confirmClose: async (_name: string, warnings: string[]) => {
          asked.close.push(warnings)
          return answers.close?.shift() ?? true
        },
        confirmSave: async (_name: string, incomplete: boolean) => {
          asked.save++
          asked.incomplete = incomplete
          // Unscripted, a question after the first is called off, so that one asked too often shows.
          return answers.save?.shift() ?? (asked.save > 1 ? 'cancel' : 'save')
        },
        save: async (): Promise<SaveResult> => {
          asked.saved++
          const meanwhile = answers.whileSaving?.shift()
          if (meanwhile && window.tab) window.tab = meanwhile(window.tab)
          return answers.saved?.shift() ?? 'saved'
        }
      }
    }
  }

  it('is closed once saved when nothing more was done in it meanwhile', async () => {
    // The page state still says it has changes, as the save is not drawn yet; the save says it has none.
    const window = { tab: tab({ file, dirty: true }) }
    const { asked, ask } = questions(window, {})
    expect(await askToCloseTab(() => window.tab, true, ask)).toBe(true)
    expect(asked).toEqual({ close: [], save: 1, saved: 1, incomplete: false })
    expect(window.tab.dirty).toBe(true)
  })

  it('says when a failed save left its file incomplete', async () => {
    const window = { tab: tab({ file: { ...file, incomplete: true }, dirty: true }) }
    const { asked, ask } = questions(window, { save: ['cancel'] })
    expect(await askToCloseTab(() => window.tab, true, ask)).toBe(false)
    expect(asked.incomplete).toBe(true)
  })

  it('says it may have a transaction when the engine has not said yet whether it has', async () => {
    const window = { tab: tab() }
    const { asked, ask } = questions(window, { close: [false] })
    expect(await askToCloseTab(() => window.tab, false, ask)).toBe(false)
    expect(asked.close).toEqual([[UNKNOWN_TRANSACTION_WARNING]])
  })

  it('is asked about again when it was changed again while it was saved', async () => {
    const window = { tab: tab({ file, dirty: true }) }
    const { asked, ask } = questions(window, { save: ['save', 'cancel'], saved: ['changedSince'] })
    // The text typed while the file was written is neither in it nor let go of without asking.
    expect(await askToCloseTab(() => window.tab, true, ask)).toBe(false)
    expect(asked.save).toBe(2)
    expect(asked.saved).toBe(1)
    // Saved again, it is closed once nothing more was typed.
    const again = questions(window, { save: ['save', 'save'], saved: ['changedSince', 'saved'] })
    expect(await askToCloseTab(() => window.tab, true, again.ask)).toBe(true)
    expect(again.asked).toMatchObject({ save: 2, saved: 2 })
  })

  it('does not say again that its file is incomplete once it has been saved whole', async () => {
    const window = { tab: tab({ file: { ...file, incomplete: true }, dirty: true }) }
    const said: boolean[] = []
    const { ask } = questions(window, { save: ['save', 'cancel'], saved: ['changedSince'] })
    const asking = { ...ask, confirmSave: async (name: string, incomplete: boolean) => (said.push(incomplete), ask.confirmSave(name, incomplete)) }
    expect(await askToCloseTab(() => window.tab, true, asking)).toBe(false)
    expect(said).toEqual([true, false])
  })

  it('is asked about again when a query was started in it while it was saved', async () => {
    const window = { tab: tab({ file, dirty: true }) }
    const started = (now: QueryTab): QueryTab => ({ ...now, status: 'running', runId: 'r' })
    const { asked, ask } = questions(window, { close: [false], whileSaving: [started] })
    expect(await askToCloseTab(() => window.tab, true, ask)).toBe(false)
    expect(asked.close).toEqual([tabCloseWarnings(started(tab()))])
    expect(asked.close[0]).not.toEqual([])
  })

  it('is asked about again when a Parquet save was started in it while it was saved', async () => {
    const window = { tab: tab({ file, dirty: true }) }
    const { asked, ask } = questions(window, { close: [true], whileSaving: [(now) => ({ ...now, exporting: 'e' })] })
    expect(await askToCloseTab(() => window.tab, true, ask)).toBe(true)
    expect(asked.close).toHaveLength(1)
  })

  it('is not asked again about what the user has already agreed to lose', async () => {
    const window = { tab: tab({ file, dirty: true, transaction: true }) }
    const { asked, ask } = questions(window, {})
    expect(await askToCloseTab(() => window.tab, true, ask)).toBe(true)
    expect(asked.close).toHaveLength(1)
    expect(asked.save).toBe(1)
  })

  it('is left open when a question is called off or the save fails, and closed when its changes are let go', async () => {
    const dirty = { tab: tab({ file, dirty: true }) }
    expect(await askToCloseTab(() => dirty.tab, true, questions(dirty, { save: ['cancel'] }).ask)).toBe(false)
    expect(await askToCloseTab(() => dirty.tab, true, questions(dirty, { save: ['discard'] }).ask)).toBe(true)
    const failing = { ...questions(dirty, {}).ask, save: async (): Promise<SaveResult> => false }
    expect(await askToCloseTab(() => dirty.tab, true, failing)).toBe(false)
    const running = { tab: tab({ status: 'running', runId: 'r' }) }
    expect(await askToCloseTab(() => running.tab, true, questions(running, { close: [false] }).ask)).toBe(false)
    // A query that was never a file is closed without asking about its text.
    const scratch = { tab: tab({ dirty: true }) }
    const plain = questions(scratch, {})
    expect(await askToCloseTab(() => scratch.tab, true, plain.ask)).toBe(true)
    expect(plain.asked).toEqual({ close: [], save: 0, saved: 0 })
    // Nor is a window that went meanwhile closed again.
    expect(await askToCloseTab(() => undefined, true, plain.ask)).toBe(false)
  })
})
