import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import { openTransaction, shutDown } from '../src/engine/closing'
import { EngineSession } from '../src/engine/session'
import type { EngineEvent, RunEvent } from '../src/shared/protocol'
import { closeWarnings, NO_RISKS, readCloseRisks, withEngineRisks } from '../src/shared/closing'

let session: EngineSession | undefined
let dir: string | undefined
let runCounter = 0

async function run(target: EngineSession, sql: string, tabId = 'tab'): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await target.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql }, (event) => events.push(event))
  return events
}

afterEach(() => {
  session?.close()
  session = undefined
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  dir = undefined
})

describe('openTransaction', () => {
  it('is false for a query window that has committed everything', async () => {
    session = await EngineSession.open()
    await run(session, 'CREATE TABLE t (a INTEGER); INSERT INTO t VALUES (1)')
    expect(await openTransaction(session, 'tab')).toBe(false)
    await run(session, 'BEGIN; INSERT INTO t VALUES (2); COMMIT')
    expect(await openTransaction(session, 'tab')).toBe(false)
  })

  it('is true between BEGIN and COMMIT, and only for that query window', async () => {
    session = await EngineSession.open()
    await run(session, 'CREATE TABLE t (a INTEGER)')
    await run(session, 'BEGIN; INSERT INTO t VALUES (1)')
    await run(session, 'SELECT 1', 'other')
    expect(await openTransaction(session, 'tab')).toBe(true)
    expect(await openTransaction(session, 'other')).toBe(false)
    // Asking changes nothing: the transaction is still there to roll back.
    await run(session, 'ROLLBACK')
    expect(await openTransaction(session, 'tab')).toBe(false)
    const events = await run(session, 'SELECT count(*) FROM t')
    expect(events.flatMap((event) => (event.type === 'rows' ? event.rows : []))).toEqual([['0']])
  })

  it('is true in a transaction that has failed and not been rolled back', async () => {
    session = await EngineSession.open()
    await run(session, 'BEGIN; SELECT * FROM no_such_table')
    expect(await openTransaction(session, 'tab')).toBe(true)
    await run(session, 'ROLLBACK')
    expect(await openTransaction(session, 'tab')).toBe(false)
  })

  it('is false for a query window whose database is not attached', async () => {
    session = await EngineSession.open()
    const events: RunEvent[] = []
    await session.run({ type: 'run', tabId: 'tab', runId: 'r', sql: 'SELECT 1', database: 'gone' }, (event) => events.push(event))
    expect(await openTransaction(session, 'tab')).toBe(false)
  })

  it('does not put a query window that was refused its database into another one', async () => {
    dir = mkdtempSync(join(tmpdir(), 'queryworkshop-closing-'))
    session = await EngineSession.open()
    const inGone = async (sql: string): Promise<RunEvent[]> => {
      const events: RunEvent[] = []
      await session!.run({ type: 'run', tabId: 'tab', runId: `gone-${++runCounter}`, sql, database: 'gone' }, (event) => events.push(event))
      return events
    }
    expect((await inGone('CREATE TABLE made_here (a INTEGER)')).at(-1)).toMatchObject({ type: 'runEnd', status: 'error', database: 'gone' })
    expect(await openTransaction(session, 'tab')).toBe(false)
    // Asked again, the script is refused again: it has not been given a place in the home database.
    const again = await inGone('CREATE TABLE made_here (a INTEGER)')
    expect(again.at(-1)).toMatchObject({ type: 'runEnd', status: 'error', database: 'gone' })
    expect(again).toContainEqual(expect.objectContaining({ type: 'message', text: expect.stringContaining('is not attached, so nothing was run') }))
    expect((await session.catalog()).flatMap((database) => database.objects)).toEqual([])
    // And once its database is there, that is where it runs.
    await session.attach({ path: join(dir, 'gone.duckdb'), readOnly: false, create: true })
    const there = await inGone('SELECT current_database()')
    expect(there.at(-1)).toMatchObject({ type: 'runEnd', status: 'ok', database: 'gone' })
    expect(there.flatMap((event) => (event.type === 'rows' ? event.rows : []))).toEqual([['gone']])
  })

  it('is false, and leaves the query alone, while the query window is running one', async () => {
    session = await EngineSession.open()
    const events: RunEvent[] = []
    const running = session.run(
      { type: 'run', tabId: 'tab', runId: 'long', sql: 'SELECT count(*) FROM range(10000000000) t(i) WHERE i % 7 = 3' },
      (event) => events.push(event)
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(await openTransaction(session, 'tab')).toBe(false)
    expect(events.some((event) => event.type === 'runEnd')).toBe(false)
    session.cancel('tab', 'long')
    await running
    expect(events.at(-1)).toMatchObject({ type: 'runEnd', status: 'cancelled' })
  })

  it('makes no connection for a query window that was closed', async () => {
    session = await EngineSession.open()
    await run(session, 'CREATE TEMP TABLE mine (a INTEGER)')
    session.closeTab('tab')
    expect(await openTransaction(session, 'tab')).toBe(false)
    // A connection made by asking would have been in the home database; this one asks for another and is refused.
    const events: RunEvent[] = []
    await session.run({ type: 'run', tabId: 'tab', runId: 'after', sql: 'SELECT 1', database: 'gone' }, (event) => events.push(event))
    expect(events.at(-1)).toMatchObject({ type: 'runEnd', status: 'error' })
  })
})

describe('a page that connects to the engine', () => {
  /** The page's end of a port, as the engine sees it. */
  class FakePort {
    readonly posted: EngineEvent[] = []
    closed = false
    postMessage(event: EngineEvent): void {
      this.posted.push(event)
    }
    on(): void {}
    start(): void {}
    close(): void {
      this.closed = true
    }
  }

  const parent = process as unknown as { parentPort?: unknown }
  afterEach(() => {
    delete parent.parentPort
    vi.doUnmock('../src/engine/session')
    vi.resetModules()
  })

  /**
   * Starts the engine's entry point over a session that holds the given transactions.
   * Returns what hands it the port of a page that has connected.
   */
  async function startEngine(
    tabsInTransaction: (before?: number) => Promise<string[]>,
    tabDatabaseList: () => { tabId: string; database: string }[] = () => [],
    askedSoFar: () => number = () => 0
  ): Promise<(port: FakePort) => Promise<void>> {
    let onMessage: (message: { data: unknown; ports: FakePort[] }) => void = () => undefined
    parent.parentPort = { on: (_event: 'message', listener: typeof onMessage) => (onMessage = listener), postMessage: () => undefined }
    const stub = {
      duckdbVersion: 'v1',
      database: 'memory',
      cancelAll: () => undefined,
      catalog: async () => [],
      vocabulary: async () => ({ keywords: [], functions: [] }),
      tabsInTransaction,
      askedSoFar,
      tabDatabaseList
    }
    vi.resetModules()
    vi.doMock('../src/engine/session', () => ({ EngineSession: { open: async () => stub } }))
    await import('../src/engine/index')
    return async (port) => {
      onMessage({ data: null, ports: [port] })
      // Long enough for everything the engine says as a page connects.
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  it('is told which query windows are inside a transaction', async () => {
    const connect = await startEngine(async () => ['tab'])
    const port = new FakePort()
    await connect(port)
    expect(port.posted[0]).toEqual({ type: 'ready', duckdbVersion: 'v1', database: 'memory' })
    expect(port.posted).toContainEqual({ type: 'transactions', tabIds: ['tab'] })
  })

  it('is told which database each query window is in, before which are inside a transaction', async () => {
    const databases = [{ tabId: 'tab', database: 'other' }]
    const connect = await startEngine(async () => ['tab'], () => databases)
    const port = new FakePort()
    await connect(port)
    expect(port.posted.slice(-2)).toEqual([
      { type: 'tabDatabases', databases },
      { type: 'transactions', tabIds: ['tab'] }
    ])
  })

  it("is told without waiting for the runs it asks for itself, which say so at their end", async () => {
    let marks = 3
    const asked: (number | undefined)[] = []
    const connect = await startEngine(
      async (before) => {
        asked.push(before)
        return []
      },
      () => [],
      () => marks++
    )
    await connect(new FakePort())
    // The mark is taken as the page connects, before anything it asks for.
    expect(asked).toEqual([3])
  })

  it('is told also when no query window is inside a transaction', async () => {
    const connect = await startEngine(async () => [])
    const port = new FakePort()
    await connect(port)
    expect(port.posted.map((event) => event.type)).toEqual(['ready', 'catalog', 'vocabulary', 'transactions'])
    expect(port.posted.at(-1)).toEqual({ type: 'transactions', tabIds: [] })
  })

  it('is told the rest when the transactions cannot be read', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const connect = await startEngine(async () => {
      throw new Error('no answer')
    })
    const port = new FakePort()
    await connect(port)
    expect(port.posted.map((event) => event.type)).toEqual(['ready', 'catalog', 'vocabulary', 'transactions'])
    expect(port.posted.at(-1)).toEqual({ type: 'transactions', tabIds: [] })
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('inside a transaction'), expect.any(Error))
    logged.mockRestore()
  })

  it('is told again when it connects anew, as after a reload, and the page before it is not', async () => {
    let held: string[] = []
    const connect = await startEngine(async () => held)
    const first = new FakePort()
    await connect(first)
    held = ['tab']
    const second = new FakePort()
    await connect(second)
    expect(first.closed).toBe(true)
    expect(first.posted).not.toContainEqual({ type: 'transactions', tabIds: ['tab'] })
    expect(second.posted).toContainEqual({ type: 'transactions', tabIds: ['tab'] })
  })

  it('is told only once when the pages before it are still being answered as it connects', async () => {
    // The first page's question about transactions stays unanswered until the third page has
    // connected. The second page's answer waits for it, as for a cancelled run that is still
    // unwinding, so it reads the databases only once the third page is there. Neither of
    // those answers was meant for the third page, and it must hear only its own.
    let release: (tabIds: string[]) => void = () => undefined
    let asked = 0
    const databases = [{ tabId: 'tab', database: 'other' }]
    const connect = await startEngine(
      () => (++asked === 1 ? new Promise<string[]>((resolve) => (release = resolve)) : Promise.resolve(['tab'])),
      () => databases
    )
    const pages = [new FakePort(), new FakePort(), new FakePort()]
    for (const page of pages) await connect(page)
    const third = pages[2]
    expect(third.posted).not.toContainEqual(expect.objectContaining({ type: 'transactions' }))
    release(['tab'])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(asked).toBe(3)
    expect(third.posted.filter((event) => event.type === 'tabDatabases')).toEqual([{ type: 'tabDatabases', databases }])
    expect(third.posted.filter((event) => event.type === 'transactions')).toEqual([{ type: 'transactions', tabIds: ['tab'] }])
  })
})

describe('shutDown', () => {
  it('leaves everything that was committed in the database file itself', async () => {
    dir = mkdtempSync(join(tmpdir(), 'queryworkshop-closing-'))
    const path = join(dir, 'w.duckdb')
    session = await EngineSession.open()
    await session.attach({ path, readOnly: false, create: true })
    await run(session, 'CREATE TABLE w.t AS SELECT * FROM range(1000) r(a); INSERT INTO w.t VALUES (-1)')
    expect(existsSync(`${path}.wal`)).toBe(true)

    await shutDown(session, new Set())
    session = undefined
    expect(existsSync(`${path}.wal`)).toBe(false)

    // The file is released, and on its own it holds the table.
    const instance = await DuckDBInstance.create(path, { access_mode: 'READ_ONLY' })
    const connection = await instance.connect()
    const reader = await connection.runAndReadAll('SELECT count(*) FROM t')
    expect(Number(reader.getRows()[0][0])).toBe(1001)
    connection.closeSync()
    instance.closeSync()
  })

  it('cancels a running query and waits for it before closing', async () => {
    session = await EngineSession.open()
    const events: RunEvent[] = []
    const running = session.run(
      { type: 'run', tabId: 'tab', runId: 'long', sql: 'SELECT count(*) FROM range(10000000000) t(i) WHERE i % 7 = 3' },
      (event) => events.push(event)
    )
    // Let the query start, so that there is something to interrupt.
    await new Promise((resolve) => setTimeout(resolve, 300))
    const pending = new Set<Promise<unknown>>([running])
    void running.then(() => pending.delete(running))
    await shutDown(session, pending)
    session = undefined
    expect(events.at(-1)).toMatchObject({ type: 'runEnd', status: 'cancelled' })
  })
})

describe('readCloseRisks', () => {
  it('takes a page that cannot say as nothing at risk', () => {
    expect(readCloseRisks(undefined)).toEqual(NO_RISKS)
    expect(readCloseRisks(null)).toEqual(NO_RISKS)
    expect(readCloseRisks('running')).toEqual(NO_RISKS)
    expect(readCloseRisks({ running: 'many', exporting: -1, transactions: NaN, unsaved: 'a.sql' })).toEqual(NO_RISKS)
  })

  it('keeps what the page reported', () => {
    expect(readCloseRisks({ running: 2, exporting: 1, transactions: 1, unsaved: ['a.sql', 7] })).toEqual({
      running: 2,
      exporting: 1,
      transactions: 1,
      unsaved: ['a.sql']
    })
  })

  it('keeps a page saying that it cannot count the transactions yet, and nothing else for it', () => {
    expect(readCloseRisks({ ...NO_RISKS, unsaved: ['a.sql'], transactionsUnknown: true })).toEqual({
      ...NO_RISKS,
      unsaved: ['a.sql'],
      transactionsUnknown: true
    })
    expect(readCloseRisks({ ...NO_RISKS, transactionsUnknown: 'yes' })).not.toHaveProperty('transactionsUnknown')
    expect(readCloseRisks(NO_RISKS)).not.toHaveProperty('transactionsUnknown')
  })
})

describe('withEngineRisks', () => {
  const page = { running: 1, exporting: 0, transactions: 0, unsaved: ['big.sql'], transactionsUnknown: true as const }

  it("keeps the page's unsaved windows and takes the transactions the engine kept", () => {
    // The main process used to ask only the engine then, and big.sql was lost without a word.
    expect(withEngineRisks(page, { running: 0, exporting: 1, transactions: 2, unsaved: [] })).toEqual({
      running: 1,
      exporting: 1,
      transactions: 2,
      unsaved: ['big.sql']
    })
  })

  it('counts a window both know of once', () => {
    expect(withEngineRisks({ ...page, transactions: 1 }, { running: 1, exporting: 0, transactions: 1, unsaved: [] })).toEqual({
      running: 1,
      exporting: 0,
      transactions: 1,
      unsaved: ['big.sql']
    })
  })

  it('leaves the transactions not known when the engine did not answer', () => {
    expect(withEngineRisks(page, null)).toEqual(page)
  })

  it('leaves alone a page that knew', () => {
    const knew = { running: 0, exporting: 0, transactions: 1, unsaved: ['big.sql'] }
    expect(withEngineRisks(knew, { running: 3, exporting: 3, transactions: 3, unsaved: [] })).toBe(knew)
  })
})

describe('closeWarnings', () => {
  it('says nothing when nothing is at risk', () => {
    expect(closeWarnings(NO_RISKS)).toEqual([])
  })

  it('names each thing that would be lost', () => {
    expect(closeWarnings({ running: 1, exporting: 1, transactions: 2, unsaved: ['big.sql'] })).toEqual([
      '1 query window is running a query. It will be cancelled.',
      'Results are being saved to a file. The file will not be written.',
      '2 query windows have an open transaction. It will be rolled back.',
      'Changes that are too large to keep between sessions will be lost: big.sql. Save them to a file first.'
    ])
  })

  it('names only the first few query windows', () => {
    const unsaved = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => `${name}.sql`)
    expect(closeWarnings({ ...NO_RISKS, unsaved })).toEqual([
      'Changes that are too large to keep between sessions will be lost: a.sql, b.sql, c.sql, d.sql, e.sql and 2 more. Save them to a file first.'
    ])
  })
})
