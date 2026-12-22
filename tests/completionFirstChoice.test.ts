/**
 * What Tab writes, which is the first of the list as Monaco sorts it: by how well what is typed matches, for which its
 * own scorer is asked here, and then by the order completion gives.
 */
import { describe, expect, it } from 'vitest'
import { filterText, complete, describeItem, givingWay, offeredUnasked } from '../src/shared/completion'
import type { CompletionItem } from '../src/shared/completion'
import { completionOver } from './helpers/completionOver'

type Scorer = (word: string, low: string, at: number, text: string, textLow: string, from: number, options: object) => [number] | undefined
const { fuzzyScoreGracefulAggressive: score, FuzzyScoreOptions } = (await import('monaco-editor/base/common/filters.js' as string)) as {
  fuzzyScoreGracefulAggressive: Scorer
  FuzzyScoreOptions: { default: object }
}

const { at, labels, opened } = completionOver(`
  create table customers(customer_id integer, first_name varchar, city varchar);
  create table orders(order_id integer, customer_id integer, order_date date);
  create table payments(order_id integer, amount decimal(9,2), "count" integer);
  create schema sales;
  create table sales.regions(id integer);
  create table sales.pills(id integer);
  create table summary(id integer);
  create table maxima(id integer);
  create macro margin(x) as x;
  create table margins(id integer);
  create table sales.stores(id integer);
  create schema hr;
  create table hr.employees(id integer);
  create macro hr.enrol(x) as x;
`)

/** The labels of the list that opens by itself at the end of what is typed, top first. */
function shown(sql: string, asked = false): string[] {
  const text = sql.replace('|', '')
  const offset = sql.includes('|') ? sql.indexOf('|') : text.length
  const result = complete(text, offset, opened().context)
  const typed = text.slice(result.from, offset)
  const items = asked ? result.items : offeredUnasked(result, typed)
  const giving = givingWay(items)
  const matched = (item: CompletionItem): number => {
    if (typed === '') return 0
    const text = filterText(item, typed, giving).toLowerCase()
    return score(typed, typed.toLowerCase(), 0, text, text, 0, FuzzyScoreOptions.default)?.[0] ?? -Infinity
  }
  return items
    .map((item) => ({ label: item.label, matched: matched(item), order: `${item.rank}${item.label.toLowerCase()}` }))
    .filter((each) => each.matched !== -Infinity)
    .sort((a, b) => b.matched - a.matched || (a.order < b.order ? -1 : 1))
    .map(({ label }) => label.toLowerCase())
}
const first = (sql: string): string | undefined => shown(sql)[0]

describe('a type', () => {
  it.each([
    ['v', 'varchar'],
    ['da', 'date'],
    ['i', 'int'],
    ['de', 'dec'],
    ['ti', 'time']
  ])('comes before the other keywords in CAST(x AS %s', (typed, type) => {
    for (const sql of [`select cast(order_date as ${typed}|) from orders`, `select try_cast(order_date as ${typed}`, `select order_date::${typed}`]) {
      expect(first(sql), sql).toBe(type)
    }
  })

  it('is what there is to choose from right after AS', () => {
    const list = shown('select cast(order_date as |) from orders', true)
    const types = ['bigint', 'date', 'integer', 'varchar', 'uuid']
    for (const type of types) expect(list.indexOf(type), type).toBeLessThan(list.indexOf('abort'))
  })
})

describe('a table outside the main schema', () => {
  it.each([
    ['select * from customers c join reg', 'sales.regions'],
    ['select * from customers c join r', 'sales.regions'],
    ['select * from customers c join e', 'hr.employees'],
    ['select * from st', 'sales.stores'],
    ['SELECT * FROM REG', 'sales.regions']
  ])('comes first by its own name: %s', (sql, table) => {
    expect(first(sql)).toBe(table)
  })

  it('is still found by its schema, and by both', () => {
    expect(shown('select * from sal')).toEqual(expect.arrayContaining(['sales', 'sales.regions', 'sales.stores']))
    expect(first('select * from hr')).toBe('hr')
    expect(shown('select * from hr')).toContain('hr.employees')
    expect(first('select * from sales.reg')).toBe('regions')
  })

  it('stays in the list as the schema is typed on, though its own name starts with the same letter', () => {
    const stores = at('select * from s|').find(({ label }) => label === 'sales.stores')!
    const text = filterText(stores, 's')
    expect(score('sales', 'sales', 0, text, text, 0, FuzzyScoreOptions.default)).toBeDefined()
    expect(score('store', 'store', 0, text, text, 0, FuzzyScoreOptions.default)).toBeDefined()
  })

  it('has macros beside it that are found by their own names too', () => {
    expect(shown('select enr| from orders')[0]).toBe('hr.enrol')
  })

  it('comes before the functions that tell of DuckDB or change it, and these after those that read', () => {
    const list = shown('select * from r', true)
    expect(list.indexOf('read_csv')).toBeLessThan(list.indexOf('register_external_resource'))
    expect(shown('select * from duckdb_se')).toContain('duckdb_settings')
  })
})

describe('the word that goes there', () => {
  it.each([
    ['begin tr', 'transaction'],
    ['commit tr', 'transaction'],
    ['rollback tr', 'transaction'],
    ['with x a', 'as'],
    ['with x(b, c) a', 'as'],
    ['with x as (select 1), y a', 'as'],
    ['set thr', 'threads'],
    ['set global memory_l', 'memory_limit'],
    ['reset thr', 'threads'],
    ['pragma thr', 'threads'],
    ['pragma table_i', 'table_info'],
    ['set v', 'variable'],
    ['select * from orders where order_date > current_d', 'current_date'],
    ['select * from orders where order_date > current_t', 'current_time'],
    ['select * from orders where order_date > current_times', 'current_timestamp']
  ])('is first: %s', (sql, word) => {
    expect(first(sql)).toBe(word)
  })

  it.each([
    ['show ta', 'tables'],
    ['show da', 'databases'],
    ['show all ta', 'tables'],
    ['truncate ta', 'table'],
    ['copy orders t', 'to'],
    ['copy orders (order_id) t', 'to'],
    ['copy (select 1) t', 'to'],
    ['export da', 'database'],
    ['import da', 'database'],
    ['force ch', 'checkpoint'],
    ['comment o', 'on'],
    ['comment on co', 'column'],
    // Where the word is something else, it is not looked for: TO inside the brackets of COPY.
    ['copy (select o.order_id from orders o where t', 'today']
  ])('is first, and no function: %s', (sql, word) => {
    expect(shown(sql, true)[0]).toBe(word)
  })

  it('is no call of a table function where a table is changed, made or dropped', () => {
    const calls = (sql: string): string[] => labels(sql, 'function')
    for (const sql of ['truncate |', 'truncate table |', 'insert into |', 'update |', 'delete from |', 'drop table |', 'alter table |', 'create view |']) {
      expect(calls(sql), sql).toEqual([])
    }
    for (const sql of ['select * from |', 'select * from orders join |', 'delete from orders using |']) expect(calls(sql), sql).toContain('range')
    // The table to empty comes first once it is TABLE's turn, and right after TRUNCATE by its own letters.
    expect([first('truncate table o'), first('truncate o')]).toEqual(['orders', 'orders'])
  })

  it('is no setting after the SET of UPDATE, nor after the = of SET', () => {
    expect(labels('update orders set |', 'setting')).toEqual([])
    expect(labels('set threads = |', 'setting')).toEqual([])
    expect(labels('set variable |', 'setting')).toEqual([])
    expect(first('update orders set order_d')).toBe('order_date')
  })

  it('says of a setting what it is, and never what it is set to', () => {
    const threads = at('set thr|').find(({ label }) => label === 'threads')!
    expect(threads.detail).toBe('BIGINT · setting')
    expect(describeItem(threads)).toMatch(/threads/)
    for (const setting of opened().context.vocabulary.settings) expect(Object.keys(setting)).toEqual(['name', 'type', 'description'])
  })

  it('writes the time now without brackets, as DuckDB takes it', async () => {
    const now = at('select | from orders').filter(({ label }) => /^(current_(date|time|timestamp)|localtime(stamp)?)$/.test(label))
    expect(now).toHaveLength(5)
    for (const { insertText, snippet } of now) {
      expect(snippet).toBeUndefined()
      expect(insertText).not.toContain('(')
    }
  })
})

describe('the columns of USING (', () => {
  const join = 'select * from customers c join orders o using ('

  it('are those of both tables first, then those of one, and nothing else', () => {
    expect(shown(`${join}|)`, true)).toEqual(['customer_id', 'city', 'first_name', 'order_date', 'order_id'])
    expect(first(`${join}c`)).toBe('customer_id')
    expect(at(`${join}|)`).every(({ kind }) => kind === 'column')).toBe(true)
  })

  it('are those the table joined last shares with any before it', () => {
    expect(first(`${join}customer_id) join payments p using (|`)).toBe('order_id')
    expect(first('select * from sales.regions, orders join payments using (|')).toBe('order_id')
    expect(first('select * from orders join (select order_id, 1 as z from payments) p using (|')).toBe('order_id')
  })

  it('are the same in a join that is itself in brackets', () => {
    const both = ['customer_id', 'city', 'first_name', 'order_date', 'order_id']
    expect(shown('select * from (customers c join orders o using (|', true)).toEqual(both)
    expect(shown('select * from (customers c join orders o using (|))', true)).toEqual(both)
    expect(shown('select * from (customers c join orders o using (|)) j', true)).toEqual(both)
    expect(shown('select * from payments join (customers c join orders o using (|', true)).toEqual(both)
    expect(first('select * from ((customers c join orders o using (customer_id)) join payments p using (|')).toBe('order_id')
    expect(first('select * from payments p join (customers c join orders o using (customer_id)) using (|')).toBe('order_id')
    // The table of a subquery is none of the join's.
    const sub = shown('select * from (customers c join (select customer_id from orders) o using (|', true)
    expect(sub).toEqual(['customer_id', 'city', 'first_name'])
  })

  it('are not offered in a USING that names a table or a query', () => {
    expect(labels('delete from orders using (|', 'keyword').length).toBeGreaterThan(0)
    expect(labels('merge into orders using (|', 'keyword').length).toBeGreaterThan(0)
    expect(first('merge into orders o using payments p using (|')).toBe('order_id')
  })
})

describe('a select list whose FROM is not written yet', () => {
  it('puts nothing in place of the name of a column', () => {
    for (const sql of ['select city', 'select first_name', 'select customer_id, order_date', 'select count']) {
      expect(shown(sql), sql).toEqual([])
    }
    // Asked for, the functions of that name are there.
    expect(shown('select count|', true)[0]).toBe('count')
  })

  it('is no longer that once a file is read, whose columns are not known either', () => {
    expect(shown("select customer_id from 'x.csv' group by all having count|")[0]).toBe('count')
    expect(shown("select count| from 'x.csv'")[0]).toBe('count')
  })

  it('offers only what starts with what is typed', () => {
    for (const typed of ['em', 'ci', 'citi', 'cou', 'e']) {
      for (const label of shown(`select ${typed}`)) expect(label.split('.').some((part) => part.startsWith(typed)), `${typed}: ${label}`).toBe(true)
    }
    expect(shown('select cou')[0]).toBe('count')
    expect(shown('select 1 fr')[0]).toBe('from')
  })

  it('has the list made again with each letter, as narrowing it would bring the others back', () => {
    const { context } = opened()
    expect(complete('select e', 8, context).startsOnly).toBe(true)
    expect(complete('select e from orders', 8, context).startsOnly).toBeUndefined()
    expect(complete("select e from 'orders.csv'", 8, context).startsOnly).toBe(true)
    expect(complete('select * from e', 15, context).startsOnly).toBeUndefined()
  })

  it('is as before once the columns are known', () => {
    expect(first('select ci| from customers')).toBe('city')
    expect(shown('select trunc| from orders')).toContain('date_trunc')
    expect(first('with x as (select 1 as total) select tot')).toBe('total')
  })
})

// Monaco puts a suggestion spelled exactly as what is typed above every other, whatever the order it is given.
describe('a word typed that is the whole name of something else', () => {
  it.each([
    ['select * from orders where order_id = 1 ord', 'order'],
    ['select * from customers c join orders o on c.customer_id = o.customer_id ord', 'order'],
    ['select city, count(*) from customers group by city ord', 'order'],
    ['select * from orders ord where ord.order_id = 1 ord', 'order'],
    ['select * from orders where ord', 'order_date'],
    ['select * from orders group by ord', 'order_date'],
    ['select * from customers where first', 'first_name'],
    ['select * from customers order by first', 'first_name'],
    ['SELECT * FROM customers WHERE FIRST', 'first_name'],
    // By its own name, as it is found: sales.pills.
    ['select * from orders where pi', 'sales.pills'],
    ['create table x (id in', 'int'],
    ['select order_id::in', 'int'],
    ['insert in', 'into'],
    ['select * from orders limit 5 of', 'offset'],
    ['select * from orders where order_id no', 'not']
  ])('does not come before what fits there: %s', (sql, word) => {
    expect(first(sql)).toBe(word)
  })

  it.each([
    ['select sum', 'sum'],
    ['select first', 'first'],
    ['select max', 'max'],
    // A table the query does not read is not what is meant, though its name starts so.
    ['select sum(1), max| from orders', 'max'],
    ['select * from orders order by sum', 'sum'],
    ['select margin| from orders', 'margin'],
    ['select sum| from orders', 'sum'],
    ['select first| from orders', 'first'],
    ['select * from customers where city', 'city'],
    ['select * from customers where city in', 'in'],
    ['select * from orders', 'orders']
  ])('is first where nothing that fits better starts with it: %s', (sql, word) => {
    expect(first(sql)).toBe(word)
  })

  it('is still offered', () => {
    expect(shown('select * from orders where ord')).toContain('ord')
  })
})
