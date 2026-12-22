/** The engine shutting down while a database is being opened: what is written out, and what it tells the main process. */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shutDown } from '../src/engine/closing'
import { EngineSession } from '../src/engine/session'
import {
  ENGINE_CLOSE_RISKS,
  ENGINE_CLOSE_RISKS_ANSWER,
  ENGINE_SHUTDOWN,
  ENGINE_SHUTDOWN_DONE,
  ENGINE_SHUTDOWN_PROGRESS
} from '../src/shared/protocol'
import type { EngineEvent } from '../src/shared/protocol'
import { end, inSession } from './helpers/engineSession'

let dir: string
let session: EngineSession
const { run } = inSession(() => session)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-shutdown-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('shutting down while a database is being opened', () => {
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  /** Reads a database file on its own, as the next start of the app would. */
  async function rowsIn(path: string, query: string): Promise<number> {
    const instance = await DuckDBInstance.create(path, { access_mode: 'READ_ONLY' })
    const connection = await instance.connect()
    try {
      return Number((await connection.runAndReadAll(query)).getRows()[0][0])
    } finally {
      connection.closeSync()
      instance.closeSync()
    }
  }

  it('writes the databases already open out of their .wal files before it waits for the one being opened', async () => {
    const path = join(dir, 'small.duckdb')
    await session.attach({ path, readOnly: false, create: true })
    expect(end(await run('create table small.t (i int); insert into small.t values (1), (2), (3)')).status).toBe('ok')
    expect(existsSync(`${path}.wal`)).toBe(true)

    // An attach of a database whose .wal is large, which DuckDB cannot be stopped in, is still under way.
    let opened = (): void => undefined
    const opening = new Promise<void>((resolve) => (opened = resolve))
    const pending = new Set<Promise<unknown>>([opening])
    void opening.then(() => pending.delete(opening))
    let shut = false
    const shutting = shutDown(session, pending).then(() => (shut = true))

    for (let tries = 0; tries < 250 && existsSync(`${path}.wal`); tries++) await sleep(20)
    // It used to wait for the attach first, and was killed meanwhile with the rows only in the .wal.
    expect(existsSync(`${path}.wal`)).toBe(false)
    expect(shut).toBe(false)
    opened()
    await shutting
    session = await EngineSession.open(':memory:')
    expect(await rowsIn(path, 'select count(*) from t')).toBe(3)
  })

  it('says it is still at work before and after each step and while it waits, so that it is not killed meanwhile', async () => {
    const path = join(dir, 'busy.duckdb')
    await session.attach({ path, readOnly: false, create: true })
    expect(end(await run('create table busy.t as select range as i from range(1000)')).status).toBe('ok')
    let opened = (): void => undefined
    const opening = new Promise<void>((resolve) => (opened = resolve))
    const pending = new Set<Promise<unknown>>([opening])
    void opening.then(() => pending.delete(opening))
    let isOpening = true
    void opening.then(() => (isOpening = false))
    const progress = vi.fn()
    const shutting = shutDown(session, pending, progress, () => isOpening)
    // Once as it starts, and before and after writing the one database out.
    await expect.poll(() => progress.mock.calls.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3)
    const before = progress.mock.calls.length
    // And every second while it waits for the database being opened.
    await expect.poll(() => progress.mock.calls.length - before, { timeout: 10_000 }).toBeGreaterThanOrEqual(2)
    opened()
    await shutting
    session = await EngineSession.open(':memory:')
  })

  it('does not say it is at work while it waits only for a cancelled query to let go, so that one that never does is killed', async () => {
    // A cancelled run that does not unwind, and no database being opened or closed.
    let unwound = (): void => undefined
    const stuck = new Promise<void>((resolve) => (unwound = resolve))
    const pending = new Set<Promise<unknown>>([stuck])
    void stuck.then(() => pending.delete(stuck))
    const progress = vi.fn()
    const writing = vi.spyOn(session, 'checkpointAll')
    const shutting = shutDown(session, pending, progress, () => false)
    // While it writes the databases out it does say so.
    await writing.mock.results[0].value
    const before = progress.mock.calls.length
    await sleep(2200)
    expect(progress.mock.calls.length).toBe(before)
    unwound()
    await shutting
    session = await EngineSession.open(':memory:')
  })

  it('rolls back what a query window left open, and leaves what was committed in the file and not in a .wal', async () => {
    const path = join(dir, 'open.duckdb')
    await session.attach({ path, readOnly: false, create: true })
    expect(end(await run('create table open.t (i int); insert into open.t values (1)')).status).toBe('ok')
    expect(end(await run('begin; insert into open.t values (2)', 'left-open')).status).toBe('ok')
    expect(end(await run('insert into open.t values (3)', 'other')).status).toBe('ok')
    await shutDown(session, new Set())
    session = await EngineSession.open(':memory:')
    expect(existsSync(`${path}.wal`)).toBe(false)
    expect(await rowsIn(path, 'select count(*) from t')).toBe(2)
    expect(await rowsIn(path, 'select count(*) from t where i = 2')).toBe(0)
  })

  it('writes out a database that was being opened as it began, once it is open', async () => {
    const path = join(dir, 'late.duckdb')
    // Made and left with a .wal, as a database the app was ended with is.
    const maker = await EngineSession.open(':memory:')
    const instance = await DuckDBInstance.create(':memory:')
    const connection = await instance.connect()
    await connection.run(`attach '${path.replaceAll("'", "''")}' as late`)
    await connection.run('create table late.t as select range as i from range(10)')
    await connection.run('insert into late.t values (-1)')
    connection.closeSync()
    instance.closeSync()
    maker.close()

    // The attach is under way when the shutdown begins, and is waited for.
    let shutStarted = (): void => undefined
    const started = new Promise<void>((resolve) => (shutStarted = resolve))
    const attaching = started.then(() => session.attach({ path, readOnly: false, create: false }))
    const pending = new Set<Promise<unknown>>([attaching])
    void attaching.finally(() => pending.delete(attaching))
    const shutting = shutDown(session, pending)
    shutStarted()
    await shutting
    session = await EngineSession.open(':memory:')
    expect(existsSync(`${path}.wal`)).toBe(false)
    expect(await rowsIn(path, 'select count(*) from t')).toBe(11)
  })
})

describe("the engine's entry point while a database is being opened", () => {
  class FakePort {
    readonly posted: EngineEvent[] = []
    listener: (event: { data: unknown }) => void = () => undefined
    postMessage(event: EngineEvent): void {
      this.posted.push(event)
    }
    on(_event: 'message', listener: (event: { data: unknown }) => void): void {
      this.listener = listener
    }
    start(): void {}
    close(): void {}
  }

  const parent = process as unknown as { parentPort?: unknown }
  afterEach(() => {
    delete parent.parentPort
    vi.doUnmock('../src/engine/session')
    vi.resetModules()
    vi.restoreAllMocks()
  })

  /** Starts the entry point over a session whose attach waits until it is let go. */
  async function startEngine(): Promise<{
    send: (data: unknown) => void
    port: FakePort
    toMain: unknown[]
    attached: () => void
    calls: string[]
  }> {
    let onMessage: (message: { data: unknown; ports: FakePort[] }) => void = () => undefined
    const toMain: unknown[] = []
    parent.parentPort = {
      on: (_event: 'message', listener: typeof onMessage) => (onMessage = listener),
      postMessage: (message: unknown) => toMain.push(message)
    }
    let attached = (): void => undefined
    const calls: string[] = []
    const stub = {
      duckdbVersion: 'v1',
      database: 'memory',
      cancelAll: () => calls.push('cancelAll'),
      catalog: async () => [],
      memoryTables: () => [],
      vocabulary: async () => ({ keywords: [], functions: [], types: [] }),
      tabsInTransaction: async () => [],
      askedSoFar: () => 0,
      tabDatabaseList: () => [],
      attach: () => new Promise((resolve) => (attached = () => resolve({ name: 'big', path: 'big.duckdb', readOnly: false, alreadyAttached: false }))),
      checkpointAll: async (progress: () => void) => {
        calls.push('checkpointAll')
        progress()
        progress()
      },
      closeTabs: () => calls.push('closeTabs'),
      close: () => calls.push('close')
    }
    vi.resetModules()
    vi.doMock('../src/engine/session', () => ({ EngineSession: { open: async () => stub } }))
    await import('../src/engine/index')
    const port = new FakePort()
    onMessage({ data: null, ports: [port] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // A page that connects has the runs of the page before it cancelled; that is not part of what is tested.
    calls.length = 0
    return { send: (data) => onMessage({ data, ports: [] }), port, toMain, attached: () => attached(), calls }
  }

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

  it('counts a database being opened in what closing would lose, when asked the quick question', async () => {
    const engine = await startEngine()
    engine.port.listener({ data: { type: 'attach', requestId: 'r1', path: 'big.duckdb', readOnly: false, create: false } })
    await settle()
    engine.send({ type: ENGINE_CLOSE_RISKS, id: 1, quick: true })
    // Answered at once, before anything else is done.
    expect(engine.toMain).toContainEqual(expect.objectContaining({ type: ENGINE_CLOSE_RISKS_ANSWER, id: 1, databases: 1 }))

    engine.attached()
    await settle()
    engine.send({ type: ENGINE_CLOSE_RISKS, id: 3, quick: true })
    await settle()
    expect(engine.toMain).toContainEqual(expect.objectContaining({ type: ENGINE_CLOSE_RISKS_ANSWER, id: 3, databases: 0 }))
  })

  it('tells the main process it is still at work while it shuts down, and writes the open databases out first', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const engine = await startEngine()
    engine.port.listener({ data: { type: 'attach', requestId: 'r1', path: 'big.duckdb', readOnly: false, create: false } })
    await settle()
    engine.send({ type: ENGINE_SHUTDOWN })
    await settle()
    const types = (): unknown[] => engine.toMain.map((message) => (message as { type: unknown }).type)
    expect(types()).toContain(ENGINE_SHUTDOWN_PROGRESS)
    expect(types()).not.toContain(ENGINE_SHUTDOWN_DONE)
    // Written out while the attach is still under way, and once more after it.
    expect(engine.calls).toEqual(['cancelAll', 'checkpointAll'])
    // And says so every second while the attach goes on.
    const progressed = (): number => types().filter((type) => type === ENGINE_SHUTDOWN_PROGRESS).length
    const before = progressed()
    await expect.poll(progressed, { timeout: 10_000 }).toBeGreaterThan(before)
    engine.attached()
    // The last thing it does, and it must not come once this test and its stand-in for it are over.
    await expect.poll(() => exit.mock.calls.length, { timeout: 10_000 }).toBe(1)
    expect(types().at(-1)).toBe(ENGINE_SHUTDOWN_DONE)
    expect(engine.calls).toEqual(['cancelAll', 'checkpointAll', 'closeTabs', 'checkpointAll', 'close'])
    expect(types().filter((type) => type === ENGINE_SHUTDOWN_PROGRESS).length).toBeGreaterThanOrEqual(6)
  })
})
