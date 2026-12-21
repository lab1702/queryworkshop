import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'

let dir: string
let session: EngineSession
let runCounter = 0
const started: Promise<void>[] = []

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

function start(tabId: string, sql: string, runId = `run-${++runCounter}`): { events: RunEvent[]; done: Promise<void> } {
  const events: RunEvent[] = []
  const done = session.run({ type: 'run', tabId, runId, sql }, (event) => events.push(event))
  started.push(done)
  return { events, done }
}

async function run(sql: string, tabId = 'tab'): Promise<RunEvent[]> {
  const { events, done } = start(tabId, sql)
  await done
  return events
}

const texts = (events: RunEvent[]): string[] => events.flatMap((event) => (event.type === 'message' ? [event.text] : []))
const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd
const rows = (events: RunEvent[]): unknown[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
const value = async (sql: string, tabId = 'reader'): Promise<unknown> => rows(await run(sql, tabId))[0]?.[0]

/** Holds the queue of attaches and detaches until `release` is called, as a slow attach would. */
function holdAdmin(): () => void {
  let release = (): void => undefined
  const held = new Promise<void>((resolve) => (release = resolve))
  void (session as unknown as { admin: (task: () => Promise<void>) => Promise<void> }).admin(() => held)
  return release
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review4-'))
  session = await EngineSession.open(':memory:')
})

afterEach(async () => {
  session.cancelAll()
  await Promise.all(started.splice(0))
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a cancel that lands on a query of Query Workshop’s own', () => {
  it('still stops a statement that changes data before it runs', async () => {
    await run('create table log(t timestamptz)', 'setup')
    // The time zone is asked just before a statement whose result has a TIMESTAMPTZ. A cancel that arrives
    // meanwhile interrupts that question, which swallows the interrupt, and not the INSERT.
    const internals = session as unknown as { timeZone: (connection: unknown) => Promise<string | null> }
    const timeZone = internals.timeZone.bind(session)
    internals.timeZone = async (connection) => {
      session.cancel('tab', 'A')
      return timeZone(connection)
    }
    const { events, done } = start('tab', 'insert into log values (now()) returning t', 'A')
    await done
    expect(end(events).status).toBe('cancelled')
    expect(await value('select count(*)::int from log')).toBe(0)
  })
})

describe('asking whether a tab is in a transaction', () => {
  it('does not make the tab look busy while it waits for an attach', async () => {
    await run('select 1')
    const release = holdAdmin()
    const asked = session.openTransaction('tab')
    // A run in the tab is not refused: it waits for the attach, as it would anyway.
    const next = start('tab', 'select 42')
    release()
    await next.done
    expect(texts(next.events)).not.toContain('A query is already running in this tab.')
    expect(rows(next.events)).toEqual([[42]])
    expect(await asked).toBe(false)
  })

  it('does not make a detach queued behind it see a query running', async () => {
    const { name } = await session.attach({ path: join(dir, 'x.duckdb'), readOnly: false, create: true })
    await run('select 1')
    const release = holdAdmin()
    const asked = session.openTransaction('tab')
    const detached = session.detach(name)
    release()
    await expect(detached).resolves.toBeUndefined()
    expect(await asked).toBe(false)
  })

  it('answers at once while an attach is under way, so the end of a run is not held back', async () => {
    await run('begin')
    const release = holdAdmin()
    try {
      const answer = await Promise.race([
        session.openTransaction('tab'),
        new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 2000))
      ])
      expect(answer).toBe(true)
    } finally {
      release()
    }
  })

  it('waits for a detach or a USE that is going through the tabs’ connections', async () => {
    await run('begin')
    const internals = session as unknown as {
      admin: (task: () => Promise<void>) => Promise<void>
      holdTabs: () => Promise<void>
    }
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    let holding = (): void => undefined
    const holds = new Promise<void>((resolve) => (holding = resolve))
    const task = internals.admin(async () => {
      await internals.holdTabs.call(session)
      holding()
      await held
    })
    await holds
    let answered = false
    const asked = session.openTransaction('tab').then((answer) => {
      answered = true
      return answer
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(answered).toBe(false)
    release()
    await task
    expect(await asked).toBe(true)
  })
})

describe('a tab whose search path names a database that is detached', () => {
  it('has that database taken out of its path, and can still run queries', async () => {
    const { name } = await session.attach({ path: join(dir, 'x.duckdb'), readOnly: false, create: true })
    const weird = await session.attach({ path: join(dir, 'w.duckdb'), readOnly: false, create: true, alias: 'we,ird."db' })
    expect(end(await run(`set search_path = 'memory.main,x.main,"we,ird.""db".main'`)).status).toBe('ok')
    await session.detach(name)
    expect(rows(await run('select 1 + 1'))).toEqual([[2]])
    expect(await value("select current_setting('search_path')", 'tab')).toBe('memory.main,"we,ird.""db".main')
    await session.detach(weird.name)
    expect(await value("select current_setting('search_path')", 'tab')).toBe('memory.main')
  })

  it('keeps an entry of one name, which is a schema of the tab’s own database, though a database had that name', async () => {
    await run('create schema sales; create table sales.t as select 7 as x')
    expect(end(await run(`set search_path = 'main,sales'`)).status).toBe('ok')
    const { name } = await session.attach({ path: join(dir, 'sales.duckdb'), readOnly: false, create: true })
    expect(name).toBe('sales')
    await session.detach(name)
    expect(await value("select current_setting('search_path')", 'tab')).toBe('main,sales')
    expect(rows(await run('select * from t'))).toEqual([[7]])
  })

  it('keeps the current schema where that entry comes first', async () => {
    await run('create schema sales; create table sales.t as select 7 as x')
    expect(end(await run(`set search_path = 'sales,main'`)).status).toBe('ok')
    const { name } = await session.attach({ path: join(dir, 'sales.duckdb'), readOnly: false, create: true })
    await session.detach(name)
    expect(await value('select current_schema()', 'tab')).toBe('sales')
  })
})

describe('a tab left with a transaction open on a database that was detached', () => {
  it('says it has one, and can roll it back', async () => {
    const x = await session.attach({ path: join(dir, 'x.duckdb'), readOnly: false, create: true })
    const y = await session.attach({ path: join(dir, 'y.duckdb'), readOnly: false, create: true })
    await run(`create table ${x.name}.t(i int)`, 'setup')
    expect(end(await run(`use ${x.name}; begin; insert into t values (1);`, 'A')).status).toBe('ok')
    expect(end(await run(`detach ${x.name}`, 'B')).status).toBe('ok')
    expect(await session.openTransaction('A')).toBe(true)
    // The open transaction is in the way of closing any other file.
    await expect(session.detach(y.name)).rejects.toThrow(/open transaction/)
    // Ending it runs, though the window's database is gone.
    const rolledBack = await run('rollback', 'A')
    expect(end(rolledBack).status).toBe('ok')
    expect(await session.openTransaction('A')).toBe(false)
    await expect(session.detach(y.name)).resolves.toBeUndefined()
    // Anything else is still refused there.
    expect(texts(await run('select 1', 'A')).join('\n')).toMatch(/is not attached/)
  })
})

describe('the utility connection', () => {
  it('is not misled by macros named as DuckDB’s own catalog functions', async () => {
    await run('create table t(i int)', 'setup')
    await run(
      "create macro duckdb_tables() as table select 'x' as database_name; " +
        "create macro duckdb_databases() as table select 'x' as database_name; " +
        "create macro duckdb_keywords() as table select 'x' as keyword_name; " +
        'create macro lower(s) as 1',
      'setup'
    )
    const memory = (await session.catalog()).find((database) => database.name === 'memory')
    expect(memory?.objects.map((object) => object.name)).toEqual(['t'])
    expect(await session.script({ action: 'selectTop', database: 'memory', schema: 'main', name: 't' })).toMatch(/FROM memory\.main\.t /)
    expect((await session.vocabulary()).keywords.some((keyword) => keyword.name === 'select')).toBe(true)
  })
})

describe('saving a result as Parquet', () => {
  it('takes a database named in another case for the same one', async () => {
    const { name } = await session.attach({ path: join(dir, 'sales.duckdb'), readOnly: false, create: true, alias: 'sales' })
    const events = await run(`USE ${name.toUpperCase()}; SELECT 42 AS n`)
    const source = events.flatMap((event) => (event.type === 'resultStart' && event.source ? [event.source] : []))[0]
    expect(source.context).toBe('SALES.main')
    await session.useDatabase('tab', 'memory')
    await session.useDatabase('tab', name)
    const path = join(dir, 'out.parquet')
    const saved = await session.exportParquet({ tabId: 'tab', runId: 'save', source, path, part: `${path}.part` })
    expect(saved).toEqual({ rows: 1, cancelled: false })
  })
})

describe('whether a database can be reopened by its path', () => {
  it('is said of each database, as a plain attach of its path would find it', async () => {
    const quoted = (name: string): string => `'${join(dir, name).replaceAll('\\', '/')}'`
    await session.attach({ path: join(dir, 'plain.duckdb'), readOnly: false, create: true })
    await run(`attach ${quoted('enc.db')} as enc (encryption_key 'abc')`, 'setup')
    await run(`attach ${quoted('small.db')} as small (block_size 16384)`, 'setup')
    const reopenable = Object.fromEntries((await session.catalog()).map((database) => [database.name, database.reopenable]))
    // A key and options cannot be repeated by the app, which attaches only the path, so it must not remember them.
    expect(reopenable).toEqual({ memory: undefined, plain: undefined, enc: false, small: false })
  })
})
