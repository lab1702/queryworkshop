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
