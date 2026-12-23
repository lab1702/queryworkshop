/** Columns that need more than their name: those several tables have, those in quotes, and the fields of a struct. */
import { describe, expect, it } from 'vitest'
import { complete, enterTakes, offeredUnasked } from '../src/shared/completion'
import { nameHelp } from '../src/shared/sqlHelp'
import { completionOver } from './helpers/completionOver'
import { afterTab, shownItems } from './helpers/firstChoice'

const { labels, opened } = completionOver(`
  create table customers(customer_id integer, first_name varchar, city varchar);
  create table orders(order_id integer, customer_id integer, total double, "Ship Date" date);
  create table events(
    ts timestamp,
    info struct(a integer, b varchar, place struct(town varchar, "zip ""code""" varchar), kind enum('x, y', ')')),
    either union(num integer, str varchar),
    list struct(x integer)[]
  );
  create schema sales;
  create table sales.orders(customer_id integer, region varchar);
  create schema info;
  create table info.notes(id integer);
`)
const columns = (sql: string): string[] => labels(sql, 'column')
const tab = (sql: string): string | null => afterTab(sql, opened().context)
const both = (sql: string): string[] => columns(sql).filter((name) => /(^|\.)customer_id$/.test(name))

describe('a column that several tables of the query have', () => {
  it('is offered once for each of them, written with its table', () => {
    const join = 'from orders o join customers c on o.customer_id = c.customer_id'
    expect(both(`select o.total, cust| ${join}`)).toEqual(['o.customer_id', 'c.customer_id'])
    expect(tab(`select o.total, cust| ${join}`)).toBe(`select o.total, c.customer_id ${join}`)
    // One that only one table has is written as before.
    expect(tab(`select ci| ${join}`)).toBe(`select city ${join}`)
  })

  it('has the name of a table without an alias, and its schema where two have that name', () => {
    expect(both('select | from orders, customers')).toEqual(['orders.customer_id', 'customers.customer_id'])
    expect(both('select | from main.orders, sales.orders')).toEqual(['main.orders.customer_id', 'sales.orders.customer_id'])
    expect(both('select | from orders o, (select customer_id from customers) s')).toEqual(['o.customer_id', 's.customer_id'])
    expect(both('with x as (select 1 as customer_id) select | from x, orders')).toEqual(['x.customer_id', 'orders.customer_id'])
  })

  it('stands alone where DuckDB knows which is meant', () => {
    for (const sql of [
      'select | from orders o join customers c using (customer_id)',
      'select | from orders o natural join customers c',
      'select | from orders o semi join customers c on o.customer_id = c.customer_id',
      'select | from orders o where exists (select 1 from customers c)',
      'select 1 from orders o where exists (select 1 from customers c where |)',
      'select * exclude (|) from orders o join customers c on true',
      'insert into orders select | from customers c',
      'insert into orders values (1) on conflict (order_id) do update set total = |',
      'insert into orders select * from orders o join customers c on true returning |'
    ]) {
      expect(both(sql), sql).toEqual(['customer_id'])
    }
  })

  it('is written with its table in the condition of a join and in what changes a table', () => {
    for (const sql of [
      'select * from orders o semi join customers c on |',
      'update orders o set total = 1 from customers c where |',
      'delete from orders o using customers c where |',
      'merge into orders o using customers c on |',
      'insert into sales.orders select | from orders o join customers c on true'
    ]) {
      expect(both(sql), sql).toEqual(['o.customer_id', 'c.customer_id'])
    }
  })

  it('is whole once its own name is typed, so Enter starts a new line', () => {
    const sql = 'select * from orders o join customers c on true order by customer_id'
    const result = complete(sql, sql.length, opened().context)
    expect(enterTakes(result, 'customer_i')).toBe(true)
    expect(enterTakes(result, 'customer_id')).toBe(false)
  })
})

describe('a name in double quotes', () => {
  it.each([
    ['select "Sh| from orders', 'select "Ship Date" from orders'],
    ['select "Sh|" from orders', 'select "Ship Date" from orders'],
    ['select "|" from orders where "total" > 1', 'select "customer_id" from orders where "total" > 1'],
    ['select * from orders o where o."sh', 'select * from orders o where o."Ship Date"'],
    ['select * from "ord', 'select * from "orders"'],
    ['select * from "sales"."or|"', 'select * from "sales"."orders"'],
    ['select "o|".total from orders o', 'select "o".total from orders o'],
    // The next quote on the line is that of another name.
    ['select 1 from orders where "Sh| = 1 and "total" = 2', 'select 1 from orders where "Ship Date" = 1 and "total" = 2'],
    ['select "Sh|\nfrom orders where "total" = 2', 'select "Ship Date"\nfrom orders where "total" = 2']
  ])('is completed, and keeps its quotes: %s', (sql, wanted) => expect(tab(sql)).toBe(wanted))

  it('is one of a column, a table, a schema or a database, and no word of SQL', () => {
    const kinds = new Set(shownItems('select "| from orders', opened().context, true).map(({ kind }) => kind))
    expect([...kinds].sort()).toEqual(['column', 'database', 'table'])
  })

  it('brings no list by itself where it is that of something new', () => {
    for (const sql of ['select total as "', 'create table "', 'create table t ("', 'with "']) {
      expect(offeredUnasked(complete(sql, sql.length, opened().context), '"'), sql).toEqual([])
    }
  })

  it('is over at its second quote', () => {
    const sql = 'select "Ship Date" from orders'
    expect(complete(sql, 'select "Ship Date"'.length, opened().context).quoted).toBeUndefined()
    expect(complete(sql, 'select '.length, opened().context).quoted).toBeUndefined()
    expect(complete(sql, 'select "'.length, opened().context)).toMatchObject({ quoted: true, from: 7, to: 18 })
  })
})

describe('the fields of a struct', () => {
  it.each([
    ['select info.| from events', ['a', 'b', 'place', 'kind']],
    ['select e.info.| from events e', ['a', 'b', 'place', 'kind']],
    ['select events.info.| from events', ['a', 'b', 'place', 'kind']],
    ['select INFO.place.| from events', ['town', 'zip "code"']],
    ['select info.a.| from events', []],
    ['select either.| from events', ['num', 'str']],
    // Of a list it is the elements that have them.
    ['select list.| from events', []],
    ['select s.info.| from (select info from events) s', ['a', 'b', 'place', 'kind']]
  ])('are offered after a dot: %s', (sql, wanted) => expect(columns(sql)).toEqual(wanted))

  it('are quoted where they need it, and what they are is said', () => {
    expect(tab('select info.place.z| from events')).toBe('select info.place."zip ""code""" from events')
    const [first] = shownItems('select info.| from events', opened().context)
    expect(first.detail).toContain('INTEGER')
    const sql = 'select info.place.town from events'
    expect(nameHelp(sql, sql.indexOf('town'), opened().context)?.text).toContain('town VARCHAR')
  })

  it('give way to a table or an alias of that name, as in DuckDB', () => {
    expect(columns('select info.| from events info')).toEqual(['ts', 'info', 'either', 'list'])
  })
})
