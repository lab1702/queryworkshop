import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { complete } from '../src/shared/completion'
import type { CompletionContext, CompletionItem } from '../src/shared/completion'

let session: EngineSession
let context: CompletionContext

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
  await session.run(
    {
      type: 'run',
      tabId: 'setup',
      runId: 'setup',
      sql: `
        create table orders(id integer, status varchar, total decimal(10,2));
        create table customers(id integer, name varchar);
        create table w2(w2col integer);
        create table b(bcol integer);
      `
    },
    () => undefined
  )
  context = {
    catalog: await session.catalog(),
    database: 'memory',
    vocabulary: await session.vocabulary()
  }
})

afterAll(() => session.close())

/** Completes at the `|` in `sql`. */
function at(sql: string): CompletionItem[] {
  const offset = sql.indexOf('|')
  const text = sql.replace('|', '')
  return complete(text, offset, context).items
}

const labels = (sql: string, kind?: CompletionItem['kind']): string[] =>
  at(sql)
    .filter((item) => kind === undefined || item.kind === kind)
    .map((item) => item.label)

describe('named windows', () => {
  it('does not take a window after the first for a WITH name that hides a table', () => {
    expect(labels('select | from w2 window w1 as (), w2 as ()', 'column')).toEqual(['w2col'])
    expect(labels('select | from w2 window w1 as (), w2 as ()', 'alias')).not.toContain('w2')
  })

  it('does not offer a named window as a table', () => {
    const items = labels('select * from orders window a as (), b as () union select * from |')
    expect(items).toContain('b')
    expect(
      at('select * from orders window a as (), b as () union select * from |').filter((i) => i.kind === 'alias')
    ).toEqual([])
  })

  it('still reads every name of a WITH list', () => {
    expect(labels('with a as (select 1), b as (select 2) select * from |', 'alias')).toEqual(['a', 'b'])
    expect(labels('with w2 as (select 1 x), c as (select 2) select | from w2', 'column')).toEqual(['x'])
  })

  it('still reads a WITH list in brackets and after a recursive CTE with USING KEY', () => {
    expect(labels('select * from (with a as (select 1), b as (select 2) select * from |)', 'alias')).toEqual(['a', 'b'])
    expect(labels('with recursive a(x) using key (x) as (select 1), b as (select 2) select * from |', 'alias')).toEqual(
      ['a', 'b']
    )
  })
})

describe('PIVOT and UNPIVOT statements', () => {
  it('suggests the pivoted table after PIVOT', () => {
    expect(labels('pivot |', 'table')).toContain('orders')
    expect(labels('unpivot |', 'table')).toContain('orders')
    // A table position, where keywords are not offered.
    expect(labels('pivot |', 'keyword')).toEqual([])
    expect(labels('with c as (select 1) pivot |', 'keyword')).toEqual([])
  })

  it("suggests the pivoted table's columns after ON and USING, in aggregates and in GROUP BY", () => {
    expect(labels('pivot orders on |', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('pivot orders on status using sum(|)', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('pivot orders on status using |', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('pivot orders on status using sum(total) group by |', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('unpivot orders on |', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('create table p as pivot orders on |', 'column')).toEqual(['id', 'status', 'total'])
  })

  it("suggests the columns after the pivoted table's alias", () => {
    expect(labels('pivot orders o on o.|', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('pivot orders as o on status using sum(o.|)', 'column')).toEqual(['id', 'status', 'total'])
  })

  it('reads the pivoted table after a WITH list', () => {
    expect(labels('with c as (select 1) pivot orders on |', 'column')).toEqual(['id', 'status', 'total'])
  })

  it('does not take the PIVOT of a FROM clause for a table position', () => {
    // Not a table position: the columns of the table in FROM come first, as anywhere else.
    expect(labels('from orders pivot |', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('from orders pivot |', 'function').some((name) => name === 'read_csv')).toBe(false)
    expect(labels('from orders pivot (sum(|) for status in (1))', 'column')).toEqual(['id', 'status', 'total'])
  })
})

describe('a WITH that starts no WITH list', () => {
  it('keeps the tables after WITH ORDINALITY in the FROM list', () => {
    expect(labels('select * from range(3) with ordinality r(a, b), orders o where o.|', 'column')).toEqual(
      expect.arrayContaining(['id', 'status', 'total'])
    )
    expect(labels('select * from range(3) with ordinality as r(a, b), |')).toContain('orders')
  })

  it('keeps the tables of the query after TIMESTAMP WITH TIME ZONE', () => {
    expect(
      labels('select cast(x as timestamp with time zone), | from orders, customers c', 'column')
    ).toEqual(expect.arrayContaining(['status', 'name']))
  })
})

describe('PIVOT as a column alias', () => {
  it('is no PIVOT statement after AS in a select list', () => {
    // The same as after any other alias: no table position, so no schemas or table functions first.
    expect(at('select id as pivot |').slice(0, 20)).toEqual(at('select id as other |').slice(0, 20))
  })

  it('still is after the AS of CREATE ... AS', () => {
    expect(labels('create table p as pivot |')).toContain('orders')
  })
})
