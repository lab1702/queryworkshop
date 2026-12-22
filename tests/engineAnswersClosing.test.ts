// What the engine's process answers the main process that asks it what closing would lose.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ENGINE_CLOSE_RISKS, ENGINE_CLOSE_RISKS_ANSWER } from '../src/shared/protocol'
import type { EngineRequest } from '../src/shared/protocol'

type Listener = (message: { data: unknown; ports: unknown[] }) => void
const parent = process as unknown as { parentPort?: unknown }

/** What the session says is in memory. */
const MEMORY = [{ database: 'memory', tables: 2 }]
let toEngine: Listener
let answers: { type: string; id: number; [key: string]: unknown }[]
let ask: (request: EngineRequest) => void
/** What the engine finds in the databases, once it has, and how often it has looked. */
let catalog: Promise<unknown[]>
let looked: number
/** Ends the work of each kind that is under way. */
let end: { run: () => void; exportParquet: () => void; attach: () => void }

beforeEach(async () => {
  answers = []
  catalog = Promise.resolve([])
  looked = 0
  const work = (what: keyof typeof end) => (): Promise<null> => new Promise((resolve) => (end[what] = () => resolve(null)))
  end = { run: () => undefined, exportParquet: () => undefined, attach: () => undefined }
  parent.parentPort = {
    on: (_event: 'message', listener: Listener) => void (toEngine = listener),
    postMessage: (answer: (typeof answers)[number]) => void answers.push(answer)
  }
  vi.resetModules()
  vi.doMock('../src/engine/session', () => ({
    EngineSession: {
      open: async () => ({
        duckdbVersion: 'v1',
        database: 'memory',
        cancelAll: () => undefined,
        catalog: () => (looked++, catalog),
        memoryTables: () => MEMORY,
        vocabulary: async () => ({ keywords: [], functions: [], types: [] }),
        tabsInTransaction: async () => [],
        askedSoFar: () => 0,
        // Three query windows, one of which would say that it is in a transaction.
        tabDatabaseList: () => ['running', 'saving', 'idle'].map((tabId) => ({ tabId, database: 'memory' })),
        run: work('run'),
        exportParquet: work('exportParquet'),
        attach: work('attach')
      })
    },
    wasUntouched: () => false
  }))
  vi.doMock('../src/engine/closing', () => ({
    openTransaction: async (_session: unknown, tabId: string) => tabId === 'idle',
    shutDown: async () => undefined
  }))
  await import('../src/engine/index')
  let fromPage: (event: { data: unknown }) => void = () => undefined
  const port = {
    on: (_event: 'message', listener: typeof fromPage) => void (fromPage = listener),
    postMessage: () => undefined,
    start: () => undefined,
    close: () => undefined
  }
  toEngine({ data: { type: 'connect' }, ports: [port] })
  ask = (request) => fromPage({ data: request })
})
afterEach(() => {
  vi.useRealTimers()
  delete parent.parentPort
  vi.doUnmock('../src/engine/session')
  vi.doUnmock('../src/engine/closing')
  vi.resetModules()
})

/** The engine's answer to the question, asked as the main process asks it. */
async function closing(quick?: true): Promise<object> {
  const id = answers.length + 1
  toEngine({ data: { type: ENGINE_CLOSE_RISKS, id, ...(quick ? { quick } : {}) }, ports: [] })
  await vi.waitFor(() => expect(answers).toHaveLength(id))
  const { type, id: answered, ...risks } = answers.at(-1)!
  expect([type, answered]).toEqual([ENGINE_CLOSE_RISKS_ANSWER, id])
  return risks
}

describe('the engine, asked what closing would lose', () => {
  it('knows of the windows with a run or a Parquet save under way, which go on after a crash of the page, and asks the rest', async () => {
    expect(await closing()).toEqual({ running: 0, exporting: 0, transactions: 1 })
    ask({ type: 'run', tabId: 'running', runId: 'r', sql: 'select 1' })
    ask({
      type: 'exportParquet',
      requestId: 'e',
      tabId: 'saving',
      runId: 's',
      source: { sql: 'select 1', context: 'memory.main' },
      path: 'a.parquet',
      part: 'a.part',
      database: 'memory'
    })
    await vi.waitFor(async () => expect(await closing()).toEqual({ running: 1, exporting: 1, transactions: 1 }))
    end.run()
    end.exportParquet()
    await vi.waitFor(async () => expect(await closing()).toEqual({ running: 0, exporting: 0, transactions: 1 }))
  })

  it('answers a quick question without asking any window, with the database files being opened', async () => {
    ask({ type: 'attach', requestId: 'a', path: 'shop.duckdb', readOnly: false, create: false })
    await vi.waitFor(async () =>
      expect(await closing(true)).toEqual({ running: 0, exporting: 0, transactions: 0, databases: 1, memoryTables: MEMORY })
    )
    end.attach()
    await vi.waitFor(async () =>
      expect(await closing(true)).toEqual({ running: 0, exporting: 0, transactions: 0, databases: 0, memoryTables: MEMORY })
    )
  })

  it('waits for the catalog being read before it says how many tables are in memory, but not for long', async () => {
    /** Ends a run, after which the engine looks at what is in the databases, and asks while it does. */
    const askWhileLooking = async (id: number): Promise<void> => {
      vi.useRealTimers()
      end.run = () => undefined
      const noRun = end.run
      ask({ type: 'run', tabId: 'running', runId: 'r', sql: 'create table t(a int)' })
      await vi.waitFor(() => expect(end.run).not.toBe(noRun))
      const before = looked
      end.run()
      await vi.waitFor(() => expect(looked).toBeGreaterThan(before))
      // The engine's own second is counted out here, and not by the clock of a machine that may be slow.
      vi.useFakeTimers()
      toEngine({ data: { type: ENGINE_CLOSE_RISKS, id, quick: true }, ports: [] })
      await vi.advanceTimersByTimeAsync(999)
    }
    let read = (): void => undefined
    catalog = new Promise((resolve) => (read = () => resolve([])))
    await askWhileLooking(1)
    expect(answers).toEqual([])
    read()
    await vi.advanceTimersByTimeAsync(0)
    expect(answers).toMatchObject([{ id: 1, memoryTables: MEMORY }])

    catalog = new Promise(() => undefined)
    await askWhileLooking(2)
    expect(answers).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(answers.at(-1)).toMatchObject({ id: 2, memoryTables: MEMORY })
  })
})
