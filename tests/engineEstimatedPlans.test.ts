/** Estimated plans run nothing and lose nothing, and say why where there is none. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'
import { end, errors, inSession, messages, planCount, rowsOf, texts } from './helpers/engineSession'

let session: EngineSession
const { run, count } = inSession(() => session)

beforeEach(async () => {
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
})

describe('Estimated plans inside a transaction', () => {
  it('plans nothing while a transaction is open, so that a statement that cannot be planned does not throw its changes away', async () => {
    expect(end(await run('create table t(i int)', 'a')).status).toBe('ok')
    expect(end(await run('begin; insert into t values (1), (2)', 'b')).status).toBe('ok')

    // The second statement refers to a table the first would make, so it cannot be planned.
    const estimated = await run('create table u as select 1 as x; select * from u', 'b', { plan: 'estimated' })
    expect(end(estimated).status).toBe('error')
    expect(planCount(estimated)).toBe(0)
    expect(errors(estimated)).toEqual([expect.stringContaining('open transaction, so nothing was planned')])
    expect(texts(estimated).some((text) => text.includes('no statement was executed'))).toBe(false)

    expect(await session.openTransaction('b')).toBe(true)
    const committed = await run('commit', 'b')
    expect(end(committed).status).toBe('ok')
    expect(texts(committed)).toEqual(['Commands completed successfully.'])
    expect(await count('t')).toBe(2)
  })

  it('still plans outside a transaction, and after the transaction has ended', async () => {
    expect(end(await run('create table t(i int)', 'b')).status).toBe('ok')
    expect(planCount(await run('select * from t', 'b', { plan: 'estimated' }))).toBe(1)
    expect(end(await run('begin; insert into t values (1); commit', 'b')).status).toBe('ok')
    const after = await run('select * from t; select * from nope', 'b', { plan: 'estimated' })
    expect(planCount(after)).toBe(1)
    expect(errors(after)).toEqual([expect.stringContaining('No plan for: select * from nope')])
  })

  it('says a failed transaction must be rolled back, and plans nothing in it', async () => {
    expect(end(await run('create table t(i int)', 'b')).status).toBe('ok')
    expect(end(await run('begin; insert into t values (1)', 'b')).status).toBe('ok')
    expect(end(await run('select * from nope', 'b')).status).toBe('error')
    const estimated = await run('select * from t', 'b', { plan: 'estimated' })
    expect(end(estimated).status).toBe('error')
    expect(planCount(estimated)).toBe(0)
    expect(errors(estimated)).toEqual([expect.stringContaining('has failed, so nothing was planned. Roll it back')])
    expect(end(await run('rollback', 'b')).status).toBe('ok')
    expect(planCount(await run('select * from t', 'b', { plan: 'estimated' }))).toBe(1)
  })
})

describe('an estimated plan', () => {
  const estimated = (sql: string): Promise<RunEvent[]> => run(sql, 'tab', { plan: 'estimated' })
  const plans = (events: RunEvent[]): number => events.filter((event) => event.type === 'plan').length

  it('runs no part of a PIVOT without an IN list, wherever it is, and says why it has no plan', async () => {
    expect(end(await run('create sequence sq; create table t(k int, v int)')).status).toBe('ok')
    const pivot = "pivot (select nextval('sq') k, 1 v) on k using sum(v)"
    for (const sql of [pivot, `select * from (${pivot})`, `with p as (${pivot}) select * from p`, `create table made as ${pivot}`, `explain analyze ${pivot}`]) {
      const events = await estimated(`${sql}; select 1`)
      expect(end(events).status).toBe('ok')
      expect(plans(events)).toBe(1)
      expect(messages(events, 'error')).toEqual([])
      expect(messages(events)).toEqual([
        expect.stringMatching(/^No plan for: .*\nIt has a PIVOT that does not list its values in IN \(\.\.\.\)\. .* an estimated plan runs nothing\.$/),
        '(1 estimated plan; no statement was executed)'
      ])
    }
    expect(rowsOf(await run("select count(*)::int from duckdb_types() where type_name like '%pivot%'"))).toEqual([[0]])
    expect(rowsOf(await run("select nextval('sq')::int"))).toEqual([[1]])
    // With the values listed there is nothing to be run first.
    expect(plans(await estimated('pivot t on k in (1, 2) using sum(v); select * from t pivot (sum(v) for k in (1, 2))'))).toBe(2)
  })

  it.each(["nextval('sq')", 'uuid()', 'random()', 'current_timestamp', '(1 + 2)'])(
    'says why an ALTER TABLE that adds a column with DEFAULT %s has none, which is no error',
    async (given) => {
      expect(end(await run('create sequence sq; create table t(k int); insert into t values (1)')).status).toBe('ok')
      const sql = `alter table t add column u varchar default ${given}`
      const events = await estimated(`${sql};\nselect k from t`)
      expect(end(events)).toMatchObject({ status: 'ok', unplanned: true })
      expect(plans(events)).toBe(1)
      expect(messages(events, 'error')).toEqual([])
      expect(messages(events)).toEqual([
        `No plan for: ${sql}\nIt adds a column with a DEFAULT that is worked out, such as nextval(...), uuid() or current_timestamp. ` +
          'DuckDB runs that as several statements, which add the column and then fill it in, and has no plan to estimate for them.',
        '(1 estimated plan; no statement was executed)'
      ])
      // Nothing of it was run, and it does run.
      expect(rowsOf(await run('select * from t'))).toEqual([[1]])
      expect(rowsOf(await run("select nextval('sq')::int"))).toEqual([[1]])
      expect(end(await run(sql)).status).toBe('ok')
    }
  )

  it('has a plan for an ALTER TABLE that adds a column with a plain value, and an error for one that is wrong', async () => {
    await run('create table t(k int)')
    expect(plans(await estimated('alter table t add column u int default 5'))).toBe(1)
    const events = await estimated('alter table t add colum u int default uuid( 5')
    expect(end(events).status).toBe('error')
    expect(messages(events, 'error')[0]).toContain('Parser Error')
  })

  it('passes over a COMMENT ON and a COPY FROM DATABASE, which have none, as over an ATTACH', async () => {
    expect(end(await run("create table t(a int); attach ':memory:' as d2")).status).toBe('ok')
    const events = await estimated("comment on table t is 'x'; comment on column t.a is 'y'; copy from database memory to d2; copy t to 'x.csv'; select a from t")
    expect(end(events).status).toBe('ok')
    expect(plans(events)).toBe(2)
    expect(messages(events)).toEqual([
      "No plan for: comment on table t is 'x'\nCOMMENT statements have no plan to estimate.",
      "No plan for: comment on column t.a is 'y'\nCOMMENT statements have no plan to estimate.",
      'No plan for: copy from database memory to d2\nCOPY FROM DATABASE statements have no plan to estimate.',
      '(2 estimated plans; no statement was executed)'
    ])
  })
})

describe('an estimated plan of what an earlier statement of the script would make', () => {
  const estimated = (sql: string): Promise<RunEvent[]> => run(sql, 'tab', { plan: 'estimated' })
  /** What is said of a statement without a plan, with the line that it names and goes to. */
  const lacked = (events: RunEvent[]): [text: string, line?: number][] =>
    events.flatMap((event) => (event.type === 'message' && event.places ? [[event.text, event.places[0].line] as [string, number]] : []))
  beforeEach(async () => {
    expect(end(await run("create table orders(id int, amount int); create schema s; create table s.old(i int); prepare known as select 1")).status).toBe('ok')
  })

  it('is no error, and says to run that one first', async () => {
    const events = await estimated('create temp table recent as\nselect * from orders;\n\nselect id from Recent;\ndrop table recent;\nselect 1')
    expect(end(events)).toMatchObject({ status: 'ok', unplanned: true })
    expect(errors(events)).toEqual([])
    expect(planCount(events)).toBe(2)
    const [first, second] = lacked(events)
    expect(first).toEqual([
      expect.stringMatching(/^No plan for: select id from Recent\nRecent is made by the statement at line 1, which an estimated plan does not run\. Run that first \(.*Enter runs .*\), then select what follows it and press .*L\.$/),
      1
    ])
    expect(second[0]).toContain('No plan for: drop table recent\n')
    expect(texts(events).join()).not.toMatch(/Did you mean|does not exist/)
  })

  it('is told of whatever is made, over the batches of a script and where only a part of it is estimated', async () => {
    for (const [sql, name] of [
      ['create view v as select 1 as a; select * from v', 'v'],
      ['create or replace temporary view "My V" as select 1; select * from "my v"', 'my v'],
      ['create macro f(a) as a + 1; select f(1)', 'f'],
      ['create macro tf() as table select 1; from tf()', 'tf'],
      ["create type mood as enum ('a'); create table m(a mood)", 'mood'],
      ["create sequence sq; select nextval('sq')", 'sq'],
      ['create schema z; create table z.t(i int)', 'z'],
      ['create schema z; create table z.t(i int); insert into z.t values (1)', 't'],
      ["attach ':memory:' as other; create table other.t(i int)", 'other'],
      ["attach ':memory:' as other; select * from other.main.t", 'other'],
      ['prepare p as select 1; execute p', 'p'],
      ['create table if not exists memory.main.fresh(i int); create index ix on fresh(i)', 'fresh'],
      ['alter table orders rename to sales; select * from sales', 'sales'],
      ['alter table orders add column city varchar; select city from orders', 'city'],
      ['alter table orders add if not exists city varchar; update orders set city = 1', 'city'],
      ['alter table orders rename amount to total; insert into orders(total) values (1)', 'total'],
      ['drop table orders; create table orders(id int, "Net Sum" int); select "net sum" from orders', 'net sum'],
      ['create or replace table orders as select id, 1 as one from orders; select orders.one from orders', 'one']
    ]) {
      const events = await estimated(sql)
      expect(errors(events), sql).toEqual([])
      expect(lacked(events).at(-1)?.[0], sql).toContain(`\n${name} is made by the statement at line 1,`)
    }
    const batches = await run('create table made(i int)\nGO\nselect * from made', 'tab', { plan: 'estimated', pieces: [{ line: 1, script: 41 }] })
    expect(errors(batches)).toEqual([])
    expect(lacked(batches)[0][1]).toBe(41)
  })

  it('is an error still where the script would fail all the same', async () => {
    for (const sql of [
      'select * from recent; create table recent as select 1',
      'create table recent as select 1; drop table if exists recent; select * from recent',
      'begin; create table recent as select 1; rollback; select * from recent',
      'create table s.recent as select 1; select * from recent',
      'create temp table recent as select 1; select * from s.recent',
      'create table recent as select 1; select * from recnt',
      'create schema z; select * from z.t',
      'create or replace table orders as select id from orders where amount > 1; select amonut from orders',
      'create or replace table orders as select id from orders where amount > 1; select nope from orders',
      'alter table s.old add column city int; select city from orders',
      'explain create table recent as select 1; select * from recent',
      "select 'create table recent'; select * from recent"
    ]) {
      const events = await estimated(sql)
      expect(end(events).status, sql).toBe('error')
      expect(lacked(events), sql).toEqual([])
      expect(errors(events), sql).toHaveLength(1)
    }
  })
})
