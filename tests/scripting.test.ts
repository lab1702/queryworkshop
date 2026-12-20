import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { RunEvent, ScriptAction } from '../src/shared/protocol'

let session: EngineSession

async function run(sql: string, tabId = 'tab'): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId: crypto.randomUUID(), sql }, (event) => events.push(event))
  return events
}

const status = (events: RunEvent[]): string => (events.at(-1) as Extract<RunEvent, { type: 'runEnd' }>).status
const rows = (events: RunEvent[]): unknown[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))

const plain = { database: 'memory', schema: 'main', name: 'orders' }
const awkward = { database: 'my db', schema: 's 1', name: 'Order "Lines"' }
const script = (action: ScriptAction, object = plain): Promise<string> => session.script({ action, ...object })

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
  const setup = await run(`
    create table orders(id integer primary key, customer varchar not null, total decimal(10,2));
    insert into orders select i, 'c' || i, i from range(1500) t(i);
    create view big_orders as select * from orders where total > 100;
    attach ':memory:' as "my db";
    create schema "my db"."s 1";
    create table "my db"."s 1"."Order ""Lines"""(
      id integer, "select" varchar default 'x', qty decimal(10,2), doubled as (qty * 2), "first" integer);
    create index by_qty on "my db"."s 1"."Order ""Lines"""(qty);
    insert into "my db"."s 1"."Order ""Lines""" (id, qty) values (1, 2.5);
  `)
  expect(status(setup)).toBe('ok')
})

afterAll(() => session.close())

describe('scripts for a table with plain names', () => {
  it('selects the top 1000 rows, fully qualified', async () => {
    const sql = await script('selectTop')
    expect(sql).toBe('SELECT * FROM memory.main.orders LIMIT 1000;')
    expect(rows(await run(sql))).toHaveLength(1000)
  })

  it('summarizes', async () => {
    const sql = await script('summarize')
    expect(sql).toMatch(/^-- What SUMMARIZE gives/)
    expect(sql).toContain('system.main.min(id)')
    expect(sql.endsWith('FROM memory.main.orders\n);')).toBe(true)
    expect(rows(await run(sql)).map((row) => row[0])).toEqual(['id', 'customer', 'total'])
  })

  it('scripts SELECT with every column on a line of its own', async () => {
    const sql = await script('select')
    expect(sql).toBe('SELECT id,\n       customer,\n       total\nFROM memory.main.orders;')
    expect(rows(await run(sql))).toHaveLength(1500)
  })

  it('scripts INSERT with a placeholder per column', async () => {
    expect(await script('insert')).toBe(
      'INSERT INTO memory.main.orders (id, customer, total)\n' +
        'VALUES (<id, INTEGER>, <customer, VARCHAR>, <total, DECIMAL(10,2)>);'
    )
    // Asking for the script inserted nothing.
    expect(rows(await run('select count(*) from orders'))).toEqual([['1500']])
  })

  it('scripts DROP without running it', async () => {
    expect(await script('drop')).toBe('DROP TABLE memory.main.orders;')
    expect(await script('drop', { ...plain, name: 'big_orders' })).toBe('DROP VIEW memory.main.big_orders;')
    expect(status(await run('select 1 from orders limit 1'))).toBe('ok')
  })

  it('scripts CREATE for a table and for a view', async () => {
    const table = await script('create')
    expect(table).toContain('CREATE TABLE orders(')
    expect(table).toContain('id INTEGER PRIMARY KEY')
    const view = await script('create', { ...plain, name: 'big_orders' })
    expect(view).toMatch(/^CREATE VIEW big_orders AS\nSELECT/)
  })

  it('refuses INSERT for a view, and reports an object that is gone', async () => {
    await expect(script('insert', { ...plain, name: 'big_orders' })).rejects.toThrow(/is a view/)
    await expect(script('selectTop', { ...plain, name: 'nope' })).rejects.toThrow(/no longer exists/)
    await expect(script('selectTop', { ...plain, database: 'nope' })).rejects.toThrow(/no longer exists/)
  })
})

describe('scripts for names that need quoting', () => {
  it('quotes what must be quoted and nothing else, and the scripts run', async () => {
    const top = await script('selectTop', awkward)
    expect(top).toBe('SELECT * FROM "my db"."s 1"."Order ""Lines""" LIMIT 1000;')
    expect(rows(await run(top))).toHaveLength(1)
    expect(status(await run(await script('summarize', awkward)))).toBe('ok')

    const select = await script('select', awkward)
    // "select" is reserved; first is a word DuckDB accepts as a name unquoted.
    expect(select.replace(/\s+/g, ' ')).toContain('SELECT id, "select", qty, doubled, first FROM')
    expect(rows(await run(select))).toEqual([[1, 'x', '2.50', '5.00', null]])
  })

  it('leaves generated columns out of INSERT', async () => {
    expect(await script('insert', awkward)).toBe(
      'INSERT INTO "my db"."s 1"."Order ""Lines""" (id, "select", qty, first)\n' +
        'VALUES (<id, INTEGER>, <select, VARCHAR>, <qty, DECIMAL(10,2)>, <first, INTEGER>);'
    )
  })

  it('scripts CREATE with its indexes, and the script recreates the table', async () => {
    const create = await script('create', awkward)
    expect(create).toContain('CREATE TABLE "s 1"."Order ""Lines"""(')
    // A column named like a keyword keeps its spelling; unquoted, the formatter would write FIRST.
    expect(create).toContain('"first" INTEGER')
    expect(create).toContain('CREATE INDEX by_qty ON "s 1"."Order ""Lines"""(qty);')

    // Run it in a fresh database with the same schema: it must produce the same table.
    const copy = await run(`attach ':memory:' as copy; use copy; create schema "s 1"; ${create}`, 'copy')
    expect(status(copy)).toBe('ok')
    expect(await session.script({ action: 'create', ...awkward, database: 'copy' })).toBe(create)
  })

  it('names the database in CREATE when the schema is called the same as a database', async () => {
    const setup = await run(
      `attach ':memory:' as amb; create schema amb.amb; create table amb.amb.t(a integer); create index ai on amb.amb.t(a);`,
      'amb'
    )
    expect(status(setup)).toBe('ok')
    const create = await session.script({ action: 'create', database: 'amb', schema: 'amb', name: 't' })
    expect(create).toBe('CREATE TABLE amb.amb.t(a INTEGER);\n\nCREATE INDEX ai ON amb.amb.t(a);')
    // Without the database name DuckDB cannot tell schema from database, and refuses.
    expect(status(await run(`drop table amb.amb.t; use amb; ${create}`, 'amb'))).toBe('ok')
  })

  it('scripts DROP that drops exactly that table', async () => {
    const drop = await script('drop', { ...awkward, database: 'copy' })
    expect(drop).toBe('DROP TABLE copy."s 1"."Order ""Lines""";')
    expect(status(await run(drop, 'other'))).toBe('ok')
    expect(rows(await run(await script('selectTop', awkward)))).toHaveLength(1)
  })
})
