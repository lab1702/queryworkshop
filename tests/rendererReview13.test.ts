// The page as a whole, tried with a stand-in for React and for the engine: which query window and
// database a file opened goes to, windows whose database has another file now, two windows saved to
// one file, text that fits again, and what is said of a transaction or a result that was lost.
/// <reference path="../src/renderer/src/env.d.ts" />
// The page module brings in the editor, which loads its worker as Vite does.
/// <reference types="vite/client" />
import { afterEach, describe, expect, it, vi } from 'vitest'
import { scriptLine } from '../src/shared/batches'
import { ENGINE_PORT_MESSAGE } from '../src/shared/protocol'
import type { AppCommand, CatalogDatabase, EngineEvent, EngineRequest, FormatResult, PieceLine } from '../src/shared/protocol'
import type { Notice, QueryTab, ResultSet } from '../src/renderer/src/state'

/**
 * As much of React as it takes to call the page's function again whenever its state changes and to
 * run its effects. What it returns is looked through as it is: none of its components is drawn.
 */
const react = vi.hoisted(() => {
  type Slot = Record<string, unknown>
  type Effect = { slot: Slot; run: () => unknown }
  const page = {
    component: null as (() => unknown) | null,
    drawn: undefined as unknown,
    afterDraw: null as (() => void) | null,
    slots: [] as Slot[],
    next: 0,
    effects: [] as Effect[],
    due: false,
    draw(): void {
      page.due = false
      page.next = 0
      page.effects = []
      page.drawn = page.component?.()
      page.afterDraw?.()
      for (const { slot, run } of page.effects) {
        if (typeof slot.cleanup === 'function') slot.cleanup()
        slot.cleanup = run()
      }
    }
  }
  const later = (): void => {
    if (page.due) return
    page.due = true
    setImmediate(page.draw)
  }
  const slotOf = (first: () => Slot): Slot => (page.slots[page.next++] ??= first())
  const same = (a: unknown, b: unknown): boolean =>
    Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((each, index) => Object.is(each, b[index]))
  const stateful = (first: unknown, reduce: (state: unknown, action: unknown) => unknown): [unknown, unknown] => {
    const slot = slotOf(() => {
      const actions: unknown[] = []
      const dispatch = (action: unknown): void => {
        actions.push(action)
        later()
      }
      return { state: first instanceof Function ? first() : first, actions, dispatch }
    })
    for (const action of (slot.actions as unknown[]).splice(0)) slot.state = reduce(slot.state, action)
    return [slot.state, slot.dispatch]
  }
  const remembered = (make: () => unknown, dependencies: unknown): unknown => {
    const slot = slotOf(() => ({}))
    if (!same(slot.dependencies, dependencies)) Object.assign(slot, { dependencies, value: make() })
    return slot.value
  }
  const useEffect = (run: () => unknown, dependencies?: unknown[]): void => {
    const slot = slotOf(() => ({}))
    if (dependencies && same(slot.dependencies, dependencies)) return
    slot.dependencies = dependencies
    page.effects.push({ slot, run })
  }
  const hooks = {
    useReducer: (reduce: (state: unknown, action: unknown) => unknown, _first: unknown, init: () => unknown) => stateful(init, reduce),
    useState: (first: unknown) => stateful(first, (state, action) => (action instanceof Function ? action(state) : action)),
    useRef: (first: unknown) => slotOf(() => ({ current: first })),
    useCallback: (value: unknown, dependencies: unknown) => remembered(() => value, dependencies),
    useMemo: remembered,
    useId: () => 'id',
    useEffect,
    useLayoutEffect: useEffect,
    useImperativeHandle: () => undefined,
    memo: (component: unknown) => component
  }
  return { page, hooks }
})
vi.mock('react', () => ({ ...react.hooks, default: react.hooks }))
// The editor needs Monaco, which needs a real page; its module needs no more of it than this.
vi.mock('monaco-editor/editor/editor.api.js', () => ({
  editor: { EndOfLinePreference: { LF: 1 } },
  languages: { CompletionItemKind: {} }
}))
vi.mock('monaco-editor/features/register.all.js', () => ({}))
vi.mock('monaco-editor/languages/definitions/sql/register.js', () => ({}))
vi.mock('monaco-editor/editor/editor.worker.js?worker', () => ({ default: class {} }))

afterEach(() => {
  react.page.afterDraw = null
  for (const slot of react.page.slots.splice(0)) if (typeof slot.cleanup === 'function') slot.cleanup()
  vi.unstubAllGlobals()
})

/** Lets every promise that can settle do so, and the page be drawn again after it. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve))
}

const pathOf = (name: string): string => `C:\\data\\${name}.duckdb`
/** A database as the engine lists it, whose file is its own unless another is given; `memory` has none. */
const listed = (name: string, path = name === 'memory' ? null : pathOf(name)): CatalogDatabase => ({
  name,
  path,
  readOnly: false,
  objects: [],
  macros: []
})
const attached = (name: string, path = pathOf(name)): object => ({ name, path, readOnly: false, alreadyAttached: false })

type Props = Record<string, any>
interface Options {
  /** What is kept from the last session. */
  stored?: Record<string, string>
  /** How many characters there is room for in all. */
  room?: number
  /** What the main process answers, where it is asked anything. */
  main?: Record<string, unknown>
}

/** Starts the page on an engine whose answers the test gives. */
async function start({ stored = {}, room = Infinity, main = {} }: Options = {}) {
  vi.resetModules()
  Object.assign(react.page, { slots: [], next: 0, effects: [], due: false, afterDraw: null })
  const kept = new Map(Object.entries(stored))
  vi.stubGlobal('localStorage', {
    get length() {
      return kept.size
    },
    key: (index: number) => [...kept.keys()][index] ?? null,
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => {
      let used = value.length
      for (const [other, text] of kept) if (other !== key) used += text.length
      if (used > room) throw new Error('QuotaExceededError')
      kept.set(key, value)
    },
    removeItem: (key: string) => void kept.delete(key)
  })
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => undefined })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {}
      disconnect(): void {}
    }
  )
  let ids = 0
  vi.stubGlobal('crypto', { randomUUID: () => `id${++ids}` })
  // As much of the document as the page looks at: what has the keyboard, and the browser's own Select All.
  const page = {
    querySelector: (): unknown => null,
    getElementById: () => null,
    body: {},
    activeElement: null as unknown,
    execCommand: vi.fn()
  }
  vi.stubGlobal('document', page)

  const listeners: Record<string, ((event: unknown) => void)[]> = {}
  /** What the page has asked the main process to call. */
  const told: {
    command?: (command: AppCommand) => void
    open?: (path: string, launched: boolean) => void
    exited?: () => void
    close?: () => unknown
  } = {}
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
  const windowStub = {
    innerWidth: 1200,
    addEventListener: (type: string, listener: (event: unknown) => void) => void (listeners[type] ??= []).push(listener),
    removeEventListener: () => undefined,
    queryWorkshop: {
      platform: 'win32',
      onEngineExited: (call: () => void) => void (told.exited = call),
      connectEngine: (): void => {
        for (const listener of listeners.message) listener({ source: windowStub, data: { type: ENGINE_PORT_MESSAGE }, ports: [port] })
      },
      onCloseRequested: (call: () => unknown) => void (told.close = call),
      onCommand: (call: (command: AppCommand) => void) => {
        told.command = call
        return () => undefined
      },
      onOpenRecent: (call: (path: string, launched: boolean) => void) => {
        told.open = call
        return () => undefined
      },
      setRecentFiles: () => undefined,
      setActualPlan: () => undefined,
      parquetDone: () => undefined,
      pathForFile: (path: string) => path,
      fileStamp: async () => null,
      fileIsGone: async () => false,
      confirmClose: async () => true,
      confirmSave: async () => 'discard',
      ...main
    }
  }
  vi.stubGlobal('window', windowStub)
  // What the editor's module sets its worker on.
  vi.stubGlobal('self', {})

  const { App } = await import('../src/renderer/src/App')
  const { StatusBar } = await import('../src/renderer/src/components/StatusBar')
  const state = await import('../src/renderer/src/state')
  /** What the editor holds of each query window that has been typed in. */
  const texts = new Map<string, string>()
  const editor = {
    getRunText: (): { sql: string; pieces?: PieceLine[] } => ({ sql: 'select 1' }),
    snapshot: (id: string) => ({ text: texts.get(id) ?? state.loadSql(id), version: 1 }),
    focus: vi.fn(),
    markSaved: () => undefined,
    markUnsaved: () => undefined,
    flushSaves: () => state.keepUnkeptSql((id) => texts.get(id))
  }
  const find = (has: (props: Props) => boolean, node: unknown = react.page.drawn): Props | undefined => {
    if (Array.isArray(node)) {
      for (const each of node) {
        const found = find(has, each)
        if (found) return found
      }
      return undefined
    }
    const props = (node as { props?: Props } | null | undefined)?.props
    if (!props) return undefined
    return has(props) ? props : find(has, props.children ?? null)
  }
  const part = (has: (props: Props) => boolean): Props => {
    const found = find(has)
    if (!found) throw new Error('The page has no such part.')
    return found
  }
  react.page.component = App
  react.page.afterDraw = () => void (part((props) => 'formatSql' in props).ref.current = editor)
  react.page.draw()
  await say({ type: 'ready', duckdbVersion: 'v1', database: 'memory' })
  await say({ type: 'catalog', catalog: [listed('memory')] })
  await say({ type: 'transactions', tabIds: [] })

  const strip = (): Props => part((props) => 'panelId' in props)
  const bar = (): Props => part((props) => 'waitingFor' in props)
  const answered = new Set<string>()
  const tabs = (): QueryTab[] => strip().tabs
  return {
    sent,
    say,
    state,
    texts,
    editor,
    kept,
    page,
    part,
    told,
    tabs,
    active: (): string => strip().activeId,
    /** The database each query window is in, by its title. */
    databases: (): Record<string, string> => Object.fromEntries(tabs().map((tab) => [tab.title, tab.database])),
    /** What the Object Explorer's menus do. */
    explorer: (): Props => part((props) => 'unavailable' in props && 'actions' in props).actions,
    notice: (): Notice | null => bar().notice,
    /** The text of the status bar, and its tooltip, while it says `notice`. */
    said: (notice: Notice): { text: string; title: string | undefined } => {
      const drawn = StatusBar({ ...(bar() as Parameters<typeof StatusBar>[0]), notice }) as unknown
      const { children, title } = find((props) => props.className === 'status-text', drawn)!
      return { text: children, title }
    },
    goTo: async (id: string): Promise<void> => {
      strip().onActivate(id, false)
      await settle()
    },
    command: async (command: AppCommand): Promise<void> => {
      told.command!(command)
      await settle()
    },
    drop: async (...paths: string[]): Promise<void> => {
      // The page listens anew whenever what it does with the files changes: the last to listen is the one that does.
      const nothing = (): void => undefined
      listeners.drop.at(-1)!({ dataTransfer: { types: ['Files'], files: paths }, preventDefault: nothing, stopPropagation: nothing })
      await settle()
    },
    pick: async (database: string): Promise<void> => {
      part((props) => props.className === 'database-box').onChange({ target: { value: database } })
      await settle()
    },
    catalog: (...databases: (string | CatalogDatabase)[]): Promise<void> =>
      say({ type: 'catalog', catalog: [listed('memory'), ...databases.map((each) => (typeof each === 'string' ? listed(each) : each))] }),
    /** Answers the first request of the type that has no answer yet: with a value, or with why it failed. */
    answer: async (type: EngineRequest['type'], value: unknown, ok = true): Promise<void> => {
      const request = sent.find((each) => each.type === type && 'requestId' in each && !answered.has(each.requestId))
      if (!request || !('requestId' in request)) throw new Error(`Nothing of type ${type} waits for an answer.`)
      const { requestId } = request
      answered.add(requestId)
      await say(ok ? { type: 'reply', requestId, ok, value } : { type: 'reply', requestId, ok, error: String(value) })
    },
    moves: (): string[] => sent.flatMap((each) => (each.type === 'useDatabase' ? [`${each.tabId}: ${each.database}`] : [])),
    /** The runs sent, each with what says where it is to run and where it is from. */
    runs: () =>
      sent.flatMap((each) =>
        each.type === 'run' ? [{ tabId: each.tabId, runId: each.runId, database: each.database, file: each.file, pieces: each.pieces }] : []
      ),
    /** Ends the last run sent, in the database it was sent for unless another is given. */
    end: async (changes: Partial<Extract<EngineEvent, { type: 'runEnd' }>> = {}): Promise<void> => {
      const run = sent.findLast((each) => each.type === 'run')
      if (run?.type !== 'run') throw new Error('Nothing was run.')
      const { tabId, runId, database = 'memory', file } = run
      await say({ type: 'runEnd', tabId, runId, status: 'ok', elapsedMs: 1, database, file, ...changes })
    }
  }
}
type Page = Awaited<ReturnType<typeof start>>

describe('database files opened for a query window', () => {
  it('all go to the window they were dropped on, also when the user has gone to another meanwhile', async () => {
    const app = await start()
    const first = app.active()
    await app.command('newQuery')
    const second = app.active()
    await app.goTo(first)
    await app.drop(pathOf('a'), pathOf('b'))
    await app.goTo(second)
    await app.answer('attach', attached('a'))
    await app.answer('useDatabase', 'a')
    await app.answer('attach', attached('b'))
    await app.answer('useDatabase', 'b')
    expect(app.moves()).toEqual([`${first}: a`, `${first}: b`])
    expect(app.databases()).toEqual({ 'SQLQuery1.sql': 'b', 'SQLQuery2.sql': 'memory' })
  })

  it('go to the window that was active when one was asked for in Open Recent, however long it has to wait', async () => {
    const looks: ((gone: boolean) => void)[] = []
    const app = await start({ main: { fileIsGone: () => new Promise((resolve) => looks.push(resolve)) } })
    const first = app.active()
    app.told.open!(pathOf('a'), false)
    await app.command('newQuery')
    looks[0](false)
    await settle()
    await app.answer('attach', attached('a'))
    expect(app.moves()).toEqual([`${first}: a`])
  })

  it('leave the window in a database chosen for it meanwhile, every one of them', async () => {
    for (const ask of ['drop', 'launch'] as const) {
      const app = await start()
      await app.catalog('x')
      if (ask === 'drop') await app.drop(pathOf('a'), pathOf('b'))
      else for (const name of ['a', 'b']) app.told.open!(pathOf(name), true)
      await settle()
      await app.pick('x')
      await app.answer('useDatabase', 'x')
      await app.answer('attach', attached('a'))
      await app.answer('attach', attached('b'))
      expect(app.moves()).toEqual([`${app.active()}: x`])
      expect(app.tabs()[0].database).toBe('x')
    }
  })

  it('leave it there too when it is chosen between two of them', async () => {
    const app = await start()
    await app.catalog('x')
    await app.drop(pathOf('a'), pathOf('b'))
    await app.answer('attach', attached('a'))
    await app.answer('useDatabase', 'a')
    await app.pick('x')
    await app.answer('useDatabase', 'x')
    await app.answer('attach', attached('b'))
    expect(app.tabs()[0].database).toBe('x')
  })

  it('move nothing once their window is closed', async () => {
    const app = await start()
    const first = app.active()
    await app.command('newQuery')
    await app.goTo(first)
    await app.drop(pathOf('a'))
    await app.command('closeQuery')
    await app.answer('attach', attached('a'))
    expect(app.moves()).toEqual([])
    expect(app.databases()).toEqual({ 'SQLQuery2.sql': 'memory' })
  })

  it('that cannot be opened leave the window to the file asked for before them', async () => {
    const paths = [pathOf('a'), pathOf('bad'), pathOf('worse')]
    const app = await start({ main: { chooseDatabase: async () => paths.shift() } })
    for (let file = 0; file < 3; file++) await app.command('openDatabase')
    await app.answer('attach', attached('a'))
    // The ones asked for last are to have the window, for as long as they may.
    expect(app.moves()).toEqual([])
    await app.answer('attach', 'IO Error: not a database', false)
    expect(app.moves()).toEqual([])
    await app.answer('attach', 'IO Error: no database either', false)
    await app.answer('useDatabase', 'a')
    expect(app.tabs()[0].database).toBe('a')
    expect(app.notice()?.text).toBe('Could not open "worse.duckdb": IO Error: no database either')
  })

  it('that cannot be opened leave it in the database the user has chosen since', async () => {
    const paths = [pathOf('a'), pathOf('bad')]
    const app = await start({ main: { chooseDatabase: async () => paths.shift() } })
    await app.catalog('x')
    await app.command('openDatabase')
    await app.command('openDatabase')
    await app.answer('attach', attached('a'))
    await app.pick('x')
    await app.answer('attach', 'IO Error: not a database', false)
    await app.answer('useDatabase', 'x')
    expect(app.moves()).toEqual([`${app.active()}: x`])
  })
})

describe('a query window made while the one it comes from is being switched to another database', () => {
  const script = { text: 'delete from t', encoding: 'utf8', stamp: { mtimeMs: 1, size: 1 } }

  it('starts in the database chosen, when it is for a script that is opened', async () => {
    const app = await start({ main: { chooseFiles: async () => ['C:\\q.sql'], readTextFile: async () => script } })
    await app.catalog('x')
    await app.pick('x')
    await app.command('openFile')
    expect(app.databases()['q.sql']).toBe('x')
    await app.answer('useDatabase', 'x')
    expect(app.databases()).toEqual({ 'SQLQuery1.sql': 'x', 'q.sql': 'x' })
  })

  it('starts there also when it takes the place of the last one, which was closed', async () => {
    const app = await start()
    await app.catalog('x')
    await app.pick('x')
    await app.command('closeQuery')
    expect(app.databases()).toEqual({ 'SQLQuery2.sql': 'x' })
  })
})

describe('a file that a query window is being saved to for the first time', () => {
  /** The page with the first query window being written to q.sql, on a drive that takes its time. */
  const saving = async () => {
    const writes: string[] = []
    let written: () => void = () => undefined
    const app = await start({
      main: {
        chooseSavePath: async () => 'C:\\q.sql',
        chooseFiles: async () => ['c:\\Q.sql'],
        readTextFile: async () => ({ text: 'half', encoding: 'utf8', stamp: { mtimeMs: 1, size: 1 } }),
        writeTextFile: (_path: string, text: string) => {
          writes.push(text)
          return new Promise((resolve) => (written = () => resolve({ written: true, stamp: { mtimeMs: 2, size: 1 } })))
        }
      }
    })
    const first = app.active()
    app.texts.set(first, 'the first')
    await app.command('saveFile')
    const finish = async (): Promise<void> => {
      written()
      await settle()
    }
    return { app, first, writes, finish }
  }

  it('is not written to by another window', async () => {
    const { app, first, writes, finish } = await saving()
    await app.command('newQuery')
    app.texts.set(app.active(), 'the second')
    await app.command('saveFileAs')
    expect(writes).toEqual(['the first'])
    expect(app.notice()?.text).toContain('"q.sql" is open in another query window.')
    await finish()
    expect(app.tabs().map((tab) => [tab.id === first, tab.file?.path])).toEqual([
      [true, 'C:\\q.sql'],
      [false, undefined]
    ])
  })

  it('is not opened in another window: the one being saved is gone to', async () => {
    const { app, first, finish } = await saving()
    await app.command('newQuery')
    await app.command('openFile')
    expect(app.active()).toBe(first)
    await finish()
    expect(app.tabs().map((tab) => tab.title)).toEqual(['q.sql', 'SQLQuery2.sql'])
  })
})

describe('query text that did not fit', () => {
  it('is kept once there is room for it again, so that closing does not warn of it', async () => {
    const app = await start({ room: 1500 })
    const first = app.active()
    expect(app.state.saveSql(first, 'a'.repeat(800))).toBe(true)
    await app.command('newQuery')
    const second = app.active()
    const text = 'b'.repeat(600)
    app.texts.set(second, text)
    expect(app.state.saveSql(second, text)).toBe(false)
    app.part((props) => 'formatSql' in props).onDirty(second, true)
    await settle()
    expect(app.told.close!()).toMatchObject({ unsaved: ['SQLQuery2.sql'] })
    await app.goTo(first)
    await app.command('closeQuery')
    expect(app.told.close!()).toMatchObject({ unsaved: [] })
    expect(app.kept.get(`queryworkshop.sql.${second}`)).toBe(text)
  })

  it('is not told of again each time it is tried and still does not fit', async () => {
    const app = await start({ room: 1000 })
    const full = vi.fn()
    app.state.sqlStorage.onFull = full
    // Text of a window the editor has not shown yet, which is only where it was staged.
    app.state.stageSql('new', 'b'.repeat(2000))
    expect(full).toHaveBeenCalledTimes(1)
    app.state.keepUnkeptSql(() => undefined)
    expect(full).toHaveBeenCalledTimes(1)
    const shown: QueryTab[] = [{ ...app.tabs()[0], id: 'new', dirty: true }]
    expect(app.state.closeRisks(shown).unsaved).toEqual(['SQLQuery1.sql'])
    // As the editor has it now, it fits.
    app.state.keepUnkeptSql(() => 'b')
    expect(app.state.closeRisks(shown).unsaved).toEqual([])
  })

  it('is tried again by the editor as it stores what was typed last, and as another window is closed', async () => {
    const { readFileSync } = await import('node:fs')
    const editor = readFileSync(new URL('../src/renderer/src/components/Editor.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    expect(/const flushSaves = [\s\S]*?\n {2}\}\n/.exec(editor)?.[0]).toMatch(/saves\.clear\(\)\s*keepUnkept\(\)/)
    expect(/\/\/ Dispose the models of closed tabs\.[\s\S]*?\[tabIds\]\)/.exec(editor)?.[0]).toMatch(/keepUnkept\(\)\s*\}, \[tabIds\]\)/)
  })
})

describe("the file of a query window's database", () => {
  const other = 'D:\\other\\shop.duckdb'
  const run = async (app: Page): Promise<ReturnType<Page['runs']>[number]> => {
    await app.command('execute')
    return app.runs().at(-1)!
  }

  it('is the one it had when the window was made for it, whatever has its name now', async () => {
    const app = await start()
    await app.catalog('shop')
    app.explorer().newQuery('shop')
    await settle()
    await app.catalog(listed('shop', other))
    expect(await run(app)).toMatchObject({ database: 'shop', file: pathOf('shop') })
    // Refused by the engine, the run leaves the window where it was: the next one is refused as well.
    await app.end({ status: 'error', file: undefined })
    expect(await run(app)).toMatchObject({ database: 'shop', file: pathOf('shop') })
    await app.end({ status: 'error' })
    // A window made from it is in the same database, and one made for the name now in the other.
    await app.command('newQuery')
    expect(await run(app)).toMatchObject({ database: 'shop', file: pathOf('shop') })
    app.explorer().newQuery('shop')
    await settle()
    expect(await run(app)).toMatchObject({ database: 'shop', file: other })
  })

  it('is the one the engine says a run left the window in, or a connection kept over a reload', async () => {
    const app = await start()
    await app.say({ type: 'tabDatabases', databases: [{ tabId: app.active(), database: 'shop', file: other }] })
    expect(await run(app)).toMatchObject({ database: 'shop', file: other })
    await app.end({ database: 'sales', file: pathOf('sales') })
    expect(await run(app)).toMatchObject({ database: 'sales', file: pathOf('sales') })
    // Not known, it is not taken for that of the database before it.
    await app.end({ database: 'lake', file: undefined })
    expect(await run(app)).toMatchObject({ database: 'lake', file: undefined })
  })

  it('is the one picked in the dropdown or opened for the window, and none once it is detached', async () => {
    const app = await start({ main: { chooseDatabase: async () => other } })
    await app.catalog('sales')
    await app.pick('sales')
    await app.answer('useDatabase', 'sales')
    expect(await run(app)).toMatchObject({ database: 'sales', file: pathOf('sales') })
    await app.end()
    // Also before the catalog has the file that was opened.
    await app.command('openDatabase')
    await app.answer('attach', attached('shop', other))
    await app.answer('useDatabase', 'shop')
    expect(await run(app)).toMatchObject({ database: 'shop', file: other })
    await app.end()
    void app.explorer().detach('shop')
    await app.answer('detach', undefined)
    expect(await run(app)).toMatchObject({ database: 'memory', file: null })
  })

  it('is sent with a result saved as Parquet', async () => {
    const app = await start({ main: { startExport: async () => ({ id: null, path: 'C:\\r.parquet', part: 'C:\\r.part' }) } })
    const { runId, tabId } = await run(app)
    const source = { sql: 'select 1' } as ResultSet['source']
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns: [], source })
    await app.say({ type: 'resultEnd', tabId, runId, resultId: 0, rowCount: 1, truncated: false })
    await app.end({ database: 'shop', file: other })
    await app.command('saveResults')
    expect(app.sent.find((each) => each.type === 'exportParquet')).toMatchObject({ database: 'shop', file: other })
  })

  it('is kept for the next launch when it is a path, and not what another kind of database was connected with', async () => {
    const app = await start()
    for (const [file, keeps] of [
      [other, other],
      ['\\\\server\\share\\shop.duckdb', '\\\\server\\share\\shop.duckdb'],
      ['/home/me/shop.duckdb', '/home/me/shop.duckdb'],
      [null, null],
      ['host=db user=me password=secret', undefined],
      ['https://example.com/shop.duckdb?key=secret', undefined]
    ] as const) {
      await run(app)
      await app.end({ database: 'shop', file })
      expect(JSON.parse(app.kept.get('queryworkshop.tabs')!).tabs[0].databaseFile).toBe(keeps)
    }
  })

  it('comes back at the next launch, or from the remembered databases after a version that did not keep it', async () => {
    const remembered = (...paths: string[]): string => JSON.stringify(paths.map((path) => ({ name: 'Shop', path, readOnly: false })))
    const saved = (more: object = {}): string =>
      JSON.stringify({ tabs: [{ id: 'w', title: 'w', database: 'shop', ...more }], activeId: 'w', nextNumber: 2 })
    for (const [tabs, databases, file] of [
      [saved({ databaseFile: other }), remembered(pathOf('shop')), other],
      [saved({ databaseFile: null }), remembered(pathOf('shop')), null],
      [saved(), remembered(pathOf('shop')), pathOf('shop')],
      // Two of the name, or none: which file the window meant is not known, and nothing is refused for it.
      [saved(), remembered(pathOf('shop'), other), undefined],
      [saved(), remembered(), undefined]
    ] as const) {
      const app = await start({ stored: { 'queryworkshop.tabs': tabs, 'queryworkshop.databases': databases } })
      expect(await run(app)).toMatchObject({ database: 'shop', file })
    }
  })
})

describe('the engine stopping', () => {
  it('is told in every query window whose open transaction went with it', async () => {
    const app = await start()
    await app.command('execute')
    await app.end({ transaction: true })
    await app.command('newQuery')
    await app.command('execute')
    await app.end()
    await app.command('newQuery')
    app.told.exited!()
    await settle()
    const [inTransaction, idle, active] = app.tabs()
    const stopped = 'The database engine stopped unexpectedly. Run a query to restart it.'
    expect(inTransaction).toMatchObject({ status: 'error', pane: 'messages', transaction: false })
    expect(inTransaction.messages.map(({ text }) => text)).toEqual([stopped, app.state.LOST_TRANSACTION])
    expect(idle).toMatchObject({ status: 'ok', messages: [] })
    expect(active.messages.map(({ text }) => text)).toEqual([stopped])
  })

  it('is not said to have rolled back what the run it interrupted may have committed', async () => {
    const app = await start()
    await app.command('execute')
    await app.end({ transaction: true })
    await app.command('execute')
    app.told.exited!()
    await settle()
    const texts = app.tabs()[0].messages.map(({ text }) => text)
    expect(texts).toContain(app.state.MAYBE_LOST_TRANSACTION)
    expect(texts).not.toContain(app.state.LOST_TRANSACTION)
  })
})

describe('what the status bar has no room for', () => {
  const path = 'C:\\Users\\someone\\Documents\\Quarterly Sales Reporting\\results.csv'
  const files = { startExport: async () => ({ id: 1, path }), writeExport: async () => undefined, endExport: async () => undefined }
  /** Saves a result of three rows, cut off as `how` says, and gives what the status bar then says. */
  const save = async (app: Page, how: Partial<ResultSet>): Promise<Notice | null> => {
    app.state.rowStore.set('r', [[], [], []])
    const result: ResultSet = { key: 'r', resultId: 0, columns: [], rowCount: 3, done: true, truncated: false, ...how }
    app.part((props) => 'onPane' in props).onSave(result)
    await settle()
    return app.notice()
  }

  it('is in its tooltip, with whatever more there is to say', async () => {
    const app = await start()
    const news: Notice = { text: `Saved 3 rows to ${path}.`, error: false }
    expect(app.said(news)).toEqual({ text: news.text, title: news.text })
    expect(app.said({ ...news, detail: 'More.' }).title).toBe(`${news.text}\n\nMore.`)
  })

  it('is not the warning that a file lacks a part of the result', async () => {
    const app = await start({ main: files })
    expect(await save(app, { truncated: true })).toEqual({
      text: 'Saved the first 3 rows to results.csv. The result was cut off there, so the file is not all of it.',
      detail: path,
      error: false,
      stays: true
    })
    // One without a warning says where the file is.
    expect(await save(app, {})).toEqual({ text: `Saved 3 rows to ${path}.`, error: false })
  })

  it('is not the types a Parquet file has other than the result', async () => {
    const app = await start({ main: { startExport: async () => ({ id: null, path: 'C:\\out\\r.parquet', part: 'C:\\out\\r.part' }) } })
    await app.command('execute')
    const { runId, tabId } = app.runs()[0]
    const source = { sql: 'select 1' } as ResultSet['source']
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns: [], source })
    await app.say({ type: 'resultEnd', tabId, runId, resultId: 0, rowCount: 1, truncated: false })
    await app.end()
    await app.command('saveResults')
    await app.answer('exportParquet', { rows: 1, cancelled: false, retyped: [{ column: 'a', from: 'HUGEINT', to: 'DECIMAL' }] })
    expect(app.notice()).toMatchObject({ detail: 'C:\\out\\r.parquet', error: false, stays: true })
    expect(app.notice()?.text).toMatch(/ to r\.parquet\. .*a HUGEINT as DECIMAL/)
  })

  it('is there until the next action when it warns, and otherwise for a moment', async () => {
    const app = await start({ main: files })
    const waits: number[] = []
    vi.stubGlobal('setTimeout', (_call: () => void, ms: number) => waits.push(ms))
    await save(app, { truncated: true })
    expect(waits).toEqual([])
    await save(app, {})
    expect(waits).toHaveLength(1)
  })
})

describe('Edit > Select All', () => {
  it("is asked of what has the keyboard, and is the browser's own where that does not take it", async () => {
    const { SELECT_ALL_EVENT } = await import('../src/renderer/src/keys')
    const app = await start()
    const asked: string[] = []
    const focused = (takes: boolean) => ({
      dispatchEvent: (event: Event) => {
        asked.push(`${event.type}, bubbling: ${event.bubbles}`)
        if (takes) event.preventDefault()
        return !event.defaultPrevented
      }
    })
    app.page.activeElement = focused(true)
    await app.command('selectAll')
    expect(app.page.execCommand).not.toHaveBeenCalled()
    app.page.activeElement = focused(false)
    // Also with a dialog open, whose text is selected the browser's way.
    app.page.querySelector = () => ({})
    await app.command('selectAll')
    expect(app.page.execCommand).toHaveBeenCalledExactlyOnceWith('selectAll')
    expect(asked).toEqual(Array(2).fill(`${SELECT_ALL_EVENT}, bubbling: true`))
  })
})

describe('the keyboard, when a run disables the toolbar control that has it', () => {
  it('goes to the editor, and stays where it is when that is anywhere else', async () => {
    const app = await start()
    const button = { matches: () => true }
    app.part((props) => props.role === 'toolbar').ref.current = { contains: (element: unknown) => element === button }
    app.page.activeElement = { matches: () => true }
    await app.command('execute')
    await app.end()
    expect(app.editor.focus).not.toHaveBeenCalled()
    app.page.activeElement = button
    await app.command('execute')
    expect(app.editor.focus).toHaveBeenCalledTimes(1)
  })

  it('is not taken by a click on a button, but is by one on the dropdown', async () => {
    const app = await start()
    const takes = (on: string): boolean => {
      const preventDefault = vi.fn()
      const target = { closest: (selector: string) => (selector === on ? {} : null) }
      app.part((props) => props.role === 'toolbar').onMouseDown({ target, preventDefault })
      return preventDefault.mock.calls.length === 0
    }
    expect(takes('button')).toBe(false)
    expect(takes('select')).toBe(true)
  })
})

describe('the lines of what is selected', () => {
  type Range = { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }
  const range = (startLineNumber: number, startColumn: number, endLineNumber: number, endColumn: number): Range => ({
    startLineNumber,
    startColumn,
    endLineNumber,
    endColumn
  })
  const lines = ['-- one', '-- two', 'select 1', 'GO', 'select nope', 'GO', 'select 7 GO']
  /** As much of the editor's text as the page reads. */
  const model = {
    getValue: () => lines.join('\r\n'),
    getEOL: () => '\r\n',
    isDisposed: () => false,
    getLineMaxColumn: (line: number) => lines[line - 1].length + 1,
    getValueInRange: ({ startLineNumber, startColumn, endLineNumber, endColumn }: Range, eol?: number) =>
      lines
        .slice(startLineNumber - 1, endLineNumber)
        .map((line, index, all) => line.slice(index === 0 ? startColumn - 1 : 0, index === all.length - 1 ? endColumn - 1 : undefined))
        .join(eol === undefined ? '\r\n' : '\n')
  }

  it("are the script's, for one selection and for several", async () => {
    const { selectedText } = await import('../src/renderer/src/components/Editor')
    // Nothing is selected: the whole script, whose lines are its own.
    expect(selectedText(model, [range(3, 2, 3, 2)])).toEqual({ sql: lines.join('\r\n') })
    const one = selectedText(model, [range(3, 1, 5, 12)])
    expect(one.sql).toBe('select 1\r\nGO\r\nselect nope')
    expect(scriptLine(3, one.pieces)).toBe(5)
    // Made in any order, two of them on one line, and with a cursor beside them.
    const several = selectedText(model, [range(7, 10, 7, 12), range(2, 1, 2, 1), range(7, 1, 7, 9), range(3, 1, 4, 3)])
    expect(several.sql.split('\r\n')).toEqual(['select 1', 'GO', 'select 7', 'GO'])
    expect([1, 2, 3, 4].map((line) => scriptLine(line, several.pieces))).toEqual([3, 4, 7, 7])
  })

  it('go with a run, and with each piece that is formatted', async () => {
    const app = await start()
    const pieces = [{ line: 1, script: 3 }]
    app.editor.getRunText = () => ({ sql: 'select 1', pieces })
    await app.command('execute')
    expect(app.runs()[0].pieces).toEqual(pieces)
    void app.part((props) => 'formatSql' in props).formatSql('select 1', pieces)
    expect(app.sent.at(-1)).toMatchObject({ type: 'format', sql: 'select 1', pieces })

    const { formatSelections } = await import('../src/renderer/src/components/Editor')
    const asked: (PieceLine[] | undefined)[] = []
    const formatter = {
      formatSql: async (sql: string, from?: PieceLine[]): Promise<FormatResult> => {
        asked.push(from)
        return { sql, problems: [] }
      },
      onFormatted: () => undefined
    }
    await formatSelections(model, [range(3, 1, 3, 4), range(5, 1, 6, 3)], { isCancellationRequested: false }, formatter)
    expect(asked).toEqual([[{ line: 1, script: 3 }], [{ line: 1, script: 5 }]])
  })
})
