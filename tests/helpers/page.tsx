/// <reference path="../../src/renderer/src/env.d.ts" />
/**
 * The whole page in a unit test: the real `App`, drawn by the real React in happy-dom, with everything under it
 * but the editor, whose Monaco needs a real browser. The engine and the main process are the test's to answer
 * for. A test that uses this file starts with the line `// @vitest-environment happy-dom`.
 *
 * What a test looks at is what a user or the next launch would find: the page as it is drawn, what is kept in
 * storage, and what the engine and the main process are asked. Nothing has a size here, as happy-dom lays
 * nothing out: what depends on that is for the end-to-end tests.
 */
import { useEffect, useImperativeHandle, useRef } from 'react'
import type { ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { vi } from 'vitest'
import type { Mock } from 'vitest'
import type { Editor as RealEditor, EditorHandle, Replacement, RunText } from '../../src/renderer/src/components/Editor'
import { ENGINE_PORT_MESSAGE } from '../../src/shared/protocol'
import type {
  AppCommand,
  CatalogDatabase,
  CellValue,
  EngineEvent,
  EngineRequest,
  QueryWorkshopApi,
  ResultSource
} from '../../src/shared/protocol'

type EditorProps = ComponentProps<typeof RealEditor>

/** What the status bar says of the run and the engine, when it has no other news. */
const RUN_STATES = [
  'Running the query again to save its result as Parquet…',
  'The database engine stopped. See Messages.',
  'Cancelling query…',
  'Estimating plan…',
  'Executing query…',
  'Estimated plan displayed. No statement was executed.',
  'Query executed successfully.',
  'Estimated plan completed with errors. No statement was executed.',
  'Query completed with errors.',
  'Query was cancelled.',
  'Connecting…',
  'Disconnected.',
  'Connected.'
]

/** Lets every promise that can settle do so, and the page be drawn again after it. */
export const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 12; turn++) await new Promise((resolve) => setImmediate(resolve))
}

export const pathOf = (name: string): string => `C:\\data\\${name}.duckdb`
/** A database as the engine lists it, whose file is its own unless another is given; `memory` has none. */
export const listed = (name: string, path = name === 'memory' ? null : pathOf(name), readOnly = false): CatalogDatabase => ({
  name,
  path,
  readOnly,
  objects: [],
  macros: []
})
/** What the engine answers once it has opened a database file. */
export const attached = (name: string, path = pathOf(name), changes: object = {}): object => ({
  name,
  path,
  readOnly: false,
  alreadyAttached: false,
  ...changes
})

export interface Options {
  /** What is kept from the last session. */
  stored?: Record<string, string>
  /** What is kept over a reload of the page. */
  session?: Record<string, string>
  /** How many characters there is room for in all. */
  room?: number
  /** What the main process answers, where it is asked anything. */
  main?: Partial<QueryWorkshopApi>
  /** Which windows the engine says have a transaction as the page starts, or null when it does not say. */
  transactions?: string[] | null
  /** Set for a page whose engine has not answered yet: it has said nothing, also not that it is ready. */
  silent?: boolean
}

/** A query window as the tab strip shows it, with what is kept of it for the next launch. */
export interface ShownTab {
  id: string
  title: string
  active: boolean
  running: boolean
  database?: string
  databaseFile?: string | null
  file?: { path: string; incomplete?: boolean; saving?: boolean } | null
  dirty?: boolean
}

/** What the status bar says of something other than the run: see `Notice`. */
export interface ShownNotice {
  text: string
  detail?: string
  error: boolean
}

/** What is to be undone after the test. */
const undo: (() => void)[] = []

/** Takes the page down again. For `afterEach`. */
export function stopPage(): void {
  for (const each of undo.splice(0).reverse()) each()
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
}

/** Storage with room for so many characters, which the browser's own cannot be told. */
function storage(kept: Map<string, string>, room = Infinity): Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'> {
  return {
    get length() {
      return kept.size
    },
    key: (index) => [...kept.keys()][index] ?? null,
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => {
      let used = value.length
      for (const [other, text] of kept) if (other !== key) used += text.length
      if (used > room) throw new Error('QuotaExceededError')
      kept.set(key, value)
    },
    removeItem: (key) => void kept.delete(key)
  }
}

/**
 * The editor as far as the page knows it: a text for each query window that has been shown, which counts its
 * versions and knows which of them was saved, and which takes the keyboard when the window it shows changes. Of
 * each, it knows whether text is selected in it, and the last newer text of its file it was given, which Undo takes back.
 */
function fakeEditor(state: { loadSql(tabId: string): string; keepUnkeptSql(textOf: (tabId: string) => string | undefined): void }) {
  interface Model {
    text: string
    version: number
    saved: number
  }
  const models = new Map<string, Model>()
  /** The query windows that have text selected, which any other text of their file would change. */
  const selected = new Set<string>()
  /** Where the cursor is in each query window, where a test says so. */
  const views = new Map<string, object>()
  /** Per query window, the newer text of its file it was given last, and its text and version before that. */
  const newer = new Map<string, { before: Model; after: Model; undone?: (back: boolean) => void }>()
  let props: EditorProps | null = null
  const current = (): EditorProps => {
    if (!props) throw new Error('The editor has not been drawn.')
    return props
  }
  const report = (tabId: string, model: Model): void => current().onDirty(tabId, model.version !== model.saved)
  const focus = vi.fn(() => document.querySelector<HTMLElement>('.fake-editor')?.focus())
  const handle = {
    // A run needs something to run, which most tests do not care about.
    runStarts: vi.fn(),
    getRunText: (): RunText => ({ sql: models.get(current().activeId)?.text || 'select 1' }),
    format: vi.fn(),
    focus,
    goTo: vi.fn(),
    markErrors: vi.fn(),
    snapshot: (tabId: string) => {
      const model = models.get(tabId)
      return model ? { text: model.text, version: model.version } : { text: state.loadSql(tabId), version: null }
    },
    viewOf: (tabId: string) => views.get(tabId) ?? null,
    showAt: (tabId: string, view: object) => void views.set(tabId, view),
    markSaved: vi.fn((tabId: string, version: number | null) => {
      const model = models.get(tabId)
      if (!model) return current().onDirty(tabId, false)
      model.saved = version ?? model.version
      report(tabId, model)
    }),
    markUnsaved: vi.fn((tabId: string) => {
      const model = models.get(tabId)
      const held = model?.saved ?? -1
      if (model) model.saved = -1
      current().onDirty(tabId, true)
      return held === -1 ? null : held
    }),
    reload: vi.fn((tabId: string, text: string) => {
      const model = models.get(tabId)
      if (model && model.version !== model.saved) return false
      if (model) Object.assign(model, { text, version: model.version + 1, saved: model.version + 1 })
      return true
    }),
    command: vi.fn(),
    replaceText: vi.fn((tabId: string, text: string, force = false, undone?: (back: boolean) => void): Replacement => {
      const model = models.get(tabId)
      if (!model) return 'changed'
      if (!force && model.version !== model.saved) return 'changed'
      if (!force && selected.has(tabId) && model.text !== text) return 'selected'
      const before = { ...model }
      if (model.text !== text) Object.assign(model, { text, version: model.version + 1 })
      model.saved = model.version
      report(tabId, model)
      if (model.version !== before.version) newer.set(tabId, { before, after: { ...model }, undone })
      return 'replaced'
    }),
    flushSaves: () => state.keepUnkeptSql((tabId) => models.get(tabId)?.text)
  } satisfies EditorHandle

  function Editor(given: EditorProps) {
    props = given
    const { ref, activeId } = given
    const text = useRef<HTMLTextAreaElement>(null)
    useImperativeHandle(ref, () => handle)
    useEffect(() => {
      if (!models.has(activeId)) models.set(activeId, { text: state.loadSql(activeId), version: 1, saved: given.startsDirty(activeId) ? -1 : 1 })
      text.current?.focus()
      // Asked once for each window shown, as the real one does.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    }, [activeId])
    // In what Monaco has around its own, by which the script is told from any other text box.
    return (
      <div className="monaco-editor">
        <textarea className="fake-editor" ref={text} readOnly />
      </div>
    )
  }

  return {
    Editor,
    handle,
    views,
    props: current,
    /** Types over the whole text of a query window that has been shown. */
    type: (tabId: string, text: string): void => {
      const model = models.get(tabId)
      if (!model) throw new Error('The editor has not shown that query window.')
      model.text = text
      model.version++
      report(tabId, model)
    },
    /** Selects text in a query window, or with `on` false, nothing. */
    select: (tabId: string, on = true): void => void (on ? selected.add(tabId) : selected.delete(tabId)),
    /** Undo of the last newer text of a query window's file, or with `back` false, Redo of it. */
    undo: (tabId: string, back = true): void => {
      const model = models.get(tabId)
      const last = newer.get(tabId)
      if (!model || !last) throw new Error('The editor has not been given a newer text of that file.')
      const { text, version } = back ? last.before : last.after
      Object.assign(model, { text, version })
      report(tabId, model)
      last.undone?.(back)
    }
  }
}

/** Starts the page on an engine whose answers the test gives. */
export async function startPage({ stored = {}, session = {}, room, main = {}, transactions = [], silent = false }: Options = {}) {
  // Each page has modules of its own, and with them an engine client, row store and storage of its own.
  vi.resetModules()
  const kept = new Map(Object.entries(stored))
  vi.stubGlobal('localStorage', storage(kept, room))
  vi.stubGlobal('sessionStorage', storage(new Map(Object.entries(session))))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
  )
  let ids = 0
  vi.stubGlobal('crypto', { randomUUID: () => `id${++ids}` })
  document.execCommand = vi.fn(() => true)

  /** What the page has asked the main process to call. */
  const told: {
    command?: (command: AppCommand) => void
    open?: (path: string, launched: boolean) => void
    exited?: (why: string) => void
    close?: () => unknown
    copyProblem: Set<(why: string | null) => void>
  } = { copyProblem: new Set() }
  const sent: EngineRequest[] = []
  const port = {
    onmessage: null as ((message: { data: EngineEvent }) => void) | null,
    postMessage: (request: EngineRequest) => void sent.push(request),
    close: () => undefined
  }
  const say = async (event: EngineEvent): Promise<void> => {
    port.onmessage?.({ data: event })
    await settle()
  }
  const api: QueryWorkshopApi = {
    platform: 'win32',
    pathForFile: (file) => (file as unknown as { path: string }).path,
    chooseDatabase: async () => null,
    chooseMemoryFile: async () => null,
    chooseFiles: async () => [],
    chooseSavePath: async () => null,
    readTextFile: async () => ({ text: '', encoding: 'utf8', converted: false, stamp: { mtimeMs: 1, size: 1 } }),
    fileStamp: async () => null,
    writeTextFile: async () => ({ written: true, stamp: { mtimeMs: 2, size: 1 } }),
    confirmOverwrite: async () => 'cancel',
    confirmSave: async () => 'discard',
    confirmClose: async () => 'close',
    confirmDetach: async () => false,
    setActualPlan: vi.fn(),
    setTabMovesFocus: vi.fn(),
    setWordWrap: vi.fn(),
    onScreenReader: () => () => undefined,
    zoomWindow: vi.fn(),
    openHelp: vi.fn(),
    setTheme: vi.fn(),
    setRecentFiles: vi.fn(),
    onOpenRecent: (call) => {
      told.open = call
      return () => undefined
    },
    fileIsGone: async () => false,
    fileIsMissing: async () => false,
    showInFolder: async () => undefined,
    storageChanged: vi.fn(),
    copyText: vi.fn(),
    onCopyProblem: (call) => {
      told.copyProblem.add(call)
      return () => told.copyProblem.delete(call)
    },
    startExport: async () => null,
    parquetDone: vi.fn(),
    writeExport: async () => undefined,
    endExport: async () => undefined,
    connectEngine: () => {
      const event = new Event('message')
      Object.assign(event, { data: { type: ENGINE_PORT_MESSAGE }, ports: [port] })
      Object.defineProperty(event, 'source', { value: window })
      window.dispatchEvent(event)
    },
    onCommand: (call) => {
      told.command = call
      return () => undefined
    },
    onEngineExited: (call) => void (told.exited = call),
    onCloseRequested: (call) => void (told.close = call),
    ...main
  }
  window.queryWorkshop = api

  // The engine client listens to the window for as long as the window is there, which here is longer than the page.
  const listen = vi.spyOn(window, 'addEventListener')
  undo.push(() => {
    for (const [type, listener, options] of listen.mock.calls) window.removeEventListener(type, listener as EventListener, options)
  })

  const text = await import('../../src/renderer/src/state/storage')
  const editor = fakeEditor(text)
  vi.doMock('../../src/renderer/src/components/Editor', () => ({ Editor: editor.Editor }))
  const { App } = await import('../../src/renderer/src/App')
  const host = document.body.appendChild(document.createElement('div'))
  const root: Root = createRoot(host)
  undo.push(() => root.unmount())
  root.render(<App />)
  await settle()
  if (!silent) {
    await say({ type: 'ready', duckdbVersion: 'v1', database: 'memory' })
    await say({ type: 'catalog', catalog: [listed('memory')] })
    if (transactions) await say({ type: 'transactions', tabIds: transactions })
  }

  const one = <T extends Element = HTMLElement>(selector: string, within: ParentNode = host): T => {
    const found = within.querySelector<T>(selector)
    if (!found) throw new Error(`The page has no ${selector}.`)
    return found
  }
  const strip = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.doc-tabs [role="tab"]')]
  const tabs = (): ShownTab[] => {
    const saved = JSON.parse(kept.get('queryworkshop.tabs') ?? '{}') as { tabs?: ShownTab[] }
    return strip().map((tab) => ({
      ...saved.tabs?.find(({ id }) => id === tab.dataset.tabId),
      id: tab.dataset.tabId!,
      title: one('.doc-tab-name', tab).textContent!,
      active: tab.ariaSelected === 'true' || tab.getAttribute('aria-selected') === 'true',
      running: tab.classList.contains('is-running')
    }))
  }
  const active = (): string => tabs().find((tab) => tab.active)!.id
  const click = async (element: Element, init: MouseEventInit = {}): Promise<void> => {
    element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail: 1, ...init }))
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, ...init }))
    await settle()
  }
  const answered = new Set<string>()
  const runs = () =>
    sent.flatMap((each) =>
      each.type === 'run'
        ? [{ tabId: each.tabId, runId: each.runId, sql: each.sql, database: each.database, file: each.file, pieces: each.pieces, plan: each.plan }]
        : []
    )
  /** Ends the last run sent, in the database it was sent for unless another is given. */
  const end = async (changes: Partial<Extract<EngineEvent, { type: 'runEnd' }>> = {}): Promise<void> => {
    const run = runs().at(-1)
    if (!run) throw new Error('Nothing was run.')
    const { tabId, runId, database = 'memory', file } = run
    await say({ type: 'runEnd', tabId, runId, status: 'ok', elapsedMs: 1, database, file, ...changes })
  }
  const command = async (name: AppCommand): Promise<void> => {
    told.command!(name)
    await settle()
  }
  return {
    host,
    root,
    api: api as QueryWorkshopApi & { setActualPlan: Mock; parquetDone: Mock },
    sent,
    say,
    kept,
    told,
    one,
    editor,
    tabs,
    active,
    click,
    /** The database each query window is in, by its title. */
    databases: (): Record<string, string | undefined> => Object.fromEntries(tabs().map((tab) => [tab.title, tab.database])),
    /** What the status bar says that is not of the run, or null when it says none. */
    notice: (): ShownNotice | null => {
      const said = one('.status-text')
      const text = said.textContent!
      if (RUN_STATES.includes(text) || text.startsWith('Waiting for this query window to switch to')) return null
      const whole = said.getAttribute('title')!
      const detail = whole.slice(text.length + 2)
      return {
        text,
        ...(detail === '' ? {} : { detail }),
        error: one('.status-bar').classList.contains('status-error')
      }
    },
    /** The status bar's items of what is so for as long as it is, such as an open transaction. */
    items: (): string[] => [...host.querySelectorAll('.status-item')].map((each) => each.textContent!),
    /** Says that the app's window has the keyboard again, as when the user comes back from another program. */
    comeBack: async (): Promise<void> => {
      window.dispatchEvent(new Event('focus'))
      await settle()
    },
    /** All that the status bar says of the run, or for the moment. */
    status: (): string => one('.status-text').textContent!,
    /** The messages of the query window that is showing. */
    messages: async (): Promise<string[]> => {
      const pane = [...host.querySelectorAll('.pane-tab')].find((each) => each.textContent === 'Messages')!
      if (pane.getAttribute('aria-selected') !== 'true') await click(pane)
      return [...host.querySelectorAll('.message')].map((each) => each.textContent!)
    },
    goTo: async (id: string): Promise<void> => {
      await click(strip().find((tab) => tab.dataset.tabId === id)!)
    },
    command,
    /** Presses a key where the keyboard is, or on `target`. Gives whether the page left it to the browser. */
    press: async (key: string, held: KeyboardEventInit = {}, target: Element = document.activeElement ?? document.body): Promise<boolean> => {
      const left = target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...held }))
      await settle()
      return left
    },
    /** Chooses from the right-click menu of the row of Object Explorer that shows `name`. */
    explorer: async (name: string, item: string): Promise<void> => {
      const row = [...host.querySelectorAll('.tree-row')].find((each) => each.querySelector('.tree-label')?.textContent === name)
      if (!row) throw new Error(`Object Explorer does not show ${name}.`)
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await settle()
      const chosen = [...host.querySelectorAll('[role="menuitem"]')].find((each) => each.textContent === item)
      if (!chosen) throw new Error(`The menu of ${name} has no ${item}.`)
      await click(chosen)
    },
    drop: async (...paths: string[]): Promise<void> => {
      const event = new Event('drop', { bubbles: true, cancelable: true })
      Object.assign(event, { dataTransfer: { types: ['Files'], files: paths.map((path) => ({ path })) } })
      window.dispatchEvent(event)
      await settle()
    },
    pick: async (database: string): Promise<void> => {
      const box = one<HTMLSelectElement>('.database-box')
      box.value = database
      box.dispatchEvent(new Event('change', { bubbles: true }))
      await settle()
    },
    /** What the database box shows. */
    box: (): { value: string; disabled: boolean } => {
      const { value, disabled } = one<HTMLSelectElement>('.database-box')
      return { value, disabled }
    },
    button: (label: string): HTMLButtonElement => {
      const all = [...host.querySelectorAll<HTMLButtonElement>('.toolbar button')]
      const found = all.find((each) => (each.getAttribute('aria-label') ?? each.textContent) === label)
      if (!found) throw new Error(`The toolbar has no ${label}.`)
      return found
    },
    catalog: (...databases: (string | CatalogDatabase)[]): Promise<void> =>
      say({ type: 'catalog', catalog: [listed('memory'), ...databases.map((each) => (typeof each === 'string' ? listed(each) : each))] }),
    /**
     * Answers the first request of the type that has no answer yet: with a value, or with why it failed.
     * `untouched` is for one the engine refused before it changed anything.
     */
    answer: async (type: EngineRequest['type'], value?: unknown, ok = true, untouched?: true): Promise<void> => {
      const request = sent.find((each) => each.type === type && 'requestId' in each && !answered.has(each.requestId))
      if (!request || !('requestId' in request)) throw new Error(`Nothing of type ${type} waits for an answer.`)
      const { requestId } = request
      answered.add(requestId)
      await say(ok ? { type: 'reply', requestId, ok, value } : { type: 'reply', requestId, ok, error: String(value), untouched })
    },
    moves: (): string[] => sent.flatMap((each) => (each.type === 'useDatabase' ? [`${each.tabId}: ${each.database}`] : [])),
    /** The runs sent, each with what says where it is to run and where it is from. */
    runs,
    end,
    /** Runs a query that has these rows of one column, and `changes` as how its result ended. */
    result: async (rows: CellValue[][], changes: { truncated?: boolean; partial?: boolean } = {}, source?: ResultSource): Promise<void> => {
      await command('execute')
      const { tabId, runId } = runs().at(-1)!
      const columns = [{ name: 'a', type: 'INTEGER', align: 'right' as const }]
      await say({ type: 'resultStart', tabId, runId, resultId: 0, columns, source })
      if (rows.length > 0) await say({ type: 'rows', tabId, runId, resultId: 0, rows })
      await say({ type: 'resultEnd', tabId, runId, resultId: 0, rowCount: rows.length, truncated: false, ...changes })
      await end()
    }
  }
}
export type StartedPage = Awaited<ReturnType<typeof startPage>>
