import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'

let dir: string
let session: EngineSession
let runCounter = 0
const started: Promise<unknown>[] = []

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

/**
 * Runs for half a minute or so, longer than a test may take. It does end, so that a cancel that is lost
 * fails its test instead of holding up every test after it.
 */
const SLOW = 'select count(*) from range(10000000000) t(i) where i % 7 = 3'

/** Starts a run without waiting for it. What it emits is in `events` once `done` resolves. */
function start(tabId: string, runId: string, sql: string, emit?: (event: RunEvent) => void): { events: RunEvent[]; done: Promise<unknown> } {
  const events: RunEvent[] = []
  const done = session.run({ type: 'run', tabId, runId, sql }, (event) => {
    events.push(event)
    emit?.(event)
  })
  started.push(done)
  return { events, done }
}

async function run(sql: string, tabId = 'tab'): Promise<RunEvent[]> {
  const { events, done } = start(tabId, `run-${++runCounter}`, sql)
  await done
  return events
}

const texts = (events: RunEvent[]): string[] =>
  events.flatMap((event) => (event.type === 'message' ? [event.text] : []))
const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd
const count = async (table: string): Promise<number> =>
  Number((await run(`select count(*) from ${table}`, 'counter')).flatMap((event) => (event.type === 'rows' ? event.rows : []))[0][0])
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-races-'))
  session = await EngineSession.open(':memory:')
})

afterEach(async () => {
  // Closing a session blocks until its queries end, so a test that failed midway must not leave one running.
  session.cancelAll()
  await Promise.all(started.splice(0))
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a run that waits for a cancelled one to unwind', () => {
  beforeEach(async () => {
    await run('create table log(i int)', 'setup')
  })

  it('can be cancelled before it starts, and then runs nothing', async () => {
    const first = start('x', 'A', SLOW)
    await pause(150)
    session.cancel('x', 'A')
    const second = start('x', 'B', 'insert into log values (1)')
    session.cancel('x', 'B')
    await Promise.all([first.done, second.done])
    expect(end(first.events).status).toBe('cancelled')
    expect(end(second.events).status).toBe('cancelled')
    expect(texts(second.events)).toEqual(['Query was cancelled by user.'])
    expect(await count('log')).toBe(0)
    // The tab is free again.
    expect(end(await run('insert into log values (2)', 'x')).status).toBe('ok')
  })

  it('runs nothing when its tab is closed meanwhile', async () => {
    await run('create temp table mine(i int)', 'x')
    const first = start('x', 'A', SLOW)
    await pause(150)
    session.cancel('x', 'A')
    const second = start('x', 'B', 'insert into log values (1)')
    session.closeTab('x')
    await Promise.all([first.done, second.done])
    expect(end(second.events).status).toBe('cancelled')
    expect(await count('log')).toBe(0)
    // The connection went with the tab: what was temporary in it is gone.
    expect(end(await run('select * from mine', 'x')).status).toBe('error')
  })

  it('is stopped by cancelAll too, and one sent after it still runs', async () => {
    const first = start('x', 'A', SLOW)
    await pause(150)
    session.cancel('x', 'A')
    const second = start('x', 'B', 'insert into log values (1)')
    session.cancelAll()
    const third = start('x', 'C', 'insert into log values (3)')
    await Promise.all([first.done, second.done, third.done])
    expect(end(second.events).status).toBe('cancelled')
    expect(end(third.events).status).toBe('ok')
    expect(await count('log')).toBe(1)
  })
})

describe('a cancel that comes too late to stop anything', () => {
  beforeEach(async () => {
    await run('create table log(i int)', 'setup')
  })

  it('does not report a script as cancelled when all of it ran', async () => {
    const running = start('tab', 'late', 'insert into log values (1)', (event) => {
      if (event.type === 'message') session.cancel('tab', 'late')
    })
    await running.done
    expect(texts(running.events)).toEqual(['(1 row affected)'])
    expect(end(running.events).status).toBe('ok')
    expect(await count('log')).toBe(1)
  })

  it('still reports a script as cancelled when a statement was left unrun', async () => {
    const running = start('tab', 'between', 'insert into log values (1); insert into log values (2)', (event) => {
      if (event.type === 'message') session.cancel('tab', 'between')
    })
    await running.done
    expect(texts(running.events)).toEqual(['(1 row affected)', 'Query was cancelled by user, before the statement at line 1.'])
    expect(end(running.events).status).toBe('cancelled')
    expect(await count('log')).toBe(1)
  })

  it('leaves the tab in the database the script moved it to', async () => {
    await session.attach({ path: join(dir, 'other.duckdb'), readOnly: false, create: true })
    const running = start('tab', 'late', 'use other; create table t(i int); insert into t values (1)', (event) => {
      if (event.type === 'message') session.cancel('tab', 'late')
    })
    await running.done
    expect(end(running.events)).toMatchObject({ status: 'ok', database: 'other' })
  })
})

describe('closing a query window while a database is being detached', () => {
  it('does not make the detach see a transaction that is not there', async () => {
    await session.attach({ path: join(dir, 'y.duckdb'), readOnly: false, create: true })
    const tabs = Array.from({ length: 30 }, (_, index) => `tab-${index}`)
    for (const tabId of tabs) await run('select 1', tabId)
    const detaching = session.detach('y')
    await pause(0)
    for (const tabId of tabs) session.closeTab(tabId)
    await detaching
    expect((await session.catalog()).map((database) => database.name)).toEqual(['memory'])
    // The windows are closed all the same: a new run in one starts afresh.
    await run('create temp table mine(i int)', 'tab-0')
  })

  it('does not hold a closed window\'s open transaction against the next detach', async () => {
    await session.attach({ path: join(dir, 'y.duckdb'), readOnly: false, create: true })
    await run('create table t(i int); begin; insert into t values (1)', 'x')
    // Something is under way when the window is closed, and the detach waits behind it.
    const attaching = session.attach({ path: join(dir, 'z.duckdb'), readOnly: false, create: true })
    session.closeTab('x')
    const detaching = session.detach('y')
    await attaching
    await detaching
    expect((await session.catalog()).map((database) => database.name)).toEqual(['memory', 'z'])
  })

  it('closes the window once the detach is over', async () => {
    await session.attach({ path: join(dir, 'y.duckdb'), readOnly: false, create: true })
    await run('create temp table mine(i int)', 'x')
    const detaching = session.detach('y')
    session.closeTab('x')
    await detaching
    expect(end(await run('select * from mine', 'x')).status).toBe('error')
  })
})
