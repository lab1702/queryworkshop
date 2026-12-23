/** Which of the columns of one name that several tables of a query have Tab writes, and when their tables' names bring them. */
import { describe, expect, it } from 'vitest'
import { completionOver } from './helpers/completionOver'
import { afterTab, shownItems } from './helpers/firstChoice'
import { end, runIn } from './helpers/runEvents'

const { opened } = completionOver(`
  create table customers(customer_id integer, name varchar, city varchar, status varchar);
  create table orders(order_id integer, customer_id integer, order_date date, total double, status varchar);
  create table products(product_id integer, name varchar, price double);
  create table order_items(order_id integer, product_id integer, price double);
`)

const tab = (sql: string): string | null => afterTab(sql, opened().context)
/** What the word at the end of the script, or at the `|` in it, becomes. */
const word = (sql: string): string | undefined => tab(sql)?.slice(sql.split('|')[0].search(/[\w"]*$/)).split(/[ ,)]/)[0]
const list = (sql: string): string[] => shownItems(sql, opened().context).map(({ label }) => label)

const JOIN = 'from orders o join customers c on o.customer_id = c.customer_id'
const UNALIASED = 'from orders join customers on orders.customer_id = customers.customer_id'

describe('a column that is written with its table', () => {
  it.each(['o', 'or', 'ord', 'orde', 'order', 'order_'])('comes after those that start with what is typed themselves: %s', (typed) => {
    for (const clause of ['where', 'where total > 1 and', 'order by']) {
      expect(word(`select * ${UNALIASED} ${clause} ${typed}`), clause).toBe('order_date')
    }
    expect(word(`select ${typed}| ${UNALIASED}`)).toBe('order_date')
  })

  it('comes after them for a table that is named later too', () => {
    const join = 'from customers join products on customers.name = products.name'
    expect(word(`select prod| ${join}`)).toBe('product_id')
    expect(word(`select * ${join} where prod`)).toBe('product_id')
  })

  it('comes after the table of that name, and is still in the list', () => {
    const items = list('select * from orders join order_items on orders.order_id = order_items.order_id where order_i')
    expect(items).toContain('order_items')
    // A column of its own name starts so too.
    expect(items.indexOf('order_items.order_id')).toBeLessThan(items.indexOf('order_items'))
    const products = list('select * from order_items join products on order_items.product_id = products.product_id where products')
    expect(products[0]).toBe('products')
    expect(products).toContain('products.price')
  })

  it('is what a join is made by', () => {
    expect(word('select * from orders join customers on ord')).toBe('orders.customer_id')
    expect(word('select * from orders join customers on orders.customer_id = c')).toBe('customers.customer_id')
    expect(word('select * from order_items join products on products.product_id = ord')).toBe('order_items.product_id')
    // Of the table that is not in front of the = yet.
    expect(word('select * from orders o join customers c on c.customer_id = cust')).toBe('o.customer_id')
    expect(word(`select * ${UNALIASED} and ord`)).toBe('order_date')
  })
})

describe('ORDER BY and the select list', () => {
  it.each([
    [`select o.status, count(*) ${JOIN} group by o.status order by sta`, 'status'],
    [`select o.customer_id, count(*) ${JOIN} group by o.customer_id order by cust`, 'customer_id'],
    [`select o.customer_id, count(*) ${JOIN} group by all order by count(*), cust`, 'customer_id'],
    [`select o.status as status, count(*) ${JOIN} group by o.status order by sta`, 'status'],
    [`select max(o.status) as status, o.customer_id ${JOIN} group by o.customer_id order by sta`, 'status'],
    [`select o.status as status, c.status ${JOIN} order by sta`, 'status'],
    [`select distinct o.status ${JOIN} order by sta`, 'status'],
    [`${JOIN} select o.status order by sta`, 'status'],
    // Inside an expression DuckDB does not take the name of the select list for it.
    [`select o.status, count(*) ${JOIN} group by o.status order by upper(sta|)`, 'o.status'],
    [`select o.status, count(*) ${JOIN} group by o.status order by 'open' = sta`, 'o.status'],
    // Nor where the select list has two of that name, or gives it another.
    [`select o.status, c.status ${JOIN} order by sta`, 'c.status'],
    [`select o.*, c.status ${JOIN} order by sta`, 'c.status'],
    [`select o.*, c.name ${JOIN} order by sta`, 'o.status'],
    [`select o.status as state ${JOIN} order by sta`, 'o.status'],
    [`select o.status::varchar ${JOIN} order by sta`, 'c.status']
  ])('gives the column the query has chosen: %s', async (sql, wanted) => {
    expect(word(sql)).toBe(wanted)
    expect(end(await runIn(opened().session, tab(sql)!)).status).toBe('ok')
  })

  it('keeps those of each table in the list', () => {
    expect(list(`select o.status, count(*) ${JOIN} group by o.status order by sta`).slice(0, 3)).toEqual(['status', 'o.status', 'c.status'])
  })
})

describe('a grouped query', () => {
  it.each([
    `select sta|, count(*) ${JOIN} group by o.status`,
    `select o.status, count(*) ${JOIN} group by sta`,
    `select o.status, count(*) ${JOIN} group by o.status having sta| = 'a'`,
    `select o.status, row_number() over (order by sta|) ${JOIN} group by o.status`
  ])('has the column it is grouped by before the others of that name: %s', async (sql) => {
    expect(word(sql)).toBe('o.status')
    expect(end(await runIn(opened().session, tab(sql)!)).status).toBe('ok')
  })
})

describe('ORDER BY after a UNION', () => {
  it.each([
    'select status from orders union all select status from customers order by sta',
    'select status from orders union all select status from customers order by upper(sta|)',
    'select status from orders except select status from customers order by upper(sta|)',
    `select o.status ${JOIN} union all select status from customers order by upper(sta|)`,
    'select * from (select status from orders intersect select status from customers order by upper(sta|)) x'
  ])('has the plain names, as it sorts what all of the queries give: %s', async (sql) => {
    expect(word(sql)).toBe('status')
    expect(list(sql).filter((label) => label.endsWith('.status'))).toEqual([])
    expect(end(await runIn(opened().session, tab(sql)!)).status).toBe('ok')
  })

  it('leaves the queries themselves as they are', () => {
    expect(word(`select status from orders union all select sta| ${JOIN} order by 1`)).toBe('c.status')
    expect(word(`select status from orders union all select status from customers order by (select max(sta|) ${JOIN})`)).toBe('c.status')
  })
})
