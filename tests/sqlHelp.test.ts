/** The parameters shown while the arguments of a function are typed, and what is told of the name under the mouse. */
import { describe, expect, it } from 'vitest'
import { describeItem } from '../src/shared/completion'
import { codeBlock, plainText } from '../src/shared/functionHelp'
import { callHelp, nameHelp } from '../src/shared/sqlHelp'
import type { CallHelp } from '../src/shared/sqlHelp'
import { completionOver } from './helpers/completionOver'

const { at, opened } = completionOver(`
  create table customers(customer_id integer not null, name varchar, city varchar);
  create table orders(order_id integer, customer_id integer, total decimal(10,2), "order date" date);
  create view big_orders as select * from orders where total > 100;
  create schema sales;
  create table sales.regions(region varchar);
  create macro main.with_tax(amount, rate) as amount * (1 + rate), (amount) as amount * 1.2;
  create macro sales.since(d) as table select * from main.orders where "order date" > d;
  create macro upper(x) as x;
`)

/** The help at the `|` in `sql`. */
function call(sql: string, chosen?: number): CallHelp | null {
  return callHelp(sql.replace('|', ''), sql.indexOf('|'), opened().context, chosen)
}

/** The signature shown there, and the parameter marked in it. */
function shown(sql: string, chosen?: number): { label: string; parameter: string | null } | null {
  const help = call(sql, chosen)
  if (!help) return null
  const { label, parameters, active } = help.signatures[help.active]
  const marked = parameters[active]
  return { label, parameter: marked ? label.slice(marked.start, marked.end) : null }
}

const hover = (sql: string): string | null => {
  const help = nameHelp(sql.replace('|', ''), sql.indexOf('|'), opened().context)
  return help && help.text.replaceAll('```sql\n', '').replaceAll('\n```', '').replaceAll('\\', '')
}

describe('the parameters of a call', () => {
  it('has the one being typed marked', () => {
    expect(shown('select date_trunc(|)')).toEqual({ label: 'date_trunc(part VARCHAR, timestamp)', parameter: 'part VARCHAR' })
    expect(shown("select date_trunc('month', |)")?.parameter).toBe('timestamp')
    expect(shown("select date_trunc('month', [1, 2|])")?.parameter).toBe('timestamp')
    expect(shown('select round(total, 1|) from orders')?.parameter).toBe('precision INTEGER')
    expect(shown('select round((1 + |), 2)')?.parameter).toBe('x')
    expect(shown('select round(abs(|), 2)')?.label).toMatch(/^abs\(/)
    expect(shown('select round(abs(1), |2)')?.parameter).toBe('precision INTEGER')
  })

  it('says what types a parameter takes where there are too many for the line, and what the function does', () => {
    const { signatures } = call("select date_trunc('month', |)")!
    expect(signatures[0].parameters[1].documentation).toMatch(/^timestamp: .*DATE.*TIMESTAMP/)
    expect(signatures[0].documentation).toContain('Truncate to specified precision')
    expect(signatures[0].documentation).toContain("date_trunc('hour'")
  })

  it('goes to the overload that has room for the arguments, and stays at the one chosen while it has', () => {
    expect(call('select trim(|)')!.signatures).toHaveLength(2)
    expect(call('select trim(|)')!.active).toBe(0)
    expect(shown("select trim('a', |)")).toMatchObject({ parameter: 'characters VARCHAR' })
    expect(call('select trim(|)', 1)!.active).toBe(1)
    expect(call("select trim('a', |)", 0)!.active).toBe(1)
  })

  it('has those of a function used as a table, and marks an option by its name', () => {
    expect(shown('select * from range(1, |)')).toEqual({ label: 'range(start BIGINT, stop BIGINT)', parameter: 'stop BIGINT' })
    expect(shown('select range(1, |)')?.label).toContain('BIGINT[]')
    const read = shown("select * from read_csv('a.csv', header = |)")
    expect(read?.parameter).toBe('header BOOLEAN')
    expect(read!.label.length).toBeLessThan(120)
    expect(shown("select * from read_csv('a.csv', |)")?.parameter).toBeNull()
    expect(call("select * from read_csv('a.csv', |)")!.signatures[0].documentation).toContain('Options, each as name = value: filename')
  })

  it('goes on for a function that takes any number of them', () => {
    expect(shown('select concat(1, 2, 3, |)')?.parameter).toBe('[ANY, ...]')
  })

  it('has those of a macro, which hides a function of the same name', () => {
    expect(shown('select with_tax(1, |)')).toEqual({ label: 'with_tax(amount, rate)', parameter: 'rate' })
    expect(call('select with_tax(|)')!.signatures).toHaveLength(2)
    expect(shown('select * from sales.since(|)')).toEqual({ label: 'since(d)', parameter: 'd' })
    expect(shown('select upper(|)')?.label).toBe('upper(x)')
  })

  it('is not there in a comment or a string, outside the call, or where brackets are no call', () => {
    for (const sql of [
      "select date_trunc('mon|', order_id)",
      "select date_trunc('mon|",
      'select date_trunc(/* | */ 1, 2)',
      'select date_trunc(1 -- |\n, 2)',
      'select date_trunc(1, 2)|',
      'select date_trunc|(1, 2)',
      'select |',
      '|',
      'select * from orders where order_id in (1, |)',
      'select count(*) filter (|)',
      'select * replace (|) from orders',
      'insert into range (|)',
      'create table count(|)',
      'with range(|) as (select 1)',
      'select * from orders range(|)',
      'select abs((select |))',
      'select no_such_function(|)',
      'select constructor(|)',
      'select 1; |'
    ]) {
      expect(call(sql), sql).toBeNull()
    }
  })
})

describe('what a name is', () => {
  it('has the type of a column and the table it is of', () => {
    expect(hover('select na|me from customers')).toBe('name VARCHAR\nColumn of customers')
    expect(hover('select c.customer|_id from customers c')).toBe('customer_id INTEGER NOT NULL\nColumn of customers (c)')
    expect(hover('select o."order d|ate" from orders o')).toBe('order date DATE\nColumn of orders (o)')
    expect(hover('select * from orders where tot|al > 1')).toBe('total DECIMAL(10,2)\nColumn of orders')
    expect(hover('insert into orders (tot|al) values (1)')).toBe('total DECIMAL(10,2)\nColumn of orders')
    expect(hover('update orders set tot|al = 1')).toBe('total DECIMAL(10,2)\nColumn of orders')
  })

  it('has both of the tables a column can be of, and only the nearest query', () => {
    const both = hover('select * from customers join orders using (customer|_id)')
    expect(both).toContain('Column of customers')
    expect(both).toContain('Column of orders')
    expect(hover('select * from customers where exists (select customer|_id from orders)')).toBe('customer_id INTEGER\nColumn of orders')
    expect(hover('insert into customers select customer|_id from orders')).toBe('customer_id INTEGER\nColumn of orders')
  })

  it('has only the table that INSERT fills in its columns, ON CONFLICT and RETURNING', () => {
    const upsert = 'insert into orders values (1) on conflict do update set total = 2'
    expect(hover(upsert.replace('update', 'upd|ate'))).toBeNull()
    expect(hover(upsert.replace('total', 'tot|al'))).toBe('total DECIMAL(10,2)\nColumn of orders')
    expect(hover(upsert.replace('= 2', '= excluded.tot|al'))).toBe('total DECIMAL(10,2)\nColumn of orders (excluded)')
    expect(hover(upsert.replace('= 2', '= exclu|ded.total'))).toContain('Alias of\norders')
    const ofCustomers = 'customer_id INTEGER NOT NULL\nColumn of customers'
    for (const sql of [
      'insert into customers (customer|_id, city) select customer_id, 1 from orders on conflict (customer_id) do update set city = 1',
      'insert into customers as c (customer_id) select customer_id from orders on conflict (customer|_id) do nothing',
      'insert into customers select 1 union select customer_id from orders on conflict do update set customer|_id = 1',
      'insert into customers select customer_id from orders returning customer|_id'
    ]) {
      expect(hover(sql)?.replace(' (c)', ''), sql).toBe(ofCustomers)
    }
    expect(hover('insert into customers (select customer|_id from orders)')).toBe('customer_id INTEGER\nColumn of orders')
    expect(hover('insert into customers select 1 on conflict do update set city = (select customer|_id from orders)')).toBe(
      'customer_id INTEGER\nColumn of orders'
    )
  })

  it('takes the value of a lambda or a list comprehension for no column', () => {
    for (const sql of [
      'select list_transform(l, lambda ci|ty: city + 1) from customers',
      'select list_transform(l, lambda city: ci|ty + 1) from customers',
      'select list_transform(l, lambda x, city: abs(x + [1, ci|ty][1])) from customers',
      "select [ci|ty for city in ['a']] from customers",
      "select [city for ci|ty in ['a']] from customers",
      "select [1 for x, city in ['a'] if upper(ci|ty) = 'A'] from customers"
    ]) {
      expect(hover(sql), sql).toBeNull()
    }
    for (const sql of [
      'select list_transform(l, lambda city: city + 1), ci|ty from customers',
      'select list_reduce(l, lambda name, city: city, ci|ty) from customers',
      'select list_transform(l, lambda x: x = ci|ty) from customers',
      'select [city for city in [ci|ty]] from customers',
      "select [city for city in ['a']], ci|ty from customers",
      "select ci|ty -> '$.a' from customers"
    ]) {
      expect(hover(sql), sql).toBe('city VARCHAR\nColumn of customers')
    }
  })

  it('has the kind of a table and the database it is in', () => {
    expect(hover('select * from ord|ers')).toBe('orders\nTable in memory.main, 4 columns')
    expect(hover('select * from big_|orders b')).toBe('big_orders\nView in memory.main, 4 columns')
    expect(hover('select * from sales.reg|ions')).toBe('regions\nTable in memory.sales, 1 column')
    expect(hover('drop table ord|ers')).toBe('orders\nTable in memory.main, 4 columns')
    expect(hover('select * from customers, ord|ers')).toContain('Table in memory.main')
  })

  it('has the table an alias stands for, and the columns of a query in WITH', () => {
    expect(hover('select o|.total from orders o')).toBe('o\nAlias of\norders\nTable in memory.main, 4 columns')
    expect(hover('select 1 from orders o|')).toContain('Alias of')
    expect(hover('with recent as (select total, order_id from orders) select * from rec|ent')).toBe(
      'recent\nQuery defined in WITH, with total, order_id'
    )
    expect(hover('with recent as (select total from orders) select tot|al from recent')).toBe('total DECIMAL(10,2)\nColumn of recent')
    expect(hover('select total as total_due from orders order by total_d|ue')).toBe('total_due\nAlias given in the SELECT list')
  })

  it('has the ways to call a function, and what it does', () => {
    const text = hover("select date_tr|unc('month', d)")
    expect(text).toContain('date_trunc(part VARCHAR, timestamp)')
    expect(text).toContain('Truncate to specified precision')
    expect(hover('select with_|tax(1)')).toContain('Macro in memory.main')
    expect(hover('select * from ran|ge(3)')).toContain('range(stop BIGINT)')
  })

  it('is not there for anything else', () => {
    for (const sql of [
      'select 1 -- na|me\n from customers',
      "select 'na|me' from customers",
      'select /* na|me */ 1 from customers',
      'sel|ect name from customers',
      'select name fr|om customers',
      'select 1 as na|me from customers',
      'select nothing_|known from customers',
      'select na|me',
      'select name | from customers',
      'select * from no_such_|table',
      'select constr|uctor()',
      '|'
    ]) {
      expect(hover(sql), sql).toBeNull()
    }
  })

  it('never fails on SQL that is half written', () => {
    const awkward = `select "a""b".x, round(1, [2, {'a': 'it''s', $tag$ ; $tag$ from (select (1 from orders o,, . join on as as ( ; with x as ( select x. from x`
    for (let offset = 0; offset <= awkward.length; offset++) {
      expect(() => nameHelp(awkward, offset, opened().context)).not.toThrow()
      expect(() => callHelp(awkward, offset, opened().context)).not.toThrow()
      expect(() => callHelp(awkward.slice(0, offset), offset, opened().context)).not.toThrow()
    }
  })

  it('is quick in a long script', () => {
    const { context } = opened()
    const sql = 'select round(total, 1) from orders o join customers c using (customer_id) where total > 1;\n'.repeat(5000)
    const started = performance.now()
    nameHelp(sql, sql.length - 20, context)
    callHelp(sql, sql.length - 72, context)
    // Well within this on any machine; a search from the start for each word would take minutes.
    expect(performance.now() - started).toBeLessThan(5000)
  })
})

describe('what is told of the functions', () => {
  it('stands beside each in the list: its parameters, and what it does', () => {
    const item = (label: string): ReturnType<typeof at>[number] | undefined => at('select | from orders').find((each) => each.label === label)
    expect(item('date_trunc')?.detail).toBe('(part, timestamp) · scalar function')
    expect(item('trim')?.detail).toBe('(string) or (string, characters) · scalar function')
    expect(item('with_tax')?.detail).toBe('(amount) or (amount, rate) · macro in memory.main')
    expect(describeItem(item('date_trunc')!)).toContain('Truncate to specified precision')
    expect(at('select * from |').find(({ label }) => label === 'read_csv')?.detail).toBe('(path, ...) or (paths, ...) · table function')
  })

  it('is small enough to send, with the overloads that differ in types alone taken together', async () => {
    const { session, context } = opened()
    const { help } = context.vocabulary
    expect(help.find(({ name }) => name === 'round')!.signatures.map(({ parameters }) => parameters.map(({ name }) => name))).toEqual([
      ['x'],
      ['x', 'precision']
    ])
    expect(JSON.stringify(context.vocabulary).length).toBeLessThan(600_000)
    // Read once, as the vocabulary is read again after every run.
    expect((await session.vocabulary()).help).toBe(help)
  })

  it('is Markdown that no name can break out of', () => {
    expect(codeBlock('a\n```\nb')).toBe('````sql\na ``` b\n````')
    expect(plainText('a_b [x](http://y) *z*')).toBe('a\\_b \\[x\\]\\(http\\://y\\) \\*z\\*')
  })
})
