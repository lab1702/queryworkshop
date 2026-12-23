// What a run says of statements that DuckDB takes for something else than their writer means: what is not run at all, what
// is said once one has run, where a COPY wrote its file, and the plan of an EXPLAIN. All of it is asked of DuckDB itself.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { ACTUAL_PLAN_KEY, ESTIMATE_KEY } from '../src/engine/text'
import type { RunEvent } from '../src/shared/protocol'
import { end, errors, inSession, messages, pathInSql, quoted, rowsOf, texts } from './helpers/engineSession'

let session: EngineSession
const { run, count, value } = inSession(() => session)

beforeEach(async () => {
  session = await EngineSession.open(':memory:')
  const made = await run("create table orders(id integer, city varchar, quantity integer); insert into orders values (1, 'Oslo', 2), (2, 'Rome', 4), (3, 'Bonn', 6); create table t2(id integer, city varchar)")
  expect(end(made).status).toBe('ok')
})
afterEach(() => session.close())

const hints = (events: RunEvent[]): string[] => messages(events, 'info').filter((text) => text.startsWith('Hint:'))
const placeOf = (events: RunEvent[], start: string): unknown =>
  events.find((event) => event.type === 'message' && event.text.startsWith(start) && event.place !== undefined)

describe('a change that has an @ and the name of a column it uses too', () => {
  it.each([
    'delete from orders where id = @id',
    'DELETE FROM orders o WHERE o.id = @ID',
    'delete from orders where id <> @id',
    'delete from orders where id < @id',
    'delete from orders where id >= @id and city = \'Oslo\'',
    'delete from orders where (id) = (@id)',
    'delete from orders where ((orders.id)) = @id',
    'delete from orders where not (id = @id) and (id) < @id',
    'delete from orders where @id = id',
    'delete from orders where id in (@id)',
    'delete from orders where id not in (@id)',
    'delete from orders where id between @id and 5',
    'delete from orders where id is not distinct from @id',
    'delete from orders where id = coalesce(@id, id)',
    'update orders set quantity = 0 where id = @id',
    'update orders set quantity = @quantity where id = 1',
    'with q as (select 1) update orders set quantity = 0 where id = @id',
    'merge into orders using (select 1 as n) s on (orders.id = @id) when matched then delete',
    'explain analyze delete from orders where id = @id',
    'delete from orders where id between 1 and @id',
    'delete from orders where id not between 1 and @id',
    'delete from orders where id in (3, @id)',
    'delete from orders where id in (3, abs(4), @id, 5)',
    'delete from orders where id in [3, @id]',
    'delete from orders where id = (select @id)',
    'delete from orders where (id, quantity) = (@id, @quantity)',
    'delete from orders where coalesce(id, 0) = @id',
    'delete from orders where abs(id) = @id',
    'insert into orders values (1, \'Oslo\', 5) on conflict (id) do update set quantity = quantity + @quantity',
    'delete from orders where id = 1 + @id',
    'delete from orders where id + 1 > 2 * @id',
    'delete from orders where @id between 1 and id',
    'delete from orders where "id" = @id',
    'delete from orders where id is distinct from 5 and @id > 0',
    'update orders set quantity = quantity + @quantity',
    'update orders set quantity = @id where id = 1',
    'update orders set id = 5, quantity = case when true then @id end',
    'merge into orders using (select 1 as n) s on orders.id in (0, @id) when matched then delete',
    'merge into orders using (select 1 as id, 5 as quantity) s using (id) when matched then update set quantity = orders.quantity + @quantity'
  ])('is not run: %s', async (sql) => {
    const before = await run('select * from orders order by id', 'reader')
    const events = await run(sql)
    expect(end(events).status).toBe('error')
    const [said] = errors(events)
    expect(said).toMatch(/^This was not run: in DuckDB @(\w+) is the absolute value of the column \1, and not a variable\.\nFor a variable, run SET VARIABLE \1 = \.\.\., and write getvariable\('\1'\) here\. If you do mean the absolute value, write abs\(\1\)\.\n\nLINE 1: /)
    expect(rowsOf(await run('select * from orders order by id', 'reader'))).toEqual(rowsOf(before))
  })

  it('is not run where a function has the name either, whether or not a column does', async () => {
    expect(end(await run('create table sales(sold date, year integer); insert into sales values (date \'2024-05-01\', 2024)')).status).toBe('ok')
    for (const table of ['sales', 'orders']) {
      const [said] = errors(await run(`delete from ${table} where year(sold) = @year`))
      expect(said).toMatch(/^This was not run: in DuckDB @year is the absolute value of a column year, and not a variable\./)
    }
    expect(await count('sales')).toBe(1)
  })

  it('goes for what an INSERT does to rows that are there, and not for those it adds', async () => {
    expect(end(await run('create table stock(id integer primary key, quantity integer); insert into stock values (1, 1)')).status).toBe('ok')
    const adding = 'insert into stock select id, @quantity from orders where quantity > 0 on conflict (id) do update set quantity = excluded.quantity'
    expect(errors(await run(adding))).toEqual([])
    expect(errors(await run('insert into stock values (1, 5) on conflict (id) do update set quantity = 0 where stock.quantity = @quantity'))[0]).toMatch(/^This was not run/)
    expect(await value('select quantity from stock where id = 1')).toBe(2)
  })

  it('keeps all of its batch from running, and not the batches before it', async () => {
    const events = await run("insert into orders values (4, 'Kiel', 1)\ngo\ninsert into orders values (5, 'Lund', 1);\n\nupdate orders set quantity = 0\nwhere id = @id;\ngo\ndelete from orders")
    expect(errors(events)[0]).toMatch(/\n\nLINE 6: where id = @id;\n {19}\^\^\^$/)
    expect(placeOf(events, 'This was not run')).toMatchObject({ place: { line: 6 } })
    expect(await count('orders')).toBe(4)
    expect(await value('select sum(quantity) from orders')).toBe('13')
  })

  it('has its own line where only a part of the script is run', async () => {
    const events = await run('select 1;\ndelete from orders where id = @id', 'tab', { pieces: [{ line: 1, script: 7 }, { line: 2, script: 11, column: 3 }] })
    expect(errors(events)[0]).toMatch(/^This was not run: [^]*\n\nLINE 11: /)
    expect(placeOf(events, 'This was not run')).toMatchObject({ place: { line: 11, column: 33 } })
    expect(rowsOf(events)).toEqual([])
    expect(await count('orders')).toBe(3)
  })

  it('runs written as the message says, or where no variable can be meant', async () => {
    const fine = [
      "set variable id = 1; delete from orders where id = getvariable('id') and quantity > 100",
      'delete from orders where id = abs(id) and quantity > 100',
      // The column is used nowhere else in these.
      'delete from orders where @id > 100',
      'delete from orders where @id > 100 and exists (select 1 as id from t2)',
      'update orders set city = city where @quantity > 100',
      'delete from orders where id = @ id and quantity > 100',
      'delete from orders where id = @"id" and quantity > 100',
      'delete from orders where id = @orders.id and quantity > 100',
      'delete from orders where id = @abs(id) and quantity > 100',
      "delete from orders where city = 'id = @id'",
      'delete from orders where id = 99 -- id = @id',
      'explain delete from orders where id = @id',
      "insert into t2 select id, city from orders where id = @id and city = 'x'"
    ]
    for (const sql of fine) expect(errors(await run(sql)), sql).toEqual([])
    expect(await count('orders')).toBe(3)
  })

  it('runs where the @ is the end of the operator of lists, or its value is an argument given by name', async () => {
    await run("create table kept(id integer, tags varchar[]); insert into kept values (1, ['x']), (2, ['y']); create table b(tags varchar[]); insert into b values (['x'])")
    const removed = await run('delete from kept where exists (select 1 from b where kept.tags <@tags)')
    expect(errors(removed)).toEqual([])
    expect(rowsOf(await run('select id from kept', 'reader'))).toEqual([[2]])
    await run('create macro addone(quantity) as quantity + 1')
    for (const given of ['quantity => @quantity', 'quantity => (@quantity)', 'quantity => coalesce(@quantity, 0)', 'quantity := @quantity']) {
      const events = await run(`update orders set id = addone(${given}) where city = 'Oslo'`)
      expect(errors(events), given).toEqual([])
      expect(hints(events), given).toEqual([])
      // Where the column is used by itself too it is no other than elsewhere.
      expect(errors(await run(`update orders set quantity = addone(${given}) where city = 'Oslo'`))[0], given).toMatch(/^This was not run/)
    }
    expect(rowsOf(await run("select id, quantity from orders where city = 'Oslo'"))).toEqual([[3, 2]])
  })

  it('is left to DuckDB where the @ is the end of an operator there is not, which stops it', async () => {
    for (const operator of ['=', '<', '<=', '>=', '<>', '!=', '==', '= -']) {
      const events = await run(`delete from orders where id ${operator}@id`)
      expect(errors(events)[0], operator).toMatch(/^(?:Catalog|Binder) Error: /)
    }
    expect(errors(await run('delete from orders where id =@id'))[0]).toContain("getvariable('id') reads it")
    expect(await count('orders')).toBe(3)
  })
})

describe('a hint on a statement that ran', () => {
  const variable = (name: string): string => `Hint: @${name} is the absolute value of ${name} in DuckDB, and not a variable. For a variable, write getvariable('${name}').`

  it('is on an @ that a column is compared with, at its place', async () => {
    const events = await run('select 1;\nselect * from orders\nwhere id = @id or quantity = @quantity and id = @id')
    expect(end(events).status).toBe('ok')
    expect(hints(events)).toEqual([`${variable('id')}\n${variable('quantity')}\n\nLINE 3: where id = @id or quantity = @quantity and id = @id\n                   ^^^`])
    expect(placeOf(events, 'Hint:')).toMatchObject({ place: { line: 3 } })
    expect(hints(await run('select * from orders where quantity > @id'))[0]).toContain(variable('id'))
  })

  it.each([
    ['id', 'select * from orders where id between 1 and @id'],
    ['id', 'select * from orders where id in (3, @id)'],
    ['id', 'select * from orders where id = (select @id)'],
    ['id', 'select * from orders where (id, quantity) = (@id, 2)'],
    ['id', 'select * from orders where coalesce(id, 0) = @id'],
    ['quantity', 'select * from orders where quantity = 1 + @quantity'],
    ['id', "insert into t2 select id, city from orders where id in (1, @id) and city = 'x'"],
    // Of another column it is told where the two are compared.
    ['id', 'select * from orders where quantity between 1 and @id'],
    ['id', 'select * from orders where quantity not in (3, 4, @id)'],
    ['id', 'select * from orders where quantity = (select @id)'],
    ['id', 'select * from orders where quantity = 1 + @id'],
    ['id', 'select * from orders where quantity is not distinct from 1 + @id'],
    ['id', 'update orders set quantity = @id'],
    ['id', 'update orders set quantity = quantity + @id']
  ])('is on @%s in %s', async (name, sql) => {
    const events = await run(sql)
    expect(errors(events)).toEqual([])
    expect(hints(events).map((text) => text.split('\n')[0])).toEqual([variable(name)])
  })

  it('is on an UPDATE or DELETE that names its table again, with nothing that ties the two', async () => {
    const [update] = hints(await run('update orders set quantity = 9 from orders o where o.id = 1'))
    expect(await value('select count(*) from orders where quantity = 9')).toBe('3')
    expect(update).toContain('write UPDATE orders AS o SET ... WHERE ..., without the FROM.\n\nLINE 1: ')
    expect(hints(await run('delete from orders using orders o where o.id = 1'))[0]).toContain('write DELETE FROM orders AS o WHERE ...')
    expect(await count('orders')).toBe(0)
  })

  it.each([
    ['main.orders', 'orders'],
    ['orders', 'main.orders'],
    ['memory.orders', 'orders'],
    ['memory.orders', 'main.orders'],
    ['memory.main.orders', 'ORDERS']
  ])('is on an UPDATE of %s that names it again as %s', async (target, again) => {
    const events = await run(`update ${target} set quantity = 9 from ${again} o where o.id = 1`)
    expect(errors(events)).toEqual([])
    expect(await value('select count(*) from memory.main.orders where quantity = 9')).toBe('3')
    expect(hints(events)[0]).toContain(`DuckDB takes ${again} in FROM for a second copy of the table`)
  })

  it('goes by the schema a window is in, and by its temporary tables, for whether two names are of one table', async () => {
    await run('create schema sales; create table sales.orders(id integer, quantity integer); insert into sales.orders values (1, 1)')
    const hinted = async (target: string, again: string): Promise<boolean> => {
      const events = await run(`update ${target} set quantity = 9 from ${again} o where o.id = 1`)
      expect(errors(events), `${target} from ${again}`).toEqual([])
      return hints(events).length > 0
    }
    expect(await hinted('sales.orders', 'orders')).toBe(false)
    await run('use sales')
    expect(await hinted('sales.orders', 'orders')).toBe(true)
    expect(await hinted('main.orders', 'orders')).toBe(false)
    await run('begin')
    expect(await hinted('orders', 'memory.sales.orders')).toBe(true)
    await run('commit; use main; create temporary table orders as from memory.main.orders')
    expect(await hinted('memory.main.orders', 'orders')).toBe(false)
    expect(await hinted('temp.orders', 'orders')).toBe(true)
  })

  it.each(['rollback', 'commit', 'BEGIN'])('is on a %s taken for a name, which was not run', async (word) => {
    const events = await run(`begin;\ndelete from orders\n${word}`)
    expect(hints(events)[0]).toMatch(new RegExp(`^Hint: ${word.toUpperCase()} was not run: [^\\n]+\\n\\nLINE 3: ${word}\\n`))
    expect(await session.openTransaction('tab')).toBe(true)
  })

  it.each([
    'select @(id) from orders',
    'select @id from orders',
    'select * from orders where @quantity = 5',
    'select * from orders where city = \'Oslo\' and @quantity = 5',
    'select city = \'Oslo\', @quantity from orders',
    'select * from orders where id between 1 and 2 and @quantity = 5',
    "select * from orders where city = '@id'",
    'update orders set quantity = o.quantity from orders o where o.id = orders.id + 1',
    'update orders as o set quantity = 9 where o.id = 1',
    'with orders as (select 1 as id) update main.orders set quantity = 9 from orders o where o.id = 1',
    "select ['a'] as tags, ['a', 'b'] as ids where tags <@ids",
    'update orders set quantity = 9 from t2 where t2.id = orders.id',
    'delete from orders using t2 where t2.id = orders.id',
    'begin; select 1; rollback;',
    'select id as rollback from orders',
    'select id rollback from orders',
    "select 'x\nrollback'",
    'select id from orders -- it ends in\n-- rollback'
  ])('is not on %s', async (sql) => {
    const events = await run(sql)
    expect(errors(events)).toEqual([])
    expect(hints(events)).toEqual([])
  })
})

describe('the file a COPY writes', () => {
  it('has its whole path said where the statement has only a part of it', async () => {
    const dir = mkdtempSync(join(process.cwd(), 'out-of-copy-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
    const part = pathInSql(relative(process.cwd(), join(dir, 'a.csv')))
    expect(messages(await run(`copy orders to '${part}'`), 'info')).toContain(`Written to ${resolve(dir, 'a.csv')}`)
    expect(texts(await run(`copy (select * from orders where city <> 'to') to '${part}' (header)`))).toContain(`Written to ${resolve(dir, 'a.csv')}`)
  })

  it('is not said again where the statement has it whole, nor for a file that is read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-copy-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
    const path = quoted(join(dir, 'a.csv'))
    const events = await run(`copy orders to ${path}; copy orders from ${path}`)
    expect(errors(events)).toEqual([])
    expect(texts(events).filter((text) => text.startsWith('Written to'))).toEqual([])
  })
})

describe('an EXPLAIN', () => {
  const drawn = (events: RunEvent[]): string[] => events.flatMap((event) => (event.type === 'message' && event.drawn ? [event.text] : []))

  it('has its plan in Messages as it is drawn, with one line on the keys that show plans', async () => {
    const events = await run('explain select city from orders; explain analyze select 1')
    const plans = drawn(events)
    expect(plans).toHaveLength(2)
    expect(plans[0].split('\n').length).toBeGreaterThan(3)
    expect(plans[0]).toBe(String(rowsOf(events)[0][1]).trimEnd())
    const keys = texts(events).filter((text) => text.includes(ESTIMATE_KEY) && text.includes(ACTUAL_PLAN_KEY))
    expect(keys).toHaveLength(1)
    expect(events.filter((event) => event.type === 'resultStart').map(({ explained }) => explained)).toEqual([true, true])
  })

  it('has none there in a form for other programs', async () => {
    const events = await run('explain (format json) select 1')
    expect(errors(events)).toEqual([])
    expect(drawn(events)).toEqual([])
    expect(events.find((event) => event.type === 'resultStart')).not.toHaveProperty('explained')
  })
})

it('tells the page whether a query window has variables', async () => {
  expect(end(await run('select 1'))).not.toHaveProperty('variables')
  expect(end(await run('set variable n = 1; set threads = 2')).variables).toBe(true)
  expect(end(await run('select 1', 'other'))).not.toHaveProperty('variables')
  expect(end(await run('select 1')).variables).toBe(true)
  expect(end(await run('reset variable N'))).not.toHaveProperty('variables')
})
