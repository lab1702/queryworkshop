/** What completion puts first where the cursor is, and the columns it knows of the queries inside a statement. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { complete, sortText } from '../src/shared/completion'
import type { CompletionContext, CompletionItem } from '../src/shared/completion'
import { NOW, RANK, functionRank } from '../src/shared/completionRanks'
import { SYNTAX_FUNCTIONS } from '../src/shared/functionHelp'

let session: EngineSession
let context: CompletionContext

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
  const sql = `
    create table orders(order_id integer, customer_id integer, amount decimal(9,2));
    create table customers(id integer, name varchar, city varchar);
    create table sessions(sid integer)
  `
  await session.run({ type: 'run', tabId: 'setup', runId: 'setup', sql }, () => undefined)
  context = { catalog: await session.catalog(), database: 'memory', vocabulary: await session.vocabulary() }
})

afterAll(() => session.close())

/** Completes at the `|` in `sql`. */
function at(sql: string): { items: CompletionItem[]; typed: string } {
  const offset = sql.indexOf('|')
  const text = sql.replace('|', '')
  const { items, from } = complete(text, offset, context)
  return { items, typed: text.slice(from, offset) }
}

/** What Tab would put in the script: the first that starts with what is typed, as the editor sorts them. */
function first(sql: string): string | undefined {
  const { items, typed } = at(sql)
  const name = (item: CompletionItem): string => item.label.toLowerCase()
  return items
    .filter((item) => name(item).startsWith(typed.toLowerCase()))
    .sort((a, b) => (sortText(a, '') < sortText(b, '') ? -1 : 1))[0]?.label
}

/** The columns offered, those of the query at the cursor alone unless `all` are asked for. */
const columns = (sql: string, all = false): string[] =>
  at(sql)
    .items.filter((item) => item.kind === 'column' && (all || item.rank <= RANK.column))
    .map((item) => item.label)

describe('the first suggestion', () => {
  it.each([
    ['se|', 'select'],
    ['cr|', 'create'],
    ['ins|', 'insert'],
    ['de|', 'delete'],
    ['select 1; se|', 'select'],
    ['explain se|', 'select'],
    ['create ta|', 'table'],
    ['create or re|', 'replace'],
    ['drop vi|', 'view'],
    ['create table x as se|', 'select']
  ])('starts a statement: %s', (sql, wanted) => expect(first(sql)).toBe(wanted))

  it.each([
    ['select * fr|', 'from'],
    ['select amount fr|', 'from'],
    ['select o.* fr|', 'from'],
    ['select count(*) fr|', 'from'],
    ['select fr|', 'from'],
    ['select * from customers wh|', 'where'],
    ['select * from customers c wh|', 'where'],
    ['select * from customers c gr|', 'group'],
    ['select * from customers c group b|', 'by'],
    ['select * from customers c jo|', 'join'],
    ['select * from customers c left jo|', 'join'],
    ['select * from customers c le|', 'left'],
    ['select * from customers where id = 1 an|', 'and'],
    ['select * from customers where city li|', 'like'],
    ['select * from customers order by city de|', 'desc'],
    ['select * from customers lim|', 'limit'],
    ['select 1 un|', 'union'],
    ['select 1 union all se|', 'select'],
    ['with x as (select 1) se|', 'select'],
    ['with x as (se|', 'select'],
    ['select * from customers where id in (se|', 'select'],
    ['insert into customers se|', 'select'],
    ['insert into customers va|', 'values'],
    ['update customers se|', 'set'],
    ['delete fr|', 'from'],
    ['select id is not nu|', 'null'],
    ['alter table customers ad|', 'add'],
    ['alter table customers drop co|', 'column'],
    ['select city, count(*) from customers group by all ord|', 'order'],
    ['select * from customers order by all lim|', 'limit'],
    ['select rank() over (pa|', 'partition'],
    ['select 1 from customers window w as (o|', 'order']
  ])('goes on with the query: %s', (sql, wanted) => expect(first(sql)).toBe(wanted))

  it('knows the words of a CASE while it is open, and not before or after', () => {
    expect(first('select case wh|')).toBe('when')
    expect(first('select case when id = 1 th|')).toBe('then')
    expect(first('select case when id = 1 then 2 wh|')).toBe('when')
    expect(first('select case when id = 1 then 2 el|')).toBe('else')
    expect(first('select case when id = 1 then 2 end from customers wh|')).toBe('where')
    expect(first('select (case when 1 then 2 end) from customers wh|')).toBe('where')
  })

  it('is a column where one can stand, and one of the common functions before the others', () => {
    expect(first('select a| from orders')).toBe('amount')
    expect(first('select * from orders where a|')).toBe('amount')
    // A star that multiplies is followed by a value, and one that selects everything by a clause.
    expect(first('select 2 * a| from orders')).toBe('amount')
    expect(first('select co|')).toBe('count')
    expect(first('select mi|')).toBe('min')
    expect(first('select di|')).toBe('distinct')
  })

  it('is a column where only one can stand', () => {
    const both = 'select * from orders join customers'
    expect(first(`${both} using (c|`)).toBe('city')
    expect(first(`${both} using (i|`)).toBe('id')
    expect(first('merge into orders using (se|')).toBe('select')
    expect(first('alter table orders drop a|')).toBe('amount')
    expect(first('alter table orders rename o|')).toBe('order_id')
    expect(first('select * exclude a| from orders')).toBe('amount')
    expect(first('select x.all fr|')).toBe('from')
  })

  it.each([
    ['create table t (id inte|', 'integer'],
    ['create table t (id integer, name var|', 'varchar'],
    ['create table if not exists s.t ("id" bi|', 'bigint'],
    ['create table t (id integer pr|', 'primary'],
    ['create table t (id integer primary k|', 'key'],
    ['create table t (id decimal(9, 2) no|', 'not'],
    ['create table t (id integer, primary k|', 'key'],
    ['create table t as (se|', 'select'],
    ['alter table orders add column x inte|', 'integer'],
    ['alter table orders add x inte|', 'integer'],
    ['alter table orders add column if not exists x inte|', 'integer'],
    ['alter table orders alter amount type inte|', 'integer'],
    ['select amount::inte| from orders', 'integer'],
    ['select amount::integer fr|', 'from']
  ])('is a type, or what is said of a column, where one is defined: %s', (sql, wanted) => expect(first(sql)).toBe(wanted))

  it('goes by the statement that comes after a WITH list', () => {
    const cte = 'with src as (select id, name from customers)'
    expect(first(`${cte} merge into orders o using src on o.order_id = src.id whe|`)).toBe('when')
    expect(first(`${cte} update customers se|`)).toBe('set')
    expect(first(`${cte} insert into customers se|`)).toBe('select')
    expect(first(`${cte} select * from src wh|`)).toBe('where')
  })

  it('is what there is to drop after IF EXISTS', () => {
    expect(first('drop table if exists o|')).toBe('orders')
    expect(first('drop table if exists s|')).toBe('sessions')
    expect(first('alter table if exists o|')).toBe('orders')
  })

  it('takes a column that is named like a keyword nobody writes for a name', () => {
    expect(first('select year fr|')).toBe('from')
    expect(first('select o.order fr|')).toBe('from')
  })

  it('only sorts: whatever the place, every keyword and function is still there', () => {
    const { keywords, functions } = context.vocabulary
    // Each once, also what is both, as nullif is.
    const values = functions.filter((fn) => fn.value).map(({ name }) => name)
    const wanted = new Set([...keywords.map(({ name }) => name.toLowerCase()), ...values, ...NOW.keys(), ...SYNTAX_FUNCTIONS.map(({ name }) => name)]).size
    for (const sql of ['|', 'select |', 'select * from orders |', 'select (|', 'select 1 union |']) {
      const kinds = at(sql).items.filter((item) => item.kind === 'keyword' || item.kind === 'function')
      expect(new Set(kinds.map(({ label }) => label.toLowerCase())).size, sql).toBe(wanted)
    }
  })

  it("puts DuckDB's own business last", () => {
    for (const name of ['collate_de', 'icu_collate_de', 'pg_typeof', '__internal_compress_string_ubigint', 'create_sort_key', 'has_table_privilege']) {
      expect(functionRank(name), name).toBe(RANK.internal)
    }
    for (const name of ['from_base64', 'list_sort', 'variant_type']) expect(functionRank(name), name).toBe(RANK.function)
    expect(functionRank('count')).toBe(RANK.common)
  })
})

describe('the columns of a query inside the statement', () => {
  it('are those its select list names, and not those of the tables it reads', () => {
    const cte = 'with x as (select order_id as oid, amount a2, customer_id, count(*), sum(amount) "the sum", 1 + 2 from orders)'
    expect(columns(`${cte} select | from x`, true)).toEqual(['oid', 'a2', 'customer_id', 'the sum'])
    expect(columns(`${cte} select x.| from x`)).toEqual(['oid', 'a2', 'customer_id', 'the sum'])
    expect(columns(`${cte} select y.| from x as y`)).toEqual(['oid', 'a2', 'customer_id', 'the sum'])
    expect(columns('select s.| from (select o.amount, o.order_id id from orders o) s')).toEqual(['amount', 'id'])
    expect(columns('select | from (select total: amount from orders)')).toEqual(['total'])
  })

  it('have the type they have where they come from, and that of an expression is not made up', () => {
    const { items } = at('select | from (select amount as total, amount * 2 as double from orders) s')
    const detail = (label: string): string | undefined => items.find((item) => item.label === label)?.detail
    expect(detail('double')).toBe('s')
    expect(at('select x.| from (select amount from orders) x').items[0].detail).toBe('DECIMAL(9,2) · x')
  })

  it('are followed through stars, joins, and one query after another', () => {
    expect(columns('with a as (select * from orders) select | from a')).toEqual(['order_id', 'customer_id', 'amount'])
    expect(columns('with a as (from orders) select | from a')).toEqual(['order_id', 'customer_id', 'amount'])
    expect(columns('with a as (select * exclude (amount) from orders), b as (select a.*, city from a join customers on true) select | from b')).toEqual([
      'order_id',
      'customer_id',
      'city'
    ])
    expect(columns('select | from (select * exclude amount from orders)')).toEqual(['order_id', 'customer_id'])
    expect(columns('select | from (select * rename (amount as total, order_id as id) from orders)')).toEqual(['id', 'customer_id', 'total'])
    expect(columns('select | from ((select amount from orders) union all (select 1))')).toEqual(['amount'])
    expect(columns('select j.| from (orders o join customers c on true) j')).toEqual(['order_id', 'customer_id', 'amount', 'id', 'name', 'city'])
  })

  it('go by the names given to them outside', () => {
    expect(columns('with x(a, b) as (select order_id, 1, amount from orders) select | from x')).toEqual(['a', 'b', 'amount'])
    expect(columns('select v.| from (values (1, 2, 3)) v(a, b)')).toEqual(['a', 'b', 'col2'])
    expect(columns("select | from read_csv('x.csv') t(a, b)")).toEqual(['a', 'b'])
    expect(columns('with recursive r(n) as (select 1 union all select n + 1 from r where |) select n from r')).toEqual(['n'])
  })

  it('are there before the FROM is written, those of the queries in WITH first', () => {
    const cte = 'with a as (select sum(amount) as total, customer_id as cid from orders group by all)'
    expect(columns(`${cte} select |`)).toEqual(['total', 'cid'])
    expect(columns(`${cte} select a.|`)).toEqual(['total', 'cid'])
    expect(first(`${cte} select to|`)).toBe('total')
    expect(first('select amount from orders union select am|')).toBe('amount')
    // Also in a query that fills a table, or that is in another one.
    for (const sql of [
      'insert into customers (name) with a as (select amount as late from orders) select la|',
      'with a as (select amount as late from orders) insert into customers (name) select la|',
      'with a as (select amount as late from orders) select name from customers where id in (select la|',
      'with a as (select amount as late from orders) select * from (select la|'
    ]) {
      expect(first(sql), sql).toBe('late')
    }
    // But not once it is known what is read, also in the brackets of a call.
    expect(columns(`${cte} select sum(|) from orders`, true)).toEqual(['order_id', 'customer_id', 'amount'])
    expect(columns(`${cte} insert into sessions (|`)).toEqual(['sid'])
    // Not in the query itself, where the name does not mean it.
    expect(columns('with a as (select 1 as x), b as (select |')).toEqual(['x'])
    expect(columns('with a as (select |')).toEqual([])
  })

  it('are not those the query being typed is to have', () => {
    expect(first('select * from (select am| from orders) x')).toBe('amount')
    expect(columns('select x.total from (select c|, sum(amount) total from orders group by all) x')).toEqual(['order_id', 'customer_id', 'amount'])
    expect(columns('select 1 from customers c, lateral (select n| from orders) x')).toEqual(['id', 'name', 'city', 'order_id', 'customer_id', 'amount'])
    expect(first('merge into orders o using (select na| from customers) s')).toBe('name')
  })

  it('come before the functions where a query has some that are not known', () => {
    expect(first("with p as (pivot orders on amount in (1) using sum(amount) group by customer_id) select cu| from p")).toBe('customer_id')
  })

  it('are those of every query of a UNION after its last one, and by name', () => {
    const both = 'select amount from orders union all select city from customers'
    expect(columns(`${both} order by |`)).toEqual(['order_id', 'customer_id', 'amount', 'id', 'name', 'city'])
    expect(columns(`${both} where |`)).toEqual(['id', 'name', 'city'])
    expect(columns('insert into sessions select id from customers union select 1 returning |')).toContain('sid')
    expect(columns('select | from (select amount from orders union all by name select amount, city from customers union by name select 1 as one)')).toEqual([
      'amount',
      'city',
      'one'
    ])
    expect(columns('select | from (select amount from orders union all select city from customers)')).toEqual(['amount'])
  })

  it('are those a statement that changes data returns', () => {
    const insert = 'insert into orders (order_id) select id from customers returning order_id, amount * 2 as twice'
    expect(columns(`with i as (${insert}) select | from i`)).toEqual(['order_id', 'twice'])
    expect(columns('with d as (delete from customers c where id = 1 returning c.city, id as gone) select | from d')).toEqual(['city', 'gone'])
    expect(columns('with u as (update customers set id = 1 returning *) select | from u')).toEqual(['id', 'name', 'city'])
  })

  it('are not those of a SEMI or ANTI JOIN, and are of LATERAL queries and quoted names', () => {
    expect(columns('select | from (select * from customers semi join orders on id = customer_id)')).toEqual(['id', 'name', 'city'])
    expect(columns('select x.| from customers c, lateral (select amount as a from orders) x')).toEqual(['a'])
    expect(columns('select x.| from customers c left join lateral (select amount as a from orders) x on true')).toEqual(['a'])
    expect(columns('with "My CTE" as (select 1 as "Col A") select | from "My CTE"')).toEqual(['Col A'])
    expect(columns('with a as (select id as sample, city from customers) select | from a')).toEqual(['sample', 'city'])
    // What a struct has is not known, so the others are offered.
    expect(columns('with a as (select unnest(s) from customers) select | from a', true)).toContain('city')
  })

  it('takes no word of an expression for a name', () => {
    const list = "a::integer, x is null, interval 3 days, rank() over w, amount between 1 and 2, {'k': 1, 'l': 2}, [1, 2], (select 1), 'text', null, x + interval '3' day, interval (x) month, x at time zone y"
    expect(columns(`select s.| from (select ${list} from orders) s`)).toEqual([])
  })

  it('are of the query the cursor is in, and those around it that it sees', () => {
    const body = 'with a as (select | from orders) select * from customers'
    expect(columns(body, true)).toEqual(['order_id', 'customer_id', 'amount'])
    expect(columns('select | from orders union select id from customers', true)).toEqual(['order_id', 'customer_id', 'amount'])
    expect(columns('select amount from orders union select | from customers', true)).toEqual(['id', 'name', 'city'])
    expect(columns('select * from customers c where exists (select 1 from orders o where |)', true)).toEqual([
      'id',
      'name',
      'city',
      'order_id',
      'customer_id',
      'amount'
    ])
  })

  it('are followed by those of the other queries while the tables at the cursor are not known', () => {
    // Before the FROM is written, or when it names a table that is not there yet.
    for (const sql of ['select amount from orders union select |', 'with a as (select amount from orders) select | from soon']) {
      expect(columns(sql), sql).toEqual([])
      expect(columns(sql, true), sql).toContain('amount')
    }
  })

  it('are read in time that grows with the length of the statement, however the queries hold each other', () => {
    const started = performance.now()
    // Each reads the last twice, which would double the columns each time.
    let chain = 'with q0 as (select * from orders)'
    for (let i = 1; i < 60; i++) chain += `, q${i} as (select * from q${i - 1} a, q${i - 1} b)`
    expect(at(`${chain} select | from q59`).items.length).toBeGreaterThan(0)
    const deep = 5000
    expect(at(`select | from ${'(select * from '.repeat(deep)}orders${')'.repeat(deep)}`).items.length).toBeGreaterThan(0)
    expect(at(`select | from ${'('.repeat(deep)}select amount from orders${')'.repeat(deep)}`).items.length).toBeGreaterThan(0)
    // Queries that read each other in a circle, and themselves.
    expect(columns('with recursive a as (select * from b union select * from a), b as (select * from a) select | from a')).toEqual([])
    expect(performance.now() - started).toBeLessThan(3000)
  })
})

describe('the kind of thing CREATE makes', () => {
  it.each(['create index', 'create unique index', 'create or replace index', 'create or replace unique index'])('is known: %s', (create) => {
    expect(at(`${create} q on orders (|`).items.map(({ label }) => label)).toContain('order_id')
  })
})

it('takes no unit of an INTERVAL for the name of a column', () => {
  for (const unit of ['days', 'centuries', 'millennia']) {
    expect(at(`with q as (select interval 3 ${unit} from orders) select q.|`).items.map(({ label }) => label), unit).not.toContain(unit)
  }
})
