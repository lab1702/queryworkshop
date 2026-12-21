import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { splitBatches } from '../src/shared/batches'
import type { RunEvent, RunRequest } from '../src/shared/protocol'

let dir: string
let session: EngineSession
let runCounter = 0
const started: Promise<void>[] = []

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

function start(
  tabId: string,
  sql: string,
  runId = `run-${++runCounter}`,
  plan?: RunRequest['plan']
): { events: RunEvent[]; done: Promise<void> } {
  const events: RunEvent[] = []
  const done = session.run({ type: 'run', tabId, runId, sql, ...(plan ? { plan } : {}) }, (event) => events.push(event))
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

/** Holds the queue of attaches and detaches until `release` is called, as a slow attach would. */
function holdAdmin(): () => void {
  let release = (): void => undefined
  const held = new Promise<void>((resolve) => (release = resolve))
  void (session as unknown as { admin: (task: () => Promise<void>) => Promise<void> }).admin(() => held)
  return release
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review7-'))
  session = await EngineSession.open(':memory:')
})

afterEach(async () => {
  session.cancelAll()
  await Promise.all(started.splice(0))
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a USE that waits for another admin task', () => {
  it('gives no connection to a window closed while it waited', async () => {
    const release = holdAdmin()
    const used = session.useDatabase('closed', 'memory')
    session.closeTab('closed')
    release()
    await used
    expect(session.tabDatabaseList()).toEqual([])
  })

  it('still moves a window that stays open', async () => {
    const release = holdAdmin()
    const used = session.useDatabase('open', 'memory')
    session.closeTab('other')
    release()
    expect(await used).toBe('memory')
    expect(session.tabDatabaseList()).toEqual([{ tabId: 'open', database: 'memory', file: null }])
  })
})

describe('a write to a database attached read-only', () => {
  it('is refused in the name of the statement the user wrote', async () => {
    const { name } = await session.attach({ path: join(dir, 'db.duckdb'), readOnly: false, create: true, alias: 'db' })
    expect(end(await run(`create table ${name}.main.x(a int)`)).status).toBe('ok')
    await session.setReadOnly(name, true)
    for (const [sql, type] of [
      ['insert into db.main.x values (1)', 'INSERT'],
      ['delete from db.main.x', 'DELETE'],
      ['create table db.main.y(a int)', 'CREATE'],
      ['drop table db.main.x', 'DROP']
    ]) {
      const events = await run(sql)
      expect(end(events).status).toBe('error')
      expect(texts(events).join('\n')).toContain(`Cannot execute statement of type "${type}" on database "db"`)
    }
  })

  it('still names an EXECUTE the user wrote', async () => {
    await session.attach({ path: join(dir, 'db.duckdb'), readOnly: false, create: true, alias: 'db' })
    await run('create table db.main.x(a int)')
    await run('prepare put as insert into db.main.x values (1)')
    await session.setReadOnly('db', true)
    const events = await run('execute put')
    expect(end(events).status).toBe('error')
    expect(texts(events).join('\n')).toMatch(/statement of type "(EXECUTE|INSERT)"/)
  })
})

describe('a cancel while actual plans are being set up', () => {
  /** Has the `nth` start of profiling be cancelled under it, as a cancel landing on its settings is. */
  function cancelProfiling(nth: number, runId: string): void {
    const internals = session as unknown as { startProfiling: (tabId: string, connection: unknown) => Promise<string> }
    const startProfiling = internals.startProfiling.bind(session)
    let calls = 0
    internals.startProfiling = async (tabId, connection) => {
      if (++calls < nth) return startProfiling(tabId, connection)
      session.cancel('tab', runId)
      throw new Error('INTERRUPT Error: Interrupted!')
    }
  }

  it('is not reported as plans that are not available, as the run starts', async () => {
    cancelProfiling(1, 'A')
    const { events, done } = start('tab', 'select 1', 'A', 'actual')
    await done
    expect(end(events).status).toBe('cancelled')
    expect(texts(events).join('\n')).not.toMatch(/Actual plans are not available/)
  })

  it('is not reported as plans that are not available, after an EXPLAIN ANALYZE', async () => {
    cancelProfiling(2, 'A')
    const { events, done } = start('tab', 'explain analyze select 1; select 2', 'A', 'actual')
    await done
    expect(end(events).status).toBe('cancelled')
    expect(texts(events).join('\n')).not.toMatch(/Actual plans are not available/)
  })
})

describe('saving a GEOMETRY column as Parquet', () => {
  it('does not report the column as saved as another type', async () => {
    const events = await run(`SELECT 'POINT(1 2)'::GEOMETRY AS g, 1::HUGEINT AS h`)
    const source = events.flatMap((event) => (event.type === 'resultStart' && event.source ? [event.source] : []))[0]
    const path = join(dir, 'geo.parquet')
    const saved = await session.exportParquet({ tabId: 'tab', runId: 'save', source, path, part: `${path}.part` })
    // The HUGEINT is one Parquet lacks; the GEOMETRY is not.
    expect(saved.retyped?.map((column) => column.column)).toEqual(['h'])
  })
})

describe('Script as INSERT for names from a database that is not the user’s', () => {
  it('keeps every placeholder inside its own statement and batch', async () => {
    const setup = await run(`
      create type "we'ird
GO
x>" as integer;
      create table t(
        "a, INTEGER>);
GO
SELECT 'injected' AS x;
--" integer,
        "it's" varchar,
        "/* open" integer,
        s struct("q'
GO" integer),
        w "we'ird
GO
x>",
        e enum('it''s', 'b')
      )`)
    expect(end(setup).status).toBe('ok')
    const sql = await session.script({ action: 'insert', database: 'memory', schema: 'main', name: 't' })
    // One batch, and nothing left open after it: what follows is read as it would be on its own.
    expect(splitBatches(sql)).toHaveLength(1)
    expect(splitBatches(`${sql}\nGO\nSELECT 1`).map((batch) => batch.sql)).toEqual([sql, 'SELECT 1'])
    // A line "GO" is left only inside a quoted name, where it is text.
    expect(sql).toContain(`<s, "STRUCT(""q'\nGO"" INTEGER)">`)
    expect(sql).toContain(`<"it's", VARCHAR>`)
    expect(sql).toContain(`<e, ENUM('it''s', 'b')>`)
  })

  it('reads a type with many doubled quotes in no time', async () => {
    // As DuckDB writes a type, each quote of a field's name or an enum's value is doubled. A pattern
    // that could read a doubled quote as one string ending and the next beginning tried every way of
    // doing so before it failed, here on the line break that no string may hold.
    const field = `"${'x""'.repeat(28)}x\n"`
    const value = `'${"x''".repeat(28)}x\n'`
    expect(end(await run(`create table q(s struct(${field} integer), e enum(${value}))`)).status).toBe('ok')
    const began = Date.now()
    const sql = await session.script({ action: 'insert', database: 'memory', schema: 'main', name: 'q' })
    expect(Date.now() - began).toBeLessThan(1000)
    expect(splitBatches(`${sql}\nGO\nSELECT 1`).map((batch) => batch.sql)).toEqual([sql, 'SELECT 1'])
  })
})
