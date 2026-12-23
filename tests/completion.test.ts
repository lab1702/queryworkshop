import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { complete, sortText } from '../src/shared/completion'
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
        create table orders(id integer, customer_id integer, total decimal(10,2), "order date" date);
        create table customers(id integer, name varchar, "select" varchar);
        create view big_orders as select * from orders where total > 100;
        create schema staging;
        create table staging.raw_orders(line varchar, loaded_at timestamp);
        attach ':memory:' as archive;
        create table archive.main.old_orders(id integer, closed boolean);
        create schema archive.y2020;
        create table archive.y2020.totals(month integer, amount double);
        attach ':memory:' as "my db";
        create table "my db".main."odd table"(x integer);
      `
    },
    () => undefined
  )
  context = { catalog: await session.catalog(), database: 'memory', vocabulary: await session.vocabulary() }
})

afterAll(() => session.close())

/** Completes at the `|` in `sql`. */
function at(sql: string, overrides: Partial<CompletionContext> = {}): { items: CompletionItem[]; replaced: string } {
  const offset = sql.indexOf('|')
  const text = sql.replace('|', '')
  const result = complete(text, offset, { ...context, ...overrides })
  return { items: result.items, replaced: text.slice(result.from, result.to) }
}

const labels = (sql: string, kind?: CompletionItem['kind'], overrides?: Partial<CompletionContext>): string[] =>
  at(sql, overrides)
    .items.filter((item) => kind === undefined || item.kind === kind)
    .map((item) => item.label)

/** Labels in the order the editor would show them. */
const ranked = (sql: string): string[] =>
  [...at(sql).items].sort((a, b) => (sortText(a, '') < sortText(b, '') ? -1 : 1)).map((item) => item.label)

describe('the engine vocabulary', () => {
  it('lists keywords and functions by kind', () => {
    const { keywords, functions } = context.vocabulary
    expect(keywords).toContainEqual({ name: 'select', reserved: true })
    expect(keywords).toContainEqual({ name: 'first', reserved: false })
    expect(functions).toContainEqual({ name: 'read_csv', kind: 'table', table: true, value: false })
    expect(functions).toContainEqual({ name: 'sum', kind: 'aggregate', table: false, value: true })
    expect(functions).toContainEqual({ name: 'lower', kind: 'scalar', table: false, value: true })
    // Usable both ways.
    expect(functions.find((fn) => fn.name === 'range')).toMatchObject({ table: true, value: true })
    expect(functions.find((fn) => fn.name === 'unnest')).toMatchObject({ table: true, value: true })
    expect(new Set(functions.map((fn) => fn.name)).size).toBe(functions.length)
  })
})

describe('where a table is expected', () => {
  it('suggests tables and views of the current database, schemas, databases and table functions', () => {
    const result = at('select * from |')
    const of = (kind: CompletionItem['kind']): string[] =>
      result.items.filter((item) => item.kind === kind).map((item) => item.label)
    expect(of('table')).toEqual(expect.arrayContaining(['orders', 'customers', 'staging.raw_orders']))
    expect(of('table')).not.toContain('old_orders')
    expect(of('view')).toEqual(['big_orders'])
    expect(of('schema')).toEqual(expect.arrayContaining(['main', 'staging']))
    expect(of('database')).toEqual(['memory', 'archive', 'my db'])
    expect(of('function')).toContain('read_csv')
    expect(of('function')).not.toContain('lower')
    expect(of('column')).toEqual([])
    // Of the keywords only LATERAL, which can come before a subquery here.
    expect(of('keyword')).toEqual(['LATERAL'])
  })

  it('does so after JOIN, INTO, UPDATE, DROP TABLE, DESCRIBE and a comma in FROM', () => {
    for (const sql of [
      'select * from orders o join |',
      'insert into |',
      'update |',
      'drop table |',
      'describe |',
      'select * from orders o, |'
    ]) {
      expect(labels(sql, 'table'), sql).toContain('customers')
      expect(labels(sql, 'column'), sql).toEqual([])
    }
  })

  it('replaces the word being typed', () => {
    expect(at('select * from ord|').replaced).toBe('ord')
    expect(at('select * from ord|ers where 1=1').replaced).toBe('orders')
  })

  it('follows the query window to another database', () => {
    expect(labels('select * from |', 'table', { database: 'ARCHIVE' })).toEqual(['old_orders', 'y2020.totals'])
  })

  it('suggests only databases after USE, and then the schemas of the one the window is in', () => {
    expect(labels('use |')).toEqual(['memory', 'archive', 'my db', 'staging'])
    expect(labels('use |', undefined, { database: 'archive' })).toEqual(['memory', 'archive', 'my db', 'y2020'])
  })

  it('quotes names that need it', () => {
    const database = at('use |').items.find((item) => item.label === 'my db')
    expect(database?.insertText).toBe('"my db"')
    const table = at('select * from "my db".main.|').items.find((item) => item.label === 'odd table')
    expect(table?.insertText).toBe('"odd table"')
  })

  it('quotes a name GO, which alone on its line would separate batches', () => {
    const go: CompletionContext['catalog'][number] = {
      name: 'batches',
      path: null,
      readOnly: false,
      objects: [
        {
          kind: 'table',
          schema: 'main',
          name: 'Go',
          columns: [
            { name: 'go', type: 'INTEGER', nullable: true },
            { name: 'gone', type: 'INTEGER', nullable: true }
          ]
        }
      ],
      macros: []
    }
    const overrides = { catalog: [...context.catalog, go], database: 'batches' }
    expect(at('select * from |', overrides).items.find((item) => item.label === 'Go')?.insertText).toBe('"Go"')
    expect(at('select t.| from Go t', overrides).items.find((item) => item.label === 'go')?.insertText).toBe('"go"')
    // A name that only starts with it is left alone.
    expect(at('select t.| from Go t', overrides).items.find((item) => item.label === 'gone')?.insertText).toBe('gone')
  })
})

describe('after a dot', () => {
  it('lists the columns of an alias', () => {
    expect(labels('select o.| from orders o')).toEqual(['id', 'customer_id', 'total', 'order date'])
    expect(labels('select o.cu| from orders as o join customers c on c.id = o.customer_id', 'column')).toEqual([
      'id',
      'customer_id',
      'total',
      'order date'
    ])
    expect(labels('select c.| from orders o join customers c on true')).toEqual(['id', 'name', 'select'])
  })

  it('quotes column names that need it', () => {
    const items = at('select c.| from customers c').items
    expect(items.find((item) => item.label === 'select')?.insertText).toBe('"select"')
    expect(at('select o.| from orders o').items.find((item) => item.label === 'order date')?.insertText).toBe(
      '"order date"'
    )
  })

  it('lists the columns of a table named without an alias, however it is qualified', () => {
    expect(labels('select orders.| from orders')).toEqual(['id', 'customer_id', 'total', 'order date'])
    expect(labels('select raw_orders.| from staging.raw_orders')).toEqual(['line', 'loaded_at'])
    expect(labels('select * from archive.y2020.totals where totals.|')).toEqual(['month', 'amount'])
    expect(labels('select staging.raw_orders.| from staging.raw_orders', 'column')).toEqual(['line', 'loaded_at'])
  })

  it('does not take the table name when the table has an alias', () => {
    // "orders" here is not usable in the query: only "o" is.
    expect(labels('select o.| from orders o join customers orders on true')).toEqual([
      'id',
      'customer_id',
      'total',
      'order date'
    ])
  })

  it('lists the tables of a schema and the schemas and tables of a database', () => {
    expect(labels('select * from staging.|')).toEqual(['raw_orders'])
    expect(labels('select * from archive.|')).toEqual(expect.arrayContaining(['old_orders', 'main', 'y2020']))
    expect(labels('select * from archive.y2020.|')).toEqual(['totals'])
    expect(labels('select * from archive.y2020.to|')).toEqual(['totals'])
    expect(labels('use archive.|')).toEqual(['main', 'y2020'])
  })

  it('reads quoted names in the path', () => {
    expect(labels('select * from "my db".|', 'table')).toEqual(['odd table'])
    expect(labels('select t.| from "my db".main."odd table" t')).toEqual(['x'])
  })

  it('has nothing for an unknown name, a number or a function result', () => {
    expect(labels('select nope.| from orders')).toEqual([])
    expect(labels('select 1.|')).toEqual([])
    expect(labels('select f(x).| from orders')).toEqual([])
  })
})

describe('in an expression', () => {
  it('puts the columns of the tables in the query first, then aliases, tables, functions, keywords', () => {
    const order = ranked('select | from orders o join customers c on c.id = o.customer_id')
    expect(order.slice(0, 7)).toEqual(['customer_id', 'c.id', 'o.id', 'name', 'order date', 'select', 'total'])
    expect(order.indexOf('o')).toBeLessThan(order.indexOf('orders'))
    expect(order.indexOf('orders')).toBeLessThan(order.indexOf('lower'))
    expect(order.indexOf('lower')).toBeLessThan(order.indexOf('WHERE'))
    expect(order).not.toContain('read_csv')
  })

  it('knows the tables of the statement the cursor is in, not of its neighbours', () => {
    const sql = 'select 1 from customers; select | from orders; select 2 from staging.raw_orders'
    expect(labels(sql, 'column')).toEqual(['id', 'customer_id', 'total', 'order date'])
  })

  it('reads tables after the cursor, in WHERE, and through subqueries and table functions', () => {
    expect(labels('select * from orders where |', 'column')).toContain('total')
    expect(labels("select | from read_csv('x.csv') r join customers c on true", 'column')).toEqual(['id', 'name', 'select'])
    expect(labels('select | from (select 1 as n) sub, customers', 'column')).toEqual(['n', 'id', 'name', 'select'])
    expect(labels('select | from (select 1 as n) sub, customers', 'alias')).toEqual(['sub'])
  })

  it('does not mistake a clause keyword for an alias', () => {
    expect(labels('select | from orders where total > 1', 'alias')).toEqual([])
    expect(labels('select | from orders left join customers on true', 'alias')).toEqual([])
    expect(labels('select | from orders order by 1', 'alias')).toEqual([])
  })

  it('does not take the word being typed for an alias of the table before it', () => {
    // It may be the start of WHERE or JOIN, and an alias that reads the same would be put first.
    expect(labels('select * from orders wh|', 'alias')).toEqual([])
    expect(labels('select * from orders j|', 'alias')).toEqual([])
    expect(labels('select * from orders as o, customers c|', 'alias')).toEqual(['o'])
    expect(labels('select * from orders wh|', 'keyword')).toContain('where')
    // The columns are still those of the table, which goes by its own name.
    expect(at('select * from orders wh|').items.find((item) => item.label === 'total')?.detail).toContain('orders')
    // The tables after a list's comma are still read.
    expect(labels('select * from orders o|, customers c', 'alias')).toEqual(['c'])
    expect(labels('select * from orders o|, customers c', 'column')).toContain('name')
    // An alias that is already written is offered wherever else the cursor is.
    expect(labels('select * from orders o where o|', 'alias')).toEqual(['o'])
    expect(labels('select o| from orders o', 'alias')).toEqual(['o'])
  })

  it('suggests the columns of the table an INSERT fills', () => {
    const columns = ['id', 'customer_id', 'total', 'order date']
    expect(labels('insert into orders (|', 'column')).toEqual(columns)
    expect(labels('insert into orders (id, cu|', 'column')).toEqual(columns.slice(1))
    expect(labels('insert into orders(id, |) values (1, 2)', 'column')).toEqual(columns.slice(1))
    expect(labels('insert into staging.raw_orders (|', 'column')).toEqual(['line', 'loaded_at'])
    expect(labels('insert into orders (id) select | from customers', 'column')).toEqual(
      expect.arrayContaining(['total', 'name'])
    )
    expect(labels('update orders set |', 'column')).toEqual(columns)
    expect(labels('delete from orders where |', 'column')).toEqual(columns)
  })

  it('keeps batches separated by GO apart', () => {
    expect(labels('select * from orders o\nGO\nselect o.| from customers o')).toEqual(['id', 'name', 'select'])
    const second = 'select * from orders\r\ngo\r\nselect * from customers where |'
    expect(labels(second, 'column')).toEqual(['id', 'name', 'select'])
    expect(labels(second, 'alias')).toEqual([])
    // A name starting with "go", alone on its line, is still a name while it is typed.
    expect(labels('select\n  go|\nfrom orders', 'column')).toContain('total')
    // And GO is an ordinary word elsewhere on a line.
    expect(labels('select | from orders go', 'alias')).toEqual(['go'])
  })

  it('knows the table after USING in MERGE and DELETE, but not the column list of a join', () => {
    expect(labels('merge into orders o using customers c on c.|')).toEqual(['id', 'name', 'select'])
    expect(labels('delete from orders using customers c where c.|')).toEqual(['id', 'name', 'select'])
    expect(labels('merge into orders o using |', 'table')).toContain('customers')
    expect(labels('select | from orders o join customers c using (id)', 'alias')).toEqual(['o', 'c'])
    expect(labels('select * from orders o join customers c using (|', 'column')).toContain('customer_id')
  })

  it('does not take FROM inside a function, or in IS DISTINCT FROM, for a list of tables', () => {
    expect(labels('select extract(year from |) from orders', 'column')).toContain('order date')
    expect(labels('select extract(year from o.|) from orders o')).toContain('order date')
    expect(labels("select trim(both ' ' from |) from customers", 'column')).toEqual(['id', 'name', 'select'])
    expect(labels('select * from orders where total is not distinct from |', 'column')).toContain('total')
    expect(labels('select extract(year from (select max(1) from |))', 'table')).toContain('orders')
    // The word after such a FROM is not a table of the query.
    expect(labels('select extract(year from customers), | from orders', 'column')).toEqual([
      'id',
      'customer_id',
      'total',
      'order date'
    ])
    // Nor does a comma after it go on a list of tables.
    expect(labels('select id is distinct from total, | from orders', 'column')).toContain('total')
    expect(labels('select id is distinct from total, | from orders', 'table')).toContain('orders')
    expect(labels('select id is not distinct from total, | from orders', 'keyword')).not.toEqual([])
    expect(labels('select * from orders where id is distinct from total, |', 'column')).toContain('total')
    expect(labels('select * from orders, |', 'column')).toEqual([])
  })

  it('knows a name defined in WITH that lists its columns', () => {
    expect(labels('with c(a, b) as (select 1, 2) select * from |', 'alias')).toEqual(['c'])
    expect(labels('with r as (select 1), c (a, b) as materialized (select 1, 2) select * from |', 'alias')).toEqual(['r', 'c'])
    // It hides a table of the same name, but not inside its own definition.
    expect(labels('with orders(a, b) as (select 1, 2) select | from orders', 'column')).toEqual(['a', 'b'])
    expect(labels('with orders(a, b) as (select | from orders) select 1', 'column')).toContain('total')
    // A call in a select list is no such name: only the alias it is given there is one.
    expect(labels('select 1, max(id) as m from orders where |', 'alias')).toEqual(['m'])
  })

  it('reads the spaces of pasted text as spaces', () => {
    expect(labels('select * from\u00a0orders o where o.|')).toEqual(['id', 'customer_id', 'total', 'order date'])
    expect(labels('select | from orders\u00a0o', 'alias')).toEqual(['o'])
    expect(labels('select\u3000| from\u2003orders', 'column')).toContain('total')
    expect(labels('select * from orders\nGO\u00a0\nselect * from customers where |', 'column')).toEqual(['id', 'name', 'select'])
  })

  it('reads dollar tags and line comments as DuckDB does', () => {
    expect(labels('select $é$ from | $é$')).toEqual([])
    expect(labels('select $é$ x $é$ from |', 'table')).toContain('orders')
    expect(labels('select 1 -- note |\rfrom orders')).toEqual([])
    expect(labels('select 1 -- note\rfrom |', 'table')).toContain('orders')
  })

  it('stays quick on one long statement with thousands of FROMs', () => {
    const branch = (n: number): string => `select a, b, extract(year from d) from t${n} x where x.a = ${n}`
    const sql = Array.from({ length: 20000 }, (_, n) => branch(n)).join('\nunion all\n')
    const started = performance.now()
    expect(labels(`${sql}\nunion all\nselect o.| from orders o`)).toEqual(['id', 'customer_id', 'total', 'order date'])
    // Looking back from every FROM took 17 seconds here.
    expect(performance.now() - started).toBeLessThan(3000)
  })

  it('stays quick on calls nested thousands deep after commas', () => {
    const sql = `select 1${', f('.repeat(20000)}${')'.repeat(20000)} from orders o where o.|`
    const started = performance.now()
    expect(labels(sql)).toEqual(['id', 'customer_id', 'total', 'order date'])
    // Looking for a WITH query's column names to the end of each bracket took 2 seconds here.
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('does not suggest the columns of a table that a WITH name hides', () => {
    expect(labels('with orders as (select 1 as x) select | from orders', 'column')).toEqual(['x'])
    expect(labels('with orders as (select 1 as x) select orders.| from orders')).toEqual(['x'])
    expect(labels('with orders as (select 1 as x) select o.| from orders o')).toEqual(['x'])
    // Inside its own definition the name still means the real table.
    expect(labels('with orders as (select * from orders where |) select 1', 'column')).toContain('total')
    expect(labels('with recent as (select 1) select | from orders', 'column')).toContain('total')
  })

  it('offers functions for the place they fit', () => {
    expect(labels('select * from ran|', 'function')).toEqual(expect.arrayContaining(['range', 'read_csv']))
    expect(labels('select * from ran|', 'function')).not.toContain('lower')
    expect(labels('select unn| from orders', 'function')).toEqual(expect.arrayContaining(['unnest', 'range', 'lower']))
    expect(labels('select unn| from orders', 'function')).not.toContain('read_csv')
  })

  it('does not add brackets to a call that has them', () => {
    const avg = at('select av|(total) from orders').items.find((item) => item.label === 'avg')
    expect(avg).toMatchObject({ insertText: 'avg' })
    expect(avg?.snippet).toBeUndefined()
    expect(at('select low|er (name) from customers').items.find((item) => item.label === 'lower')?.insertText).toBe('lower')
    expect(at('select av| from orders').items.find((item) => item.label === 'avg')?.insertText).toBe('avg($0)')
  })

  it('suggests names defined in WITH', () => {
    const sql = 'with recent as (select * from orders), top as materialized (select 1) select * from |'
    expect(labels(sql, 'alias')).toEqual(['recent', 'top'])
    expect(labels('with recent as (select * from orders) select | from recent', 'alias')).toContain('recent')
  })

  it('writes keywords in the case being typed', () => {
    expect(labels('sel|', 'keyword')).toContain('select')
    expect(labels('SEL|', 'keyword')).toContain('SELECT')
    expect(labels('|', 'keyword')).toContain('SELECT')
  })

  it('offers functions as a call', () => {
    const lower = at('select low|').items.find((item) => item.label === 'lower')
    expect(lower).toMatchObject({ insertText: 'lower($0)', snippet: true })
  })

  it('suggests nothing where a new name is being made up', () => {
    expect(labels('select total as |from orders')).toEqual([])
    expect(labels('select total as t| from orders')).toEqual([])
  })
})

describe('where names are not wanted', () => {
  it('suggests nothing inside strings and comments', () => {
    for (const sql of [
      "select 'from |' from orders",
      "select 'unterminated |",
      'select 1 -- from |',
      'select 1 -- from |\nfrom orders',
      'select /* from | */ 1',
      'select /* never closed |',
      'select $$ from | $$',
      "select e'it\\'s |' from orders"
    ]) {
      expect(labels(sql), sql).toEqual([])
    }
  })

  it('suggests again once the string or comment is over', () => {
    expect(labels("select 'x' from |", 'table')).toContain('orders')
    expect(labels('select 1 /* c */ from |', 'table')).toContain('orders')
    expect(labels('-- note\nselect * from |', 'table')).toContain('orders')
  })

  it('copes with any text and any cursor position', () => {
    const awkward = `select "a""b".x, 'it''s', $tag$ ; $tag$ from (select (1 from t t2,, . . join on as as ( ; with x as ( select`
    for (let offset = 0; offset <= awkward.length; offset++) {
      expect(() => complete(awkward, offset, context)).not.toThrow()
    }
    expect(complete('', 0, { catalog: [], database: 'memory', vocabulary: { keywords: [], functions: [], types: [], help: [], settings: [], pragmas: [] } }).items).toEqual([])
  })
})

describe('the review findings', () => {
  it('reads the real table inside a WITH definition whose bracket is not closed yet', () => {
    expect(labels('with orders as (select * from orders where |', 'column')).toEqual(
      expect.arrayContaining(['id', 'customer_id', 'total'])
    )
  })

  it('suggests after an AS that a query, an expression or a type follows', () => {
    expect(labels('create view v as sel|', 'keyword')).toContain('select')
    expect(labels('create table t as sel|', 'keyword')).toContain('select')
    expect(labels('select cast(id as int|) from orders', 'keyword')).toContain('integer')
    expect(labels('select cast(id as int|) from orders', 'column')).toEqual([])
    // A later AS in the statement names a column.
    expect(labels('create table t as select 1 as n|')).toEqual([])
    expect(labels('select * from orders as o|')).toEqual([])
  })

  it('follows a FROM list on after a joined table', () => {
    const sql = 'select | from orders o join customers c on true, staging.raw_orders r'
    expect(labels(sql, 'column')).toContain('line')
    expect(labels(sql, 'alias')).toEqual(['o', 'c', 'r'])
    expect(labels('select * from orders o join customers c on c.id = o.id, |', 'table')).toContain('orders')
    expect(labels('select * from orders o cross join customers c, |', 'table')).toContain('orders')
    expect(labels('select * from orders o join customers c using (id), |', 'table')).toContain('orders')
    // PIVOT ... ON lists columns, not tables.
    expect(labels('pivot orders on id, |', 'keyword')).toContain('SELECT')
    expect(labels('select * from orders o, |', 'table')).toContain('orders')
  })

  it('reads the commas after a DISTINCT ON that follows a join as select items', () => {
    const fromFirst = 'from orders o join customers c on true select distinct on (o.id) o.id, |'
    expect(labels(fromFirst, 'column')).toContain('name')
    expect(labels(fromFirst, 'alias')).toEqual(['o', 'c'])
    const union = 'select * from orders o join customers c on true union all select distinct on (id) id, | from k'
    expect(labels(union, 'column')).toContain('total')
    expect(labels(union, 'keyword').length).toBeGreaterThan(0)
    // The select item customers is no table, so the table of that name lends WHERE no columns.
    const later = 'select * from orders o join orders p on true union all select distinct on (id) id, customers from k where |'
    expect(labels(later, 'column')).not.toContain('name')
  })

  it('suggests the column names an alias gives', () => {
    expect(labels('select c.| from orders o join customers as c(a, b)', 'column')).toEqual(['a', 'b', 'select'])
    expect(labels('select | from customers c(a)', 'column')).toEqual(['a', 'name', 'select'])
  })

  it('resolves a bare name outside the default schema to the first schema holding it', () => {
    const column = (name: string) => ({ name, type: 'INTEGER', nullable: true })
    const object = (schema: string, columns: string[]) =>
      ({ kind: 'table', schema, name: 'raw', columns: columns.map(column) }) as const
    const catalog = [
      { name: 'memory', path: null, readOnly: false, objects: [object('zeta', ['z']), object('alpha', ['a'])], macros: [] }
    ]
    expect(labels('select | from raw', 'column', { catalog })).toEqual(['a'])
    catalog[0].objects.push(object('main', ['m']))
    expect(labels('select | from raw', 'column', { catalog })).toEqual(['m'])
  })

  it('takes an alias given twice from the query the cursor is in', () => {
    const orders = ['id', 'customer_id', 'total', 'order date']
    const customers = ['id', 'name', 'select']
    // Two WITH queries, each with its own t.
    const ctes = 'with a as (select * from orders t), b as (select * from customers t where t.|) select 1'
    expect(labels(ctes, 'column')).toEqual(customers)
    // Two branches of a UNION.
    expect(labels('select * from orders t union all select * from customers t where t.|', 'column')).toEqual(customers)
    expect(labels('select t.| from orders t union all select * from customers t', 'column')).toEqual(orders)
    // A subquery's alias hides the same alias of the query around it.
    expect(labels('select * from orders o where o.id in (select cid from customers o where o.|)', 'column')).toEqual(
      customers
    )
    // A correlated subquery sees the aliases of the query around it.
    const correlated = 'select * from orders o where o.id in (select id from customers c where c.id = o.|)'
    expect(labels(correlated, 'column')).toEqual(orders)
    // Different aliases in one query each keep their table.
    expect(labels('select o.| from orders o join customers c on c.id = o.customer_id', 'column')).toEqual(orders)
    expect(labels('select c.| from orders o join customers c on c.id = o.customer_id', 'column')).toEqual(customers)
    // SELECT * EXCEPT (...) leaves out columns and starts no new branch.
    const except = 'select * from customers t union all from orders t select * except (id), t.|'
    expect(labels(except, 'column')).toEqual(orders)
    // An alias in a subquery does not hide a table named the same way in the query around it.
    const shadow = 'select * from orders where orders.id in (select id from customers orders) and orders.|'
    expect(labels(shadow, 'column')).toEqual(orders)
  })

  it('suggests nothing in a number still being typed', () => {
    expect(labels('select x from orders where id = 1e|')).toEqual([])
    expect(labels('select 1_00|')).toEqual([])
    expect(labels('select 1_000e|')).toEqual([])
    expect(labels('select 1 e|', 'keyword')).toContain('else')
  })
})
