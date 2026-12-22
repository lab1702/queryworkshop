/** What Tab writes at the places of a statement where the grammar has a few words of its own, and where only columns can stand. */
import { describe, expect, it } from 'vitest'
import { RANK, functionRank } from '../src/shared/completionRanks'
import { completionOver } from './helpers/completionOver'
import { afterTab, shownItems } from './helpers/firstChoice'

const { at, labels, opened } = completionOver(`
  create table customers(customer_id integer, first_name varchar, city varchar);
  create table orders(order_id integer, customer_id integer, order_date date, total double);
  create table products(product_id integer, name varchar);
  create schema sales;
  create table sales.regions(id integer, region varchar);
  create schema bare;
  create schema memory;
`)

/** What Tab adds to what is typed: the end of the script from the word the cursor is in. */
const word = (sql: string): string | undefined => afterTab(sql, opened().context)?.slice(sql.split('|')[0].lastIndexOf(' ') + 1)
const shown = (sql: string, asked = false): string[] => shownItems(sql, opened().context, asked).map(({ label }) => label.toLowerCase())

const INSERT = 'insert into orders(order_id) values (1)'
const MERGE = 'merge into orders using customers on true'
const WINDOW = 'select sum(total) over (order by order_date'

describe('the word that belongs in a fixed place', () => {
  it.each([
    [`${INSERT} o`, 'on'],
    [`${INSERT} on co`, 'conflict'],
    [`${INSERT} on conflict d`, 'do'],
    [`${INSERT} on conflict (order_id) d`, 'do'],
    [`${INSERT} on conflict do up`, 'update'],
    [`${INSERT} on conflict do no`, 'nothing'],
    [`${INSERT} on conflict do update s`, 'set'],
    ['insert or re', 'replace'],
    ['insert into orders b', 'by'],
    ['insert into sales.regions by na', 'name']
  ])('is first in INSERT: %s', (sql, wanted) => expect(word(sql)).toBe(wanted))

  it.each([
    [`${WINDOW} ro`, 'rows'],
    [`${WINDOW} rows be`, 'between'],
    [`${WINDOW} rows between un`, 'unbounded'],
    [`${WINDOW} rows between unbounded pr`, 'preceding'],
    [`${WINDOW} rows between unbounded preceding a`, 'and'],
    [`${WINDOW} rows between unbounded preceding and cu`, 'current'],
    [`${WINDOW} rows between unbounded preceding and current r`, 'row'],
    [`${WINDOW} rows between 3 preceding and 1 fo`, 'following'],
    [`${WINDOW} range current row ex`, 'exclude'],
    [`${WINDOW} range current row exclude t`, 'ties'],
    ['select sum(total) over w from orders window v as (order by city), w as (order by order_date ro', 'rows']
  ])('is first in the frame of a window: %s', (sql, wanted) => expect(word(sql)).toBe(wanted))

  it.each([
    ['create index ix o', 'on'],
    ['create unique index if not exists ix o', 'on'],
    ['create view v a', 'as'],
    ['create or replace temp view v a', 'as'],
    ['create view sales.v a', 'as'],
    ['create macro f(a, b) a', 'as'],
    ['create table t a', 'as'],
    ['create sequence s st', 'start'],
    ["attach 'x.db' a", 'as'],
    ['comment on table orders i', 'is']
  ])('is first after the name of what is made: %s', (sql, wanted) => expect(word(sql)).toBe(wanted))

  it.each([
    ['select interval 1 da', 'day'],
    ['select interval 3 mo', 'month'],
    ["select interval '2' h", 'hour'],
    ["select date '2024-01-01' - interval 2 ye", 'year']
  ])('is the unit of an interval: %s', (sql, wanted) => expect(word(sql)).toBe(wanted))

  it.each([
    [`${MERGE} when ma`, 'matched'],
    [`${MERGE} when n`, 'not'],
    [`${MERGE} when not m`, 'matched'],
    [`${MERGE} when matched t`, 'then'],
    [`${MERGE} when matched then u`, 'update'],
    [`${MERGE} when matched then update s`, 'set'],
    [`${MERGE} when not matched then ins`, 'insert'],
    [`${MERGE} when not matched by s`, 'source'],
    [`${MERGE} w`, 'when']
  ])('is first in MERGE: %s', (sql, wanted) => expect(word(sql)).toBe(wanted))

  it('leaves the same words of other places alone', () => {
    expect(word('select case when ma| from orders')).toBe('max() from orders')
    expect(word(`${MERGE} when matched and case when ma`)).toBe('max()')
    expect(word('select * from orders o join customers c o')).toBe('on')
    expect(word('insert into orders select o.* from orders o join customers c on co')).not.toBe('conflict')
    // A column named as a word of the frame, and one before there is any.
    expect(shown('select sum(total) over (order by |) from orders', true)[0]).toBe('customer_id')
  })

  it('leaves every other word in the list', () => {
    const count = (sql: string): number => labels(sql, 'keyword').length
    expect(count(`${INSERT} on conflict do |`)).toBe(count('select |'))
  })
})

describe('the options of COPY', () => {
  it.each([
    ["copy orders to 'x.csv' (fo", '(format'],
    ["copy orders to 'x.csv' (format pa", 'parquet'],
    ["copy orders to 'x.csv' (format csv, he", 'header'],
    ["copy orders to 'x.csv' (format csv, header tr", 'true'],
    ["copy orders to 'x.parquet' (format parquet, compression zs", 'zstd'],
    ["copy orders to 'x' (format parquet, partition_by (or", '(order_date'],
    ["copy orders from 'x.csv' (de", '(delim']
  ])('come first in its brackets: %s', (sql, wanted) => expect(word(sql)).toBe(wanted))

  it('are all there is, but for those already given', () => {
    const options = shown("copy orders to 'x.csv' (format csv, |)", true)
    expect(options).toEqual(expect.arrayContaining(['header', 'delimiter', 'partition_by']))
    expect(options).not.toContain('format')
    expect(options).not.toContain('order_id')
  })
})

describe('the columns of the table that is filled or changed', () => {
  it.each([
    'insert into orders (|',
    'insert into orders as o (|',
    'insert into memory.main.orders (|',
    'with x as (select 1 as a) insert into orders (|',
    'copy orders (|',
    'update orders set |',
    'update orders set |total = 1',
    `${INSERT} on conflict (|`,
    `${INSERT} on conflict do update set |`,
    `${MERGE} when matched then update set |`,
    `${MERGE} when not matched then insert (|`
  ])('are the only ones offered: %s', (sql) => {
    expect(labels(sql, 'column')).toEqual(['order_id', 'customer_id', 'order_date', 'total'])
    expect(labels(sql, 'function')).toEqual([])
    expect(labels(sql, 'alias')).toEqual([])
  })

  it('are no longer offered once named', () => {
    expect(labels('insert into orders (order_id, total, |', 'column')).toEqual(['customer_id', 'order_date'])
    expect(labels('update orders set total = round(total, 2), |', 'column')).toEqual(['order_id', 'customer_id', 'order_date'])
    // The one being typed is.
    expect(labels('insert into orders (order_id, total|', 'column')).toContain('total')
  })

  it('leave room for a query in the brackets', () => {
    expect(word('insert into orders (se')).toBe('(select')
    expect(shown('insert into orders (order_id, se')).toEqual([])
  })

  it('do not hide what can stand after the =, or in a table that is not known', () => {
    expect(shown('update orders set total = to')[0]).toBe('total')
    expect(shown('update orders set total = 1, order_date = cu')).toContain('current_date')
    expect(labels('update missing set |', 'function').length).toBeGreaterThan(0)
    expect(labels('set |', 'column')).toEqual([])
  })
})

describe('the aggregates written most', () => {
  it.each([
    ['select su', 'sum()'],
    ['select co', 'count()'],
    ['select su| from orders', 'sum() from orders'],
    ['select mi', 'min()']
  ])('come before the other common functions: %s', (sql, wanted) => expect(word(sql)).toBe(wanted))
})

describe('USE', () => {
  it('offers the schemas of the database the window is in after the databases', () => {
    expect(word('use sal')).toBe('sales')
    // One that has nothing in it yet is there to go into as well.
    expect(word('use bar')).toBe('bare')
    expect(shown('use |', true)[0]).toBe('memory')
  })

  it('writes a schema that has the name of a database with that database, as USE would go into the other', () => {
    expect(at('use |').map(({ insertText }) => insertText)).toEqual(['memory', 'bare', 'memory.memory', 'sales'])
  })

  it('offers main in a window that is in another schema', () => {
    const { context } = opened()
    expect(shownItems('use ma', { ...context, schema: 'sales' })[0]?.insertText).toBe('main')
    expect(shown('use ma')).not.toContain('main')
  })
})

describe('the options of a function that reads a file', () => {
  it.each([
    ["select * from read_csv('x.csv', he", 'header = '],
    ["select * from read_csv('x.csv', de", 'delim = '],
    ["select * from read_csv('x.csv', all_v", 'all_varchar = '],
    ["select * from read_csv('x.csv', header = tr", 'true'],
    ["select * from read_csv('x.csv', header = true, all_v", 'all_varchar = '],
    ["select * from read_parquet('x', un", 'union_by_name = '],
    // One that has its value already.
    ["select * from read_csv('x.csv', he| = true)", 'header = true)']
  ])('are what comes after the file: %s', (sql, wanted) => {
    const end = afterTab(sql, opened().context)!
    expect(end.endsWith(` ${wanted}`), end).toBe(true)
  })

  it('are offered once each, with what they take', () => {
    const options = at("select * from read_csv('x.csv', header = true, |)")
    expect(options.every(({ kind }) => kind === 'setting')).toBe(true)
    expect(options.map(({ label }) => label)).not.toContain('header')
    expect(options.find(({ label }) => label === 'skip')?.detail).toBe('BIGINT · option of read_csv')
  })

  it('are not in the way of the arguments of other functions', () => {
    expect(labels('select * from range(1, |)', 'setting')).toEqual([])
    expect(labels('select round(total, | from orders', 'column')).toContain('total')
    expect(labels("select * from read_csv('x.csv', header = tr|)", 'function')).toEqual([])
  })
})

describe('what is called as a function is, though DuckDB does not list it', () => {
  it.each([
    ['select coalesc', 'coalesce()'],
    ['select try_c', 'try_cast()'],
    ['select extr', 'extract()'],
    ['select ifn', 'ifnull()']
  ])('is written with its brackets: %s', (sql, wanted) => expect(word(sql)).toBe(wanted))

  it('is offered once, not as a keyword as well', () => {
    for (const name of ['nullif', 'coalesce', 'try_cast', 'extract', 'trim', 'row', 'grouping']) {
      const found = at('select |').filter(({ label }) => label.toLowerCase() === name)
      expect(found.map(({ kind }) => kind), name).toEqual(['function'])
    }
    // Where the keyword is what belongs there, it is there.
    expect(word(`${WINDOW} rows current r`)).toBe('row')
    expect(word('select order_id from orders order by order_id nulls fi')).toBe('first')
  })

  it('goes on inside its brackets', () => {
    expect(word('select cast(total a| from orders')).toBe('as from orders')
    expect(word('select extract(ye')).toBe('extract(year')
    expect(word('select extract(year fr')).toBe('from')
    expect(functionRank('coalesce')).toBe(RANK.common)
    expect(word('select total from orders group by groupin')).toBe('grouping')
    expect(word('select total from orders group by grouping se')).toBe('sets')
  })
})
