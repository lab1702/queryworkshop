/** What completion takes for a name defined in WITH, where such a name hides a table, and what only looks like one. */
import { describe, expect, it } from 'vitest'
import { completionOver } from './helpers/completionOver'

const SHOP = `
  create table orders(id integer, status varchar, total decimal(10,2));
  create table customers(id integer, name varchar);
  create table w2(w2col integer);
  create table b(bcol integer);
`
const TREE = 'create table tree(id integer, parent_id integer); create table orders(id integer, total integer)'

describe('a name defined in WITH RECURSIVE, inside its own brackets', () => {
  const { labels } = completionOver(TREE)

  const anchor = 'with recursive tree as (select 1 as depth union all '

  it('is the query itself after the UNION, and hides the table of that name there', () => {
    expect(labels(`${anchor}select depth + 1 from tree where tree.| < 5) select * from tree`)).toEqual(['depth'])
    expect(labels(`${anchor}select | from tree) select * from tree`, 'column')).toEqual(['depth'])
    // In a subquery of that part, and with USING KEY, it is still the query.
    expect(labels(`${anchor}select depth + 1 from tree where depth < (select max(t.|) from tree t)) select 1`)).toEqual(['depth'])
    const keyed = 'with recursive tree(depth) using key (depth) as (select 1 union select depth + 1 from tree where tree.| < 3) select 1'
    expect(labels(keyed)).toEqual(['depth'])
    // An INTERSECT binds tighter than the UNION, so it is part of what follows it.
    expect(labels(`${anchor}select depth + 1 from tree where tree.| > 0 intersect select 2) select 1`)).toEqual(['depth'])
  })

  it('is the table before the UNION, as DuckDB reads it', () => {
    expect(labels('with recursive tree as (select | from tree union all select 1, 2) select 1', 'column')).toContain('parent_id')
    expect(labels('with recursive tree as (select * from tree where tree.| union all select 1, 2) select 1')).toEqual([
      'id',
      'parent_id'
    ])
    // With several UNIONs only the last one starts the part that reads the query.
    expect(
      labels('with recursive tree as (select 1 as depth union all select id from tree t where t.| union all select 3) select 1')
    ).toEqual(['id', 'parent_id'])
  })

  it('is the table where DuckDB does not make the query recursive', () => {
    // No UNION, UNION BY NAME, or an EXCEPT after the UNION.
    expect(labels('with recursive tree as (select * from tree where tree.|) select 1')).toEqual(['id', 'parent_id'])
    expect(labels(`${anchor.replace('union all', 'union by name')}select * from tree where tree.|) select 1`)).toEqual([
      'id',
      'parent_id'
    ])
    expect(labels(`${anchor}select id from tree where tree.| > 0 except select 2) select 1`)).toEqual(['id', 'parent_id'])
  })

  it('still reads the table inside its own brackets without RECURSIVE', () => {
    expect(labels('with tree as (select 1 as depth union all select * from tree where tree.|) select 1')).toEqual([
      'id',
      'parent_id'
    ])
  })
})

describe('where a name defined in WITH hides a table', () => {
  const { labels } = completionOver(TREE)

  it('does in the queries after it in the list and in the query the list is for', () => {
    const recursive = 'with recursive tree as (select 1 as depth union all select depth + 1 from tree where depth < 3)'
    expect(labels(`${recursive}, b as (select tree.| from tree) select 1`)).toEqual(['depth'])
    expect(labels(`${recursive} select tree.| from tree`)).toEqual(['depth'])
  })

  it('does not in the queries before it in the list, which read the table', () => {
    const later = 'tree as (select 1 as depth union all select depth + 1 from tree where depth < 3)'
    expect(labels(`with recursive a as (select tree.| from tree), ${later} select * from a`)).toEqual(['id', 'parent_id'])
    expect(labels('with a as (select orders.| from orders), orders as (select 1 as x) select * from a')).toEqual([
      'id',
      'total'
    ])
  })

  it('does not outside the brackets its WITH list is in', () => {
    const sql = 'select * from (with tree as (select 1 as depth) select * from tree) s, tree t where t.|'
    expect(labels(sql)).toEqual(['id', 'parent_id'])
    expect(labels('select * from (with tree as (select 1 as depth) select tree.| from tree) s')).toEqual(['depth'])
  })
})

describe('named windows', () => {
  const { at, labels } = completionOver(SHOP)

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

describe('a WITH that starts no WITH list', () => {
  const { labels } = completionOver(SHOP)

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
