// Triggers, which DuckDB's COPY FROM DATABASE leaves out, made again in the copy, and written into scripts for another place.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { onTable, triggerParts, withoutDatabase } from '../src/engine/triggers'
import { end, errors, inSession, rowsOf } from './helpers/engineSession'

let session: EngineSession
const { run, value } = inSession(() => session)
beforeEach(async () => void (session = await EngineSession.open(':memory:')))
afterEach(() => session.close())

const made = async (sql: string): Promise<void> => {
  const events = await run(sql)
  expect(errors(events)).toEqual([])
  expect(end(events).status).toBe('ok')
}

describe('the CREATE statement of a trigger', () => {
  it('has the table it is on as it is given, whatever it was typed as', () => {
    const rest = ' FOR EACH STATEMENT INSERT INTO log SELECT 1 FROM t JOIN u ON t.a = u.a;'
    for (const typed of ['o', 'sales.o', 'memory."sales".O', '"on"."o"']) {
      expect(onTable(`CREATE TRIGGER x AFTER INSERT ON ${typed}${rest}`, 'sales.o')).toBe(`CREATE TRIGGER x AFTER INSERT ON sales.o${rest}`)
    }
    expect(onTable(`CREATE TRIGGER "on" AFTER UPDATE OF "on" ON o${rest}`, 'p')).toBe(`CREATE TRIGGER "on" AFTER UPDATE OF "on" ON p${rest}`)
  })

  it('loses the name of its own database, but not a text or an alias that is the same', () => {
    expect(withoutDatabase('INSERT INTO memory.main.log SELECT \'memory.x\' FROM MEMORY.u', 'memory')).toBe('INSERT INTO main.log SELECT \'memory.x\' FROM u')
    const alias = 'INSERT INTO memory.main.log SELECT memory.a FROM u AS memory'
    expect(withoutDatabase(alias, 'memory')).toBe(alias)
    expect(withoutDatabase('INSERT INTO sales.memory.log SELECT 1', 'memory')).toBe('INSERT INTO sales.memory.log SELECT 1')
  })

  it('keeps a database before a schema that has the name of one, and is given it where it had none', () => {
    const around = { databases: ['memory', 'sales'], tables: [{ schema: 'sales', name: 'log' }, { schema: 'main', name: 'other' }], written: 'sales' }
    const into = (name: string, database = 'memory'): string => withoutDatabase(`INSERT INTO ${name} SELECT 1`, database, around)
    expect(into('memory.sales.log')).toBe('INSERT INTO sales.sales.log SELECT 1')
    expect(into('sales.log')).toBe('INSERT INTO sales.sales.log SELECT 1')
    expect(into('sales.sales.log', 'sales')).toBe('INSERT INTO sales.sales.log SELECT 1')
    expect(into('sales.log', 'sales')).toBe('INSERT INTO sales.sales.log SELECT 1')
    expect(into('sales.other', 'sales')).toBe('INSERT INTO other SELECT 1')
    expect(into('memory.main.other')).toBe('INSERT INTO main.other SELECT 1')
    const alias = 'INSERT INTO other SELECT 1, sales.log FROM u AS sales'
    expect(withoutDatabase(alias, 'memory', around)).toBe(alias)
  })

  it('is parted where what it does begins', () => {
    expect(triggerParts('CREATE TRIGGER x AFTER INSERT ON o FOR EACH ROW INSERT INTO log SELECT 1')).toEqual([
      'CREATE TRIGGER x AFTER INSERT ON o FOR EACH ROW',
      'INSERT INTO log SELECT 1'
    ])
  })
})

describe('the triggers of a copied database', () => {
  it('are made again after the rows are there, so that they fire on new rows only', async () => {
    await made(
      `create schema sales; create table main.log(what varchar); create table sales.log(what varchar); create table sales.gone(what varchar);
       create table orders(id int); create table sales.o(id int); insert into orders values (1);
       create trigger one after insert on orders for each statement insert into memory.main.log select 'one';
       create trigger "Two" after insert on memory.sales.o for each statement insert into sales.log select 'two';`
    )
    // The table this one is on is only found from the schema it was made in, and what it writes to is too.
    await made('use memory.sales; create trigger three after delete on o for each statement insert into gone select \'three\'')
    await made("use memory.main; attach ':memory:' as file; copy from database memory to file")
    expect(await value("select count(*) from duckdb_triggers() where database_name = 'file'")).toBe('0')
    expect(await session.copyTriggers('memory', 'file')).toEqual([])
    expect(await value('select count(*) from file.main.log')).toBe('0')
    await made('use file.main; insert into orders values (2); insert into sales.o values (3); use file.sales; delete from o')
    expect(rowsOf(await run('select what from file.main.log'))).toEqual([['one']])
    expect(rowsOf(await run('select what from file.sales.log'))).toEqual([['two']])
    expect(rowsOf(await run('select what from file.sales.gone'))).toEqual([['three']])
    expect(await value('select count(*) from memory.main.log')).toBe('0')
  })

  it('are made in a copy that has the name of a schema, whether they name their database or not', async () => {
    await made(
      `create schema sales; create table sales.t(i int); create table sales.log(i int);
       create trigger one after insert on sales.t for each statement insert into memory.sales.log select 1;
       create trigger two after insert on sales.t for each statement insert into sales.log select 2;
       attach ':memory:' as sales; copy from database memory to sales`
    )
    expect(await session.copyTriggers('memory', 'sales')).toEqual([])
    await made('insert into sales.sales.t values (0)')
    expect(rowsOf(await run('select i from sales.sales.log order by i'))).toEqual([[1], [2]])
    expect(await value('select count(*) from memory.sales.log')).toBe('0')
  })

  it('are told of where DuckDB would not make them, and the others are made', async () => {
    await made(
      `create table orders(id int); create table others(id int); create table log(id int);
       create trigger bad after insert on orders for each statement insert into log select 1;
       create trigger good after delete on orders for each statement insert into others select 1;`
    )
    await made("attach ':memory:' as file; create table file.main.orders(id int); create table file.main.others(id int)")
    const lost = await session.copyTriggers('memory', 'file')
    expect(lost).toEqual([{ name: 'bad', table: 'main.orders', why: expect.stringContaining('log') }])
    expect(await value("select string_agg(trigger_name) from duckdb_triggers() where database_name = 'file'")).toBe('good')
  })
})

describe('Script as CREATE of a table', () => {
  it('has its triggers after its indexes, and makes them all again', async () => {
    await made(
      `create schema sales; create table sales.log(id int); create table sales.o(id int); create index by_id on sales.o(id);
       create trigger t after update on sales.o referencing new table as n for each statement insert into sales.log select id from n;`
    )
    const sql = await session.script({ action: 'create', database: 'memory', schema: 'sales', name: 'o' })
    expect(sql).toContain('CREATE INDEX by_id ON sales.o(id);\n\nCREATE TRIGGER t AFTER UPDATE ON sales.o REFERENCING NEW TABLE AS n FOR EACH STATEMENT\n')
    await made('drop table sales.o')
    await made(sql)
    expect(await session.script({ action: 'create', database: 'memory', schema: 'sales', name: 'o' })).toBe(sql)
  })
})
