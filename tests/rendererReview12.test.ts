// The toolbar while a run waits for a database switch, a reopen that the engine refused before it
// closed anything, and a query window that is saved as it is closed and used while it is saved.
/// <reference path="../src/renderer/src/env.d.ts" />
// The page module brings in the editor, which loads its worker as Vite does.
/// <reference types="vite/client" />
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ENGINE_PORT_MESSAGE } from '../src/shared/protocol'
import type { CatalogDatabase, EngineEvent, EngineRequest } from '../src/shared/protocol'
import { initialState, reducer, tabCloseWarnings, UNKNOWN_TRANSACTION_WARNING } from '../src/renderer/src/state'
import type { AppState, QueryTab } from '../src/renderer/src/state'
import type { SaveResult } from '../src/renderer/src/App'

// The editor needs Monaco, which needs a real page; what is tried here needs no editor.
vi.mock('../src/renderer/src/components/Editor', () => ({ Editor: () => null }))
vi.mock('monaco-editor/editor/editor.api.js', () => ({
  editor: { EndOfLinePreference: { LF: 1 } },
  languages: { CompletionItemKind: {} }
}))
vi.mock('monaco-editor/features/register.all.js', () => ({}))
vi.mock('monaco-editor/languages/definitions/sql/register.js', () => ({}))
vi.mock('monaco-editor/editor/editor.worker.js?worker', () => ({ default: class {} }))

/** What the engine client listens to the page for: the port to the engine comes as a message. */
const listeners: ((event: unknown) => void)[] = []
const page = {
  queryWorkshop: { platform: 'win32', onEngineExited: () => undefined, connectEngine: () => undefined },
  addEventListener: (type: string, listener: (event: unknown) => void) => {
    if (type === 'message') listeners.push(listener)
  }
}

const appSource = readFileSync(new URL('../src/renderer/src/App.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const part = (pattern: RegExp, text = appSource): string => pattern.exec(text)?.[0] ?? ''

type App = typeof import('../src/renderer/src/App')
type Client = typeof import('../src/renderer/src/engineClient')
let app: App
let client: Client
beforeAll(async () => {
  // The page module looks at the platform, and the engine client listens for its port, as they load.
  vi.stubGlobal('window', page)
  app = await import('../src/renderer/src/App')
  client = await import('../src/renderer/src/engineClient')
})

let ids = 0
beforeEach(() => {
  vi.stubGlobal('crypto', { randomUUID: () => `id${++ids}` })
  vi.stubGlobal('window', page)
})
afterEach(() => void vi.unstubAllGlobals())

const tab = (changes: Partial<QueryTab> = {}): QueryTab => ({ ...initialState().tabs[0], id: 'q', database: 'memory', ...changes })

describe('the toolbar while a run waits for the query window\'s database switches', () => {
  it('can cancel that run, and runs nothing more meanwhile', () => {
    expect(app.runButtons(tab(), true)).toEqual({ run: false, cancel: true })
  })

  it('is as it was otherwise: a run or a Parquet save can be cancelled, an idle window run', () => {
    expect(app.runButtons(tab(), false)).toEqual({ run: true, cancel: false })
    expect(app.runButtons(tab({ status: 'running', runId: 'r' }), false)).toEqual({ run: false, cancel: true })
    expect(app.runButtons(tab({ exporting: 'e' }), false)).toEqual({ run: false, cancel: true })
  })
})

describe('a reopen of a database the engine refused before closing anything', () => {
  const sales: CatalogDatabase = { name: 'sales', path: 'C:\\data\\sales.duckdb', readOnly: false, objects: [], macros: [] }
  const memory: CatalogDatabase = { name: 'memory', path: null, readOnly: false, objects: [], macros: [] }

  /** The engine client, connected to a port whose requests the test answers. */
  function connected(): { sent: EngineRequest[]; answer(event: EngineEvent): void } {
    const sent: EngineRequest[] = []
    const port = {
      onmessage: null as ((message: { data: unknown }) => void) | null,
      postMessage: (request: EngineRequest) => void sent.push(request),
      close: () => undefined
    }
    for (const listener of listeners) listener({ source: page, data: { type: ENGINE_PORT_MESSAGE }, ports: [port] })
    return { sent, answer: (event) => port.onmessage?.({ data: event }) }
  }

  const failure = async (untouched: boolean): Promise<unknown> => {
    const engine = connected()
    const asked = client.engine.request({ type: 'setReadOnly', name: 'sales', readOnly: true })
    const sent = engine.sent.at(-1)
    if (!sent || !('requestId' in sent) || sent.requestId === undefined) throw new Error('Nothing was sent.')
    const error = 'Database "sales" is not attached.'
    engine.answer({ type: 'reply', requestId: sent.requestId, ok: false, error, ...(untouched ? { untouched: true as const } : {}) })
    return asked.then(
      () => expect.unreachable(),
      (reason: unknown) => reason
    )
  }

  it('is rejected with an error that says so, and the database is not listed as not available', async () => {
    const error = await failure(true)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('Database "sales" is not attached.')
    expect(client.refusedUntouched(error)).toBe(true)
    expect(app.reopenFailure(sales, error)).toBeNull()
  })

  it('is told apart from one that closed the file and could open it neither way, which is listed', async () => {
    const error = await failure(false)
    expect(client.refusedUntouched(error)).toBe(false)
    expect(app.reopenFailure(sales, error)).toEqual({ type: 'reopenFailed', database: sales, error: 'Database "sales" is not attached.' })
    // As before: nothing to list for a database that was not in the catalog.
    expect(app.reopenFailure(undefined, error)).toBeNull()
    // An error that is not the engine's is not taken for a refusal.
    expect(client.refusedUntouched(Object.assign(new Error('x'), { untouched: true }))).toBe(false)
  })

  it('leaves a database the user detached ahead of it to be forgotten, and not opened at the next launch', () => {
    let state: AppState = reducer(initialState(), { type: 'engine', event: { type: 'ready', duckdbVersion: 'v1', database: 'memory' }, now: 0 })
    state = reducer(state, { type: 'engine', event: { type: 'catalog', catalog: [memory, sales] }, now: 0 })
    // The detach went through first, and then the reopen was refused.
    state = reducer(state, { type: 'engine', event: { type: 'catalog', catalog: [memory] }, now: 0 })
    const refused = new client.EngineError('Database "sales" is not attached.', true)
    const lost = app.reopenFailure(sales, refused)
    if (lost) state = reducer(state, lost)
    expect(state.unavailable).toEqual([])
    // One that was closed and could not be opened again stays listed, as it did.
    const closed = app.reopenFailure(sales, new client.EngineError('IO Error: Could not set lock on file', false))
    if (closed) state = reducer(state, closed)
    expect(state.unavailable.map((entry) => entry.name)).toEqual(['sales'])
  })

  it('is what a reopen from the page goes by', () => {
    const reopening = part(/const reopenDatabase = useCallback\([\s\S]*?\n {2}\}, \[\]\)\n/)
    expect(reopening).toMatch(/const lost = reopenFailure\(before, error\)\s*if \(lost\) dispatch\(lost\)/)
    expect(reopening).not.toMatch(/type: 'reopenFailed'/)
  })
})

describe('a query window on a file that is saved as it is closed', () => {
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
    expect(await app.askToCloseTab(() => window.tab, true, ask)).toBe(true)
    expect(asked).toEqual({ close: [], save: 1, saved: 1, incomplete: false })
    expect(window.tab.dirty).toBe(true)
  })

  it('says when a failed save left its file incomplete', async () => {
    const window = { tab: tab({ file: { ...file, incomplete: true }, dirty: true }) }
    const { asked, ask } = questions(window, { save: ['cancel'] })
    expect(await app.askToCloseTab(() => window.tab, true, ask)).toBe(false)
    expect(asked.incomplete).toBe(true)
  })

  it('says it may have a transaction when the engine has not said yet whether it has', async () => {
    const window = { tab: tab() }
    const { asked, ask } = questions(window, { close: [false] })
    expect(await app.askToCloseTab(() => window.tab, false, ask)).toBe(false)
    expect(asked.close).toEqual([[UNKNOWN_TRANSACTION_WARNING]])
  })

  it('is what closing a window asks, once the engine has said or has been waited for', () => {
    const closing = /const closeTab = useCallback\([\s\S]*?\n {2}\)\n/.exec(appSource)?.[0] ?? ''
    expect(closing).toMatch(
      /const heard = tab\.runId !== null \|\| !startingTabIds\.current\.has\(tabId\) \|\| \(await transactionsHeard\(\)\)/
    )
    expect(closing).toMatch(/await askToCloseTab\(\(\) => stateRef\.current\.tabs\.find\(\(t\) => t\.id === tabId\), heard, \{/)
    expect(closing).toMatch(/save: \(\) => saveTab\(tabId, false\)/)
    // Still asked about until then: a second close does nothing meanwhile.
    expect(closing).toMatch(/if \(!close\) return\n {6}\} finally \{\n {8}closing\.current\.delete\(tabId\)/)
  })

  it('is asked about again when it was changed again while it was saved', async () => {
    const window = { tab: tab({ file, dirty: true }) }
    const { asked, ask } = questions(window, { save: ['save', 'cancel'], saved: ['changedSince'] })
    // The text typed while the file was written is neither in it nor let go of without asking.
    expect(await app.askToCloseTab(() => window.tab, true, ask)).toBe(false)
    expect(asked.save).toBe(2)
    expect(asked.saved).toBe(1)
    // Saved again, it is closed once nothing more was typed.
    const again = questions(window, { save: ['save', 'save'], saved: ['changedSince', 'saved'] })
    expect(await app.askToCloseTab(() => window.tab, true, again.ask)).toBe(true)
    expect(again.asked).toMatchObject({ save: 2, saved: 2 })
  })

  it('does not say again that its file is incomplete once it has been saved whole', async () => {
    const window = { tab: tab({ file: { ...file, incomplete: true }, dirty: true }) }
    const said: boolean[] = []
    const { ask } = questions(window, { save: ['save', 'cancel'], saved: ['changedSince'] })
    const asking = { ...ask, confirmSave: async (name: string, incomplete: boolean) => (said.push(incomplete), ask.confirmSave(name, incomplete)) }
    expect(await app.askToCloseTab(() => window.tab, true, asking)).toBe(false)
    expect(said).toEqual([true, false])
  })

  it('is told by the editor whether it was changed while its file was written', () => {
    const saving = part(/const saveNow = useCallback\([\s\S]*?\n {2}\)\n/)
    expect(saving).toMatch(/const \{ text: shown, version \} = editor\.snapshot\(tabId\)/)
    expect(saving).toMatch(
      /const now = editor\.snapshot\(tabId\)[\s\S]*?changedSince = version === null \? now\.version !== null && now\.text !== shown : now\.version !== version/
    )
    expect(saving).toMatch(/return changedSince \? 'changedSince' : 'saved'/)
  })

  it('keeps what was typed in a window first shown while its file was written', () => {
    const saving = part(/const saveNow = useCallback\([\s\S]*?\n {2}\)\n/)
    // The window had no version when its text was taken: had the editor been told the save was of
    // the text it has now, the window would be closed, and what was typed lost, without asking.
    expect(saving).toMatch(
      /const now = editor\.snapshot\(tabId\)[\s\S]*?if \(version === null && changedSince\) editor\.markUnsaved\(tabId\)\s*else editor\.markSaved\(tabId, version\)[\s\S]*?saveSql\(tabId, now\.text\)/
    )
    // Nor is it marked saved before the editor is asked how it is now.
    expect(saving).not.toMatch(/editor\.markSaved\(tabId, version\)[\s\S]*?const now = editor\.snapshot\(tabId\)/)
  })

  it('is asked about again when a query was started in it while it was saved', async () => {
    const window = { tab: tab({ file, dirty: true }) }
    const started = (now: QueryTab): QueryTab => ({ ...now, status: 'running', runId: 'r' })
    const { asked, ask } = questions(window, { close: [false], whileSaving: [started] })
    expect(await app.askToCloseTab(() => window.tab, true, ask)).toBe(false)
    expect(asked.close).toEqual([tabCloseWarnings(started(tab()))])
    expect(asked.close[0]).not.toEqual([])
  })

  it('is asked about again when a Parquet save was started in it while it was saved', async () => {
    const window = { tab: tab({ file, dirty: true }) }
    const { asked, ask } = questions(window, { close: [true], whileSaving: [(now) => ({ ...now, exporting: 'e' })] })
    expect(await app.askToCloseTab(() => window.tab, true, ask)).toBe(true)
    expect(asked.close).toHaveLength(1)
  })

  it('is not asked again about what the user has already agreed to lose', async () => {
    const window = { tab: tab({ file, dirty: true, transaction: true }) }
    const { asked, ask } = questions(window, {})
    expect(await app.askToCloseTab(() => window.tab, true, ask)).toBe(true)
    expect(asked.close).toHaveLength(1)
    expect(asked.save).toBe(1)
  })

  it('is left open when a question is called off or the save fails, and closed when its changes are let go', async () => {
    const dirty = { tab: tab({ file, dirty: true }) }
    expect(await app.askToCloseTab(() => dirty.tab, true, questions(dirty, { save: ['cancel'] }).ask)).toBe(false)
    expect(await app.askToCloseTab(() => dirty.tab, true, questions(dirty, { save: ['discard'] }).ask)).toBe(true)
    const failing = { ...questions(dirty, {}).ask, save: async (): Promise<SaveResult> => false }
    expect(await app.askToCloseTab(() => dirty.tab, true, failing)).toBe(false)
    const running = { tab: tab({ status: 'running', runId: 'r' }) }
    expect(await app.askToCloseTab(() => running.tab, true, questions(running, { close: [false] }).ask)).toBe(false)
    // A query that was never a file is closed without asking about its text.
    const scratch = { tab: tab({ dirty: true }) }
    const plain = questions(scratch, {})
    expect(await app.askToCloseTab(() => scratch.tab, true, plain.ask)).toBe(true)
    expect(plain.asked).toEqual({ close: [], save: 0, saved: 0 })
    // Nor is a window that went meanwhile closed again.
    expect(await app.askToCloseTab(() => undefined, true, plain.ask)).toBe(false)
  })
})
