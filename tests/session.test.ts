import { afterEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { CellValue, RunEvent } from '../src/shared/protocol'

let session: EngineSession | undefined
let runCounter = 0

async function open(rowLimit?: number): Promise<EngineSession> {
  session = await EngineSession.open(':memory:', { rowLimit })
  return session
}

async function run(target: EngineSession, sql: string, tabId = 'tab'): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await target.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql }, (event) => events.push(event))
  return events
}

const ofType = <T extends RunEvent['type']>(events: RunEvent[], type: T): Extract<RunEvent, { type: T }>[] =>
  events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type)

const messages = (events: RunEvent[]): string[] => ofType(events, 'message').map((event) => event.text)
const rowsOf = (events: RunEvent[], resultId: number): CellValue[][] =>
  ofType(events, 'rows')
    .filter((event) => event.resultId === resultId)
    .flatMap((event) => event.rows)
const end = (events: RunEvent[]): Extract<RunEvent, { type: 'runEnd' }> => {
  expect(events.at(-1)?.type).toBe('runEnd')
  return events.at(-1) as Extract<RunEvent, { type: 'runEnd' }>
}

afterEach(() => {
  session?.close()
  session = undefined
})

describe('EngineSession.run', () => {
  it('returns columns and rows for a query', async () => {
    const events = await run(await open(), "select 42 as answer, 'duck' as name")
    expect(ofType(events, 'resultStart')[0].columns).toEqual([
      { name: 'answer', type: 'INTEGER', align: 'right', numbers: 'number' },
      { name: 'name', type: 'VARCHAR', align: 'left' }
    ])
    expect(rowsOf(events, 0)).toEqual([[42, 'duck']])
    expect(ofType(events, 'resultEnd')[0]).toMatchObject({ rowCount: 1, truncated: false })
    expect(messages(events)).toEqual(['(1 row)'])
    expect(end(events).status).toBe('ok')
  })

  it('says where a column has numbers, however deep, and names a JSON column JSON', async () => {
    const events = await run(
      await open(),
      "select [1::bigint] as l, {'n': 1.5::decimal(5,2), 't': 'x', 'deep': [{'d': 1}]} as s, " +
        "map {'k': 2::hugeint} as m, ['a'] as words, {'t': 'x'} as plain, '{}'::json as doc, [1, 2]::bigint[2] as arr"
    )
    const columns = ofType(events, 'resultStart')[0].columns
    expect(columns.map((column) => column.numbers)).toEqual([
      { list: 'number' },
      { struct: { n: 'number', deep: { list: { struct: { d: 'number' } } } } },
      { map: { value: 'number' } },
      undefined,
      undefined,
      undefined,
      { list: 'number' }
    ])
    expect(columns[5].type).toBe('JSON')
    expect(columns.every((column) => column.align === 'left')).toBe(true)
  })

  it('runs a multi-statement script in order, one result set per query', async () => {
    const events = await run(
      await open(),
      'create table t(a int); insert into t values (1),(2),(3); select * from t order by a; select count(*) as n from t'
    )
    expect(ofType(events, 'resultStart').map((event) => event.resultId)).toEqual([0, 1])
    expect(rowsOf(events, 0)).toEqual([[1], [2], [3]])
    expect(rowsOf(events, 1)).toEqual([['3']])
    expect(messages(events)).toEqual(['(3 rows affected)', '(3 rows)', '(1 row)'])
    expect(end(events).status).toBe('ok')
  })

  it('reports success for a script that returns nothing', async () => {
    const events = await run(await open(), 'create table t(a int)')
    expect(messages(events)).toEqual(['Commands completed successfully.'])
    expect(end(events).status).toBe('ok')
  })

  it('sends values that survive structured cloning', async () => {
    const events = await run(
      await open(),
      "select 170141183460469231731687303715884105727::hugeint h, date '2026-01-02' d, {a: 1, b: [1, 2]} s, null n, 1.50::decimal(10,2) m"
    )
    const [row] = rowsOf(events, 0)
    expect(row).toEqual(['170141183460469231731687303715884105727', '2026-01-02', { a: 1, b: [1, 2] }, null, '1.50'])
    expect(() => structuredClone(events)).not.toThrow()
  })

  it('stops at the first error and keeps what ran before it', async () => {
    const target = await open()
    const events = await run(target, 'create table t(a int); select * from missing_table; create table never(a int)')
    expect(end(events).status).toBe('error')
    const errors = ofType(events, 'message').filter((event) => event.severity === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0].text).toContain('missing_table')
    const tables = (await target.catalog())[0].objects.map((object) => object.name)
    expect(tables).toEqual(['t'])
  })

  it('runs nothing in a batch that has a syntax error', async () => {
    const target = await open()
    const events = await run(target, 'create table t(a int); selec 1')
    expect(end(events).status).toBe('error')
    expect((await target.catalog())[0].objects).toEqual([])
  })

  it('runs GO batches separately and says which batch failed', async () => {
    const target = await open()
    const events = await run(target, 'create table t(a int)\nGO\nselec 1\nGO\ncreate table u(a int)')
    expect(end(events).status).toBe('error')
    expect(messages(events)[0]).toMatch(/^Batch starting at line 3:/)
    expect((await target.catalog())[0].objects.map((object) => object.name)).toEqual(['t'])
  })

  it('cuts a result off at the row limit and says so', async () => {
    const target = await open(2500)
    const events = await run(target, 'select * from range(10000)')
    expect(rowsOf(events, 0)).toHaveLength(2500)
    expect(ofType(events, 'resultEnd')[0]).toMatchObject({ rowCount: 2500, truncated: true })
    expect(messages(events)[0]).toContain('first 2,500 rows shown')
    // The connection is free again afterwards.
    expect(end(await run(target, 'select 1')).status).toBe('ok')
  })

  it('does not flag a result that exactly fits the row limit', async () => {
    const events = await run(await open(2048), 'select * from range(2048)')
    expect(ofType(events, 'resultEnd')[0]).toMatchObject({ rowCount: 2048, truncated: false })
  })

  it('cancels a running query and leaves the tab usable', async () => {
    const target = await open()
    const events: RunEvent[] = []
    const running = target.run(
      { type: 'run', tabId: 'tab', runId: 'slow', sql: 'select count(*) from range(100000000000) t(i) where i % 7 = 3' },
      (event) => events.push(event)
    )
    await new Promise((resolve) => setTimeout(resolve, 150))
    target.cancel('tab', 'slow')
    await running
    expect(end(events).status).toBe('cancelled')
    expect(messages(events)).toEqual(['Query was cancelled by user.'])
    expect(end(await run(target, 'select 1')).status).toBe('ok')
  })

  it('skips comment-only batches instead of failing on them', async () => {
    const events = await run(await open(), '-- header comment\nGO\nselect 2 as two\nGO\n-- the end')
    expect(end(events).status).toBe('ok')
    expect(rowsOf(events, 0)).toEqual([[2]])
    expect(end(await run(await open(), '-- only a comment')).status).toBe('ok')
  })

  it('cancelAll frees a busy tab for the next run without refusing it', async () => {
    const target = await open()
    await run(target, 'create temp table keep_me(a int)')
    const events: RunEvent[] = []
    const running = target.run(
      { type: 'run', tabId: 'tab', runId: 'slow', sql: 'select count(*) from range(100000000000) t(i) where i % 7 = 3' },
      (event) => events.push(event)
    )
    await new Promise((resolve) => setTimeout(resolve, 150))
    target.cancelAll()
    // Sent before the cancelled run has unwound: it must wait, not be refused.
    const next = await run(target, 'select count(*) from keep_me')
    await running
    expect(end(events).status).toBe('cancelled')
    expect(end(next).status).toBe('ok')
  })

  it('ignores a cancel meant for another run', async () => {
    const target = await open()
    target.cancel('tab', 'nothing-running')
    expect(end(await run(target, 'select 1')).status).toBe('ok')
  })

  it('refuses a second run in a tab that is busy', async () => {
    const target = await open()
    const first = run(target, 'select count(*) from range(200000000) t(i) where i % 7 = 3')
    const second = await run(target, 'select 1')
    expect(end(second).status).toBe('error')
    expect(end(await first).status).toBe('ok')
  })

  it('gives each tab its own connection', async () => {
    const target = await open()
    await run(target, 'create temp table only_here(a int)', 'tab-1')
    expect(end(await run(target, 'select * from only_here', 'tab-1')).status).toBe('ok')
    expect(end(await run(target, 'select * from only_here', 'tab-2')).status).toBe('error')
  })

  it('drops a tab connection on close, even mid-run', async () => {
    const target = await open()
    const events: RunEvent[] = []
    const running = target.run(
      { type: 'run', tabId: 'tab', runId: 'slow', sql: 'select count(*) from range(100000000000) t(i) where i % 7 = 3' },
      (event) => events.push(event)
    )
    await new Promise((resolve) => setTimeout(resolve, 150))
    target.closeTab('tab')
    await running
    expect(end(events).status).toBe('cancelled')
    // A new run in the same tab id gets a fresh connection.
    expect(end(await run(target, 'select 1')).status).toBe('ok')
  })
})

describe('EngineSession.catalog', () => {
  it('lists databases, tables, views and columns', async () => {
    const target = await open()
    await run(target, 'create schema s; create table s.people(id int not null, name varchar); create view v as select 1 as one')
    expect(await target.catalog()).toEqual([
      {
        name: 'memory',
        path: null,
        readOnly: false,
        objects: [
          { kind: 'view', schema: 'main', name: 'v', columns: [{ name: 'one', type: 'INTEGER', nullable: true }] },
          {
            kind: 'table',
            schema: 's',
            name: 'people',
            columns: [
              { name: 'id', type: 'INTEGER', nullable: false },
              { name: 'name', type: 'VARCHAR', nullable: true }
            ]
          }
        ]
      }
    ])
  })
})
