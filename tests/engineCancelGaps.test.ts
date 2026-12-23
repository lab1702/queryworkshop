import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDBInstance, DuckDBPreparedStatement, StatementType } from '@duckdb/node-api'
import type { DuckDBConnection } from '@duckdb/node-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { ExportResult, RunEvent } from '../src/shared/protocol'

let dir: string
let session: EngineSession
let runCounter = 0

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

/**
 * Some ten seconds on one thread, however many the machine has, and no row before it ends. A cancel
 * that was lost lets it run that long, and the test fails on the time it took, not on a time-out.
 */
const LONG = 'select count(*) as n from range(4000000000) t(i) where i % 7 = 3'
/**
 * Far less than LONG takes: a cancel that was honoured stops it in a moment. With room to spare for a
 * slow machine that is running other tests' queries too, and for the crowding queries below.
 */
const PROMPT_MS = 3_000

async function run(sql: string, tabId = 'tab', runId = `run-${++runCounter}`): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId, sql }, (event) => events.push(event))
  return events
}

const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd
const texts = (events: RunEvent[]): string[] => events.flatMap((event) => (event.type === 'message' ? [event.text] : []))

/** The helper that reads how far the temporary sequences have got, as the save asks it just before its query. */
type Sequences = { temporarySequences: (connection: DuckDBConnection) => Promise<string> }

/** Saves LONG's result as Parquet from the query window `tab`, and says how long that took. */
async function save(): Promise<{ result: ExportResult; ms: number }> {
  const started = performance.now()
  const result = await session.exportParquet({
    tabId: 'tab',
    runId: 'export',
    source: { sql: LONG, context: 'memory.main' },
    path: join(dir, 'out.parquet'),
    part: join(dir, 'out.parquet.0123456789ab.part'),
    database: 'memory'
  })
  return { result, ms: performance.now() - started }
}

/** That the save left nothing behind: no file, and no transaction open in its query window. */
async function leftNothing(): Promise<void> {
  expect(readdirSync(dir)).toEqual([])
  expect(existsSync(join(dir, 'out.parquet'))).toBe(false)
  expect(await session.openTransaction('tab')).toBe(false)
  // Not left inside the read-only transaction the save ran its query in.
  const after = await run('create table t as select 1 as a; select a from t')
  expect(end(after).status).toBe('ok')
}

/** DuckDB's own way of running a prepared statement, whatever a test puts in front of it. */
const runPrepared = DuckDBPreparedStatement.prototype.run

/** How many threads Node has to run DuckDB's queries on, each until its query has ended. */
const THREADS = Number(process.env.UV_THREADPOOL_SIZE) || 4

/**
 * Queries, on a DuckDB of their own, that take up every one of those threads for a tenth of a second or so,
 * as queries running in other query windows do. Asked for just before another query, they make that one
 * wait for a thread before DuckDB begins it, and a cancel meanwhile comes before it has begun. The tests
 * cancel at once, so that is long enough, and adds little to how long a test may take.
 *
 * `start` gives a promise that is never rejected, so that a test can leave it until its end without the
 * failure of one of these queries being reported as unhandled meanwhile. Once all of them have ended it
 * holds why the first one that failed did so, or undefined: a test checks it before anything else, so that
 * a failure of its own queries is not taken for a cancel that went wrong.
 */
async function crowding(): Promise<{ start: () => Promise<unknown>; close: () => void }> {
  const instance = await DuckDBInstance.create(':memory:')
  const connections = await Promise.all(Array.from({ length: THREADS }, () => instance.connect()))
  const statements = await Promise.all(
    connections.map((connection) => connection.prepare('select count(*) from range(30000000) t(i) where i % 7 = 3'))
  )
  return {
    start: async () => {
      // All of them, not just until the first fails: close() must not pull a connection from under one still running.
      const outcomes = await Promise.allSettled(statements.map((statement) => runPrepared.call(statement)))
      return outcomes.find((outcome) => outcome.status === 'rejected')?.reason
    },
    // The connections are closed here, and so kept until then. A prepared statement does not keep its
    // connection, and a connection that nothing refers to is closed whenever it is garbage collected,
    // after which its statement fails to run.
    close: () => {
      for (const statement of statements) statement.destroySync()
      for (const connection of connections) connection.closeSync()
      instance.closeSync()
    }
  }
}

/** Fails, saying so, if the crowding queries did not all run, as a `start` of crowding() reports it. */
function crowdRan(failure: unknown): void {
  expect(failure, 'the crowding queries failed, which says nothing about the cancel').toBeUndefined()
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-gaps-'))
  session = await EngineSession.open(':memory:')
  // The query window has a connection, as one whose result is saved always has.
  expect(end(await run('select 1')).status).toBe('ok')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a cancel that comes just before a save as Parquet runs its query', () => {
  it('stops the save when it comes while the temporary sequences are read', async () => {
    const { conditions: helpers } = session as unknown as { conditions: Sequences }
    const read = helpers.temporarySequences.bind(helpers)
    helpers.temporarySequences = async (connection) => {
      session.cancelAll()
      return read(connection)
    }
    const { result, ms } = await save()
    expect(result).toEqual({ rows: 0, cancelled: true })
    expect(ms).toBeLessThan(PROMPT_MS)
    await leftNothing()
  })

  it('stops the save when it comes as the transaction is begun', async () => {
    const { conditions: helpers } = session as unknown as { conditions: Sequences }
    const read = helpers.temporarySequences.bind(helpers)
    let first = true
    helpers.temporarySequences = async (connection) => {
      const sequences = await read(connection)
      // Only before the query: the save reads them again after it.
      if (first) session.cancelAll()
      first = false
      return sequences
    }
    const { result, ms } = await save()
    expect(result).toEqual({ rows: 0, cancelled: true })
    expect(ms).toBeLessThan(PROMPT_MS)
    await leftNothing()
  })

  it('stops the save when it comes after the query was asked for and before DuckDB has begun it', async () => {
    const crowd = await crowding()
    const original = DuckDBPreparedStatement.prototype.run
    let crowded: Promise<unknown> = Promise.resolve()
    DuckDBPreparedStatement.prototype.run = function (this: DuckDBPreparedStatement) {
      if (this.statementType !== StatementType.COPY) return original.call(this)
      crowded = crowd.start()
      const running = original.call(this)
      session.cancelAll()
      return running
    }
    let saved: { result: ExportResult; ms: number }
    let failure: unknown
    try {
      saved = await save()
    } finally {
      DuckDBPreparedStatement.prototype.run = original
      failure = await crowded
      crowd.close()
    }
    crowdRan(failure)
    expect(saved.result).toEqual({ rows: 0, cancelled: true })
    expect(saved.ms).toBeLessThan(PROMPT_MS)
    await leftNothing()
  })
})

describe('a cancel that comes as a statement of a script is asked for', () => {
  it('stops the statement, though DuckDB had not begun it when the cancel came', async () => {
    // Without the fix the cancel is always lost here, but closing the unread result then sometimes runs
    // the whole query and sometimes not. So it is done several times, and each must be stopped at once.
    for (let attempt = 1; attempt <= 5; attempt++) {
      const crowd = await crowding()
      const original = DuckDBPreparedStatement.prototype.stream
      let crowded: Promise<unknown> | undefined
      DuckDBPreparedStatement.prototype.stream = function (this: DuckDBPreparedStatement) {
        if (crowded) return original.call(this)
        crowded = crowd.start()
        const streaming = original.call(this)
        session.cancel('tab', `long-${attempt}`)
        return streaming
      }
      let events: RunEvent[]
      let failure: unknown
      const started = performance.now()
      try {
        events = await run(`${LONG}; create table after_cancel(a int)`, 'tab', `long-${attempt}`)
      } finally {
        DuckDBPreparedStatement.prototype.stream = original
        failure = await crowded
        crowd.close()
      }
      crowdRan(failure)
      expect(performance.now() - started).toBeLessThan(PROMPT_MS)
      expect(end(events)).toMatchObject({ type: 'runEnd', status: 'cancelled' })
      expect(texts(events)).toContain('Query was cancelled by user, in the statement at line 1.')
      expect(events.some((event) => event.type === 'rows')).toBe(false)
      // Nothing after it ran, and the connection is free for the next script.
      const catalog = await session.catalog()
      expect(catalog.flatMap((database) => database.objects.map((object) => object.name))).not.toContain('after_cancel')
      expect(end(await run('select 42')).status).toBe('ok')
    }
  })

  it('stops a statement that changes data, though DuckDB had not begun it when the cancel came', async () => {
    // Such a statement makes its whole change before its result is handed over, and closing that commits it.
    expect(end(await run('create table counted(n bigint)')).status).toBe('ok')
    const crowd = await crowding()
    const original = DuckDBPreparedStatement.prototype.stream
    let crowded: Promise<unknown> | undefined
    DuckDBPreparedStatement.prototype.stream = function (this: DuckDBPreparedStatement) {
      if (crowded) return original.call(this)
      crowded = crowd.start()
      const streaming = original.call(this)
      session.cancel('tab', 'insert')
      return streaming
    }
    let events: RunEvent[]
    let failure: unknown
    const started = performance.now()
    try {
      events = await run(`insert into counted ${LONG}`, 'tab', 'insert')
    } finally {
      DuckDBPreparedStatement.prototype.stream = original
      failure = await crowded
      crowd.close()
    }
    crowdRan(failure)
    expect(performance.now() - started).toBeLessThan(PROMPT_MS)
    expect(end(events)).toMatchObject({ type: 'runEnd', status: 'cancelled' })
    const counted = await run('select count(*) from counted')
    expect(counted.flatMap((event) => (event.type === 'rows' ? event.rows : []))).toEqual([['0']])
  })
})
