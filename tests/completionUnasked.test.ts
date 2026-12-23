/**
 * What the list that opens by itself has, which is less than Ctrl+Space gives where an alias or the name of something new
 * may be typed, where Enter takes from it the suggestion the user has gone to, which is not where the word may be a name
 * the user makes up, and where Tab is for the script though a list is open.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { complete, enterTakes, offeredUnasked, tabPasses } from '../src/shared/completion'
import type { CompletionContext } from '../src/shared/completion'
import { completionOver } from './helpers/completionOver'

const { opened } = completionOver(
  'create table orders(order_id integer, jo integer, whole integer); create table customers(id integer, name varchar); create table totals(total integer)'
)
let context: CompletionContext
beforeAll(() => {
  context = opened().context
})

function at(sql: string): { unasked: string[]; asked: string[]; enterTakes: boolean; tabPasses: boolean } {
  const offset = sql.indexOf('|')
  const text = sql.replace('|', '')
  const result = complete(text, offset, context)
  const typed = text.slice(result.from, offset)
  const unasked = offeredUnasked(result, typed)
  return {
    unasked: unasked.map((item) => item.label),
    asked: result.items.map((item) => item.label),
    enterTakes: enterTakes({ ...result, items: unasked }, typed),
    tabPasses: tabPasses(result, typed)
  }
}

describe('right after the name of a table', () => {
  it.each([
    'select * from orders o|',
    'select * from orders w|',
    'select * from main.orders o|',
    'select * from orders\no|',
    'select * from (select 1) s|',
    "select * from 'orders.csv' o|",
    'select * from range(3) r|',
    'select * from range(3) with ordinality t|',
    'select * from orders o, customers c|',
    'select * from orders o join customers c|',
    'select * from orders o join customers c on o.jo = c.id, orders x|',
    'select * from orders o| where 1 = 1',
    'update orders o|',
    'merge into orders o|',
    'merge into orders o using customers c|',
    'delete from orders using customers c|'
  ])('one letter opens nothing, and can still be asked about: %s', (sql) => {
    const { unasked, asked } = at(sql)
    expect(unasked).toEqual([])
    expect(asked.length).toBeGreaterThan(0)
  })

  it.each([
    ['select * from orders wh|', ['where']],
    ['select * from orders jo|', ['join']],
    ['select * from orders OR|', ['ORDER']],
    ['select * from orders gr|', ['group']],
    ['select * from orders se|', ['select', 'semi']],
    ['select * from orders o join customers us|', ['using']],
    ['select * from orders o join customers on|', ['on']],
    ['update orders se|', ['set']],
    // An alias no keyword starts with, and one of a name in the catalog.
    ['select * from orders cu|', []],
    ['select * from orders ord|', ['order']]
  ])('two letters offer the words that can follow it and start so: %s', (sql, wanted) => {
    expect(at(sql).unasked).toEqual(expect.arrayContaining(wanted))
    if (wanted.length === 0) expect(at(sql).unasked).toEqual([])
    for (const label of at(sql).unasked) expect(label.toLowerCase().startsWith(sql.match(/(\w+)\|/)![1].toLowerCase())).toBe(true)
    expect(at(sql).unasked).not.toContain('orders')
  })

  it('nothing is offered after AS, asked for or not', () => {
    const { unasked, asked } = at('select * from orders as o|')
    expect({ unasked, asked }).toEqual({ unasked: [], asked: [] })
  })
})

describe('right after an expression in the SELECT list', () => {
  it.each([
    'select sum(total) t|',
    'select id i|',
    'select id, whole w|',
    'select 1 o|',
    "select 'a' x|",
    'select order_id::varchar x|',
    'select o.order_id x| from orders o',
    'select (select 1) x|',
    'select count(*) filter (where true) c|',
    'select case when true then 1 end c|',
    'select * from orders where order_id in (select order_id x|',
    'insert into orders select 1 a|',
    'create table t as select 1 x|',
    'delete from orders returning order_id x|',
    'pivot orders on jo using sum(whole) w|',
    // A star, and after words of the expression that are spelled as those that start a clause.
    'select * f|',
    'select * x|',
    'select orders.* t| from orders',
    'select distinct on (order_id) order_id i|',
    'select distinct on (order_id) order_id t|',
    'select order_id is distinct from 1 t|',
    'select order_id is not distinct from 1 t|',
    'select now()::timestamp with time zone t|',
    'select * from range(3) with ordinality r, (select 1 x|',
    'select now()::double precision p|',
    // An interval whose string holds its unit, and one whose unit is written after it.
    "select interval '1 day' t|",
    "select interval '1 day' d|",
    'select interval 1 day t|'
  ])('one letter opens nothing, and can still be asked about: %s', (sql) => {
    const { unasked, asked } = at(sql)
    expect(unasked).toEqual([])
    expect(asked.length).toBeGreaterThan(0)
  })

  it.each([
    ['select sum(total) fr|', ['from']],
    ['select id\nfr|', ['from']],
    ['select id in|', ['in']],
    ['select sum(total) to|', []],
    ['select sum(total) sp|', []],
    ['select * fr|', ['from']],
    ['select * ex|', ['exclude', 'except']],
    ['select * re|', ['replace', 'rename']],
    ['select distinct on (order_id) order_id fr|', ['from']],
    ['select order_id is distinct from 1 fr|', ['from']],
    ['select now()::timestamp with time zone fr|', ['from']]
  ])('two letters offer only the words that can follow it: %s', (sql, wanted) => {
    const { unasked } = at(sql)
    expect(unasked).toEqual(expect.arrayContaining(wanted))
    if (wanted.length === 0) expect(unasked).toEqual([])
    const typed = sql.match(/(\w+)\|/)![1]
    for (const label of unasked) expect(label.startsWith(typed)).toBe(true)
  })
})

describe('right after the bracket that ends a table', () => {
  it.each([
    'select * from orders pivot (sum(whole) for jo in (1)) t|',
    'select * from orders unpivot (v for k in (jo, whole)) u|',
    'select * from customers join orders pivot (sum(whole) for jo in (1)) p|'
  ])('one letter opens nothing, and can still be asked about: %s', (sql) => {
    const { unasked, asked } = at(sql)
    expect(unasked).toEqual([])
    expect(asked.length).toBeGreaterThan(0)
  })

  it('two letters offer the words that can follow a table', () => {
    expect(at('select * from orders pivot (sum(whole) for jo in (1)) wh|').unasked).toEqual(['where'])
  })
})

describe('at the name of something new', () => {
  const names = ['id', 'price', 'total', 'code', 'status', 'city', 'cust_id', 'year', 'age', 'name', 'type']

  it.each([
    ['create table t (', ''],
    ['create table t (id integer, ', ''],
    ['create table t (', ' integer, b integer)'],
    ['create or replace temp table t (', ''],
    ['create table ', ''],
    ['create table if not exists ', ''],
    ['create table main.', ''],
    ['create view ', ' as select 1'],
    ['create view v (', ') as select 1'],
    ['create macro m(', ''],
    ['with ', ''],
    ['with ', ' as (select 1) select 1'],
    ['with recursive ', ''],
    ['with q as (select 1), ', ''],
    ['with q(a, ', ''],
    ['alter table orders add column ', ''],
    ['alter table orders add ', ''],
    ['alter table orders rename to ', ''],
    ['alter table orders rename column jo to ', ''],
    ['select * from orders o(', ''],
    ['select * from orders window ', ''],
    ['create table t (s struct(', ''],
    ['select struct_pack(', ''],
    ['select list_transform([1], lambda ', '']
  ])('nothing opens by itself as it is typed, and Tab is for the script: %s|%s', (before, after) => {
    for (const name of [...names, 'or', 'i', 'co', 'pr', 'un']) {
      for (let k = 1; k <= name.length; k++) {
        const sql = `${before}${name.slice(0, k)}|${after}`
        const { unasked, tabPasses } = at(sql)
        // The start of PRIMARY and of UNIQUE, which one letter more tells from the name.
        if (k === 3 && unasked.length > 0) expect(['primary'], sql).toEqual(unasked)
        else expect({ sql, unasked, tabPasses }).toEqual({ sql, unasked: [], tabPasses: true })
      }
    }
    expect(at(`${before}c|${after}`).asked.length).toBeGreaterThan(0)
  })

  it.each([
    ['create table t (id integer, pri|', ['primary']],
    ['create table t (id integer, PRIM|', ['PRIMARY']],
    ['create table t (id integer, con|', ['constraint']],
    ['create table t (id integer, uni|', ['unique']],
    ['create table t (id integer, for|', ['foreign']],
    ['create table t (che|', ['check']],
    ['create table t (lik|', ['like']],
    ['alter table orders add col|', ['column']],
    ['alter table orders add con|', ['constraint']],
    ['with rec|', ['recursive']],
    ['create table if|', ['if']],
    ['alter table orders add column if|', ['if']]
  ])('the words that can stand there instead open by themselves once clearly begun: %s', (sql, wanted) => {
    expect(at(sql).unasked).toEqual(wanted)
  })

  it('a schema a dot comes after is there already', () => {
    expect(at('create table ma|.t (a integer)').unasked).toContain('main')
  })
})

describe('Tab, in a list that opened by itself', () => {
  it.each([
    'select 1 from|',
    'select * from orders where|',
    'select * from orders WHERE|',
    // A type wherever one can stand, and a word that a column starts with.
    'create table x (s struct(a int|',
    'create table x (s struct(a int, b bool|',
    'create table x (s struct(a date|, b',
    'create table x (u union(a int|',
    'create table x (s struct(a struct(b int|',
    'create type m as struct(a int|',
    'select null::struct(a int|',
    'create macro m(a int|',
    'create macro m(a varchar, b int|) as a',
    'alter table customers rename to|',
    'alter table totals rename to|',
    'select * from orders o where o.jo = 1 and|',
    'select * from orders o where o.jo = 1 or|',
    'select * from orders o where jo in|',
    'select * from orders order|',
    'select * from orders order by|',
    'select * from orders left|',
    'select * from orders o join|',
    'select * from orders o join customers c on|',
    'select|',
    'select distinct|',
    'select case|',
    'select id as|',
    'select * from orders limit|',
    'insert into|',
    'create table|',
    'create or replace|',
    // Names, also one written with its table in front.
    'select * from orders|',
    'select * from Orders|',
    'select * from orders o where o.whole|',
    'select * from orders o where whole|',
    'select * from orders o join orders p on o.jo = p.jo where jo|',
    // Types, and of BOOL the longer name comes first.
    'create table t (a int|',
    'create table t (a int| not null)',
    'create table t (a bool|',
    'create table t (a date|',
    'create table t (a varchar|',
    'select 1::int|',
    'alter table orders add column x int|',
    'create table t (a int not null|',
    // What is written with no brackets, or has them already.
    'select current_date|',
    'select sum|(whole) from orders'
  ])('is for the script after a word typed out whole: %s', (sql) => {
    const { unasked, tabPasses } = at(sql)
    expect(unasked.length).toBeGreaterThan(0)
    expect(tabPasses).toBe(true)
  })

  it.each([
    'sel|',
    'select 1 fro|',
    'select * from orders wh|',
    'select * from or|',
    'select * from orders o where who|',
    'create table t (a inte|',
    'create table t (id integer, prim|',
    // The start of INTO, and of ORDER where no name can stand.
    'insert in|',
    // A function gets its brackets.
    'select sum|',
    'select left|',
    // Past the second quote.
    'select * from "orders|"'
  ])('takes the suggestion for one that is not, for a function and in quotes: %s', (sql) => {
    expect(at(sql).tabPasses).toBe(false)
  })
})

describe('everywhere else', () => {
  it.each([
    's|',
    'select o| from orders',
    'select * from o|',
    'select * from orders o w|',
    'select * from orders o where o|',
    'select * from orders o where o.o|',
    'select * from orders o left j|',
    'insert into orders s|',
    'drop table orders c|',
    'alter table orders a|',
    'copy orders t|',
    'select *, w|',
    'select case when true then 1 e|',
    // A unit, a zone, and what follows an expression that is no alias.
    'select interval 3 d|',
    'select interval (2 + 1) d|',
    "select now() at time zone u|",
    "select interval '1' d|",
    // The first expression of the SELECT list, after the bracket of DISTINCT ON.
    'select distinct on (order_id) w|',
    'select distinct on (order_id) w| from orders',
    'select distinct on (jo, whole) j|',
    'select * from (select distinct on (jo) w| from orders)',
    // The rest of a type: TIMESTAMP WITH TIME ZONE.
    'select now()::timestamp with time z|',
    'select now()::timestamp with time zo|',
    'select now()::timestamp with time zon|',
    'select * from orders o where order_id is distinct from 1 a|',
    'select * from orders o where order_id in (1) a|',
    'select * from orders o join customers c on (o.jo = c.id) w|',
    'select * from orders o where order_id i|',
    'select * from orders o order by order_id d|',
    'update orders set jo = 1 w|'
  ])('the list opens with all there is: %s', (sql) => {
    const { unasked, asked } = at(sql)
    expect(unasked).toEqual(asked)
    expect(asked.length).toBeGreaterThan(0)
  })
})

describe('Enter, in a list that opened by itself', () => {
  it.each([
    'select * from or|',
    'select * from orders o join cu|',
    'select o| from orders',
    'select * from orders o where o.j|',
    'select * from orders o where wh|',
    'insert into orders (who|',
    'drop table or|',
    's|'
  ])('takes the suggestion gone to where the word names what is there: %s', (sql) => {
    expect(at(sql).enterTakes).toBe(true)
  })

  it.each([
    // An alias.
    'select * from orders wh|',
    'select * from orders o join customers us|',
    'select sum(total) fr|',
    'select id in|',
    'select * from orders o(a|',
    'select * from (values (1)) v(a, b|',
    // What a statement makes, and the names in it.
    'create table or|',
    'create or replace table if not exists or|',
    'create view main.or|',
    'create table t (id integer, na|',
    'create view v (a, or|',
    'create macro m|',
    'create macro m(a, or|) as a',
    'create index or| on orders(jo)',
    'with or| as (select 1) select 1',
    'with recursive or|',
    'with q as (select 1), or| as (select 2) select 1',
    'with q(a, or|',
    'select * from orders window w as (), or|',
    'alter table orders rename to or|',
    'alter table orders rename column jo to or|',
    'alter table orders add column or|',
    'alter table orders add or|',
    'prepare or| as select 1',
    'set variable or|',
    // An alias after words that also start clauses, after a star, and of a table after a bracket.
    'select distinct on (order_id) order_id ins|',
    'select distinct on (order_id) order_id tod|',
    'select order_id is distinct from 1 tri|',
    'select order_id is not distinct from 1 tod|',
    'select now()::timestamp with time zone tri|',
    'select * tod|',
    'select * from orders pivot (sum(whole) for jo in (1)) tod|',
    // The parameters of a lambda, a constraint, the fields of a struct, and the columns UNPIVOT makes.
    'select list_transform([1], lambda tod|',
    'select list_reduce([1], lambda a, tod|',
    'create table t (s struct(a int, tod|',
    'select null::struct(a int, tod|',
    'create table s2 (id integer, constraint tri|',
    'alter table orders add constraint tri|',
    'unpivot orders on whole into name nam|',
    'unpivot orders on whole into name n value tod|',
    'unpivot orders on (jo, whole) into name n value a, tod|',
    'select list_transform([1], lambda t|',
    'create table t (s struct(a int, t|',
    'create table s2 (id integer, constraint t|',
    'unpivot orders on whole into name n|',
    'unpivot orders on whole into name n value t|',
    // The columns a table function's numbered rows get.
    'select * from range(3) with ordinality as t(a|',
    'select * from range(3) with ordinality t(a, tod|'
  ])('does not take it where the word may be a name the user makes up: %s', (sql) => {
    expect(at(sql).enterTakes).toBe(false)
  })

  it.each(['select * from orders|', 'select * from orders o where o.whole|', 'select sum|(whole) from orders'])(
    'does not take it where the word is typed out whole already: %s',
    (sql) => {
      const { enterTakes, unasked } = at(sql)
      expect(unasked.length).toBeGreaterThan(0)
      expect(enterTakes).toBe(false)
    }
  )
})

describe('where the list opens by itself again', () => {
  it.each([
    ['select distinct on (order_id) wh| from orders', 'whole'],
    ['select distinct on (jo, whole) order_| from orders', 'order_id'],
    ['select * from (select distinct on (jo) wh| from orders)', 'whole'],
    ['select distinct on (order_id) su|', 'sum'],
    ['select now()::timestamp with time zo|', 'zone'],
    ['select now()::timestamp with time zon|', 'zone']
  ])('it has what the statement goes on with, which Enter takes once gone to: %s', (sql, wanted) => {
    const { unasked, enterTakes } = at(sql)
    expect(unasked.map((label) => label.toLowerCase())).toContain(wanted)
    expect(enterTakes).toBe(true)
  })
})
