/** What is listed of tables beyond their columns' names and types, and of the schemas and sequences beside them. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { CatalogDatabase, CatalogObject } from '../src/shared/protocol'
import { errors, inSession } from './helpers/engineSession'

let session: EngineSession
const { run } = inSession(() => session)
const made = async (sql: string): Promise<void> => expect(errors(await run(sql))).toEqual([])
const database = async (name = 'memory'): Promise<CatalogDatabase> => (await session.catalog()).find((each) => each.name === name)!
const object = async (name: string, of?: string): Promise<CatalogObject> => (await database(of)).objects.find((each) => each.name === name)!

beforeEach(async () => {
  session = await EngineSession.open(':memory:')
})
afterEach(() => session.close())

describe('the catalog', () => {
  it('says which columns are in a key, which table a foreign key is to, and which are generated', async () => {
    await made(
      'create schema sales; create table sales.customer(id int primary key, a int, b int, unique(a, b)); ' +
        'create table sales.orders(id int, line int, customer int references sales.customer(id), a int, b int, ' +
        'boss int, amount double, tax double generated always as (amount * 0.1), primary key(id, line), ' +
        'foreign key(a, b) references sales.customer(a, b), unique(id), foreign key(boss) references sales.orders(id))'
    )
    const customer = [{ schema: 'sales', name: 'customer' }]
    expect((await object('orders')).columns).toEqual([
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true, unique: true },
      { name: 'line', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'customer', type: 'INTEGER', nullable: true, references: customer },
      { name: 'a', type: 'INTEGER', nullable: true, references: customer },
      { name: 'b', type: 'INTEGER', nullable: true, references: customer },
      { name: 'boss', type: 'INTEGER', nullable: true, references: [{ schema: 'sales', name: 'orders' }] },
      { name: 'amount', type: 'DOUBLE', nullable: true },
      { name: 'tax', type: 'DOUBLE', nullable: true, generated: true }
    ])
  })

  it('finds the columns and the table of a key in whatever case the key has them', async () => {
    await made(
      'create table Parent(ID int, Nm varchar, primary key(id)); ' +
        'create table child(Pid int, Other int references PARENT(id), foreign key(pid) references parent(iD))'
    )
    const references = [{ schema: 'main', name: 'Parent' }]
    expect((await object('Parent')).columns[0]).toEqual({ name: 'ID', type: 'INTEGER', nullable: false, primaryKey: true })
    expect((await object('child')).columns).toEqual([
      { name: 'Pid', type: 'INTEGER', nullable: true, references },
      { name: 'Other', type: 'INTEGER', nullable: true, references }
    ])
  })

  it('has the indexes of a table, with what they are on, and not those of its keys', async () => {
    await made(
      'create table t(id int primary key, "full name" varchar, amount int); create index by_name on t("full name", id); ' +
        'create unique index by_more on t((amount + 1)); create table plain(a int)'
    )
    expect((await object('t')).indexes).toEqual([
      { name: 'by_more', unique: true, on: ['(amount + 1)'] },
      { name: 'by_name', unique: false, on: ['"full name"', 'id'] }
    ])
    expect(await object('plain')).not.toHaveProperty('indexes')
  })

  it('has the default, the checks and the unique constraints of a column', async () => {
    await made(
      "create table t(a int default 5 check (a > 0), code varchar unique, b int default (1 + 1), c int check (c between 1 and 9), " +
        'g int generated always as (a + 1), unique(a, b), check((a < b) and (b < c)))'
    )
    const pair = 'UNIQUE (a, b)'
    const all = 'CHECK ((a < b) AND (b < c))'
    expect((await object('t')).columns.map(({ type: _type, nullable: _nullable, ...rest }) => rest)).toEqual([
      { name: 'a', default: '5', constraints: ['CHECK (a > 0)', pair, all] },
      { name: 'code', unique: true },
      { name: 'b', default: '(1 + 1)', constraints: [pair, all] },
      { name: 'c', constraints: ['CHECK (c BETWEEN 1 AND 9)', all] },
      { name: 'g', generated: true }
    ])
  })

  it('has the triggers of a table, each with when it fires', async () => {
    await made(
      'create schema sales; create table t(a int, b int); create table sales.t(a int); create table log(a int);' +
        'create trigger "On Insert" after insert on t for each statement insert into log select 1;' +
        'create trigger changed after update of a, b on t for each statement insert into log select 2;' +
        'create trigger gone after delete on sales.t for each statement insert into log select 3'
    )
    const triggers = async (schema: string): Promise<unknown> =>
      (await database()).objects.find((each) => each.schema === schema && each.name === 't')?.triggers?.map(({ name, when }) => [name, when])
    expect(await triggers('main')).toEqual([
      ['changed', 'AFTER UPDATE OF a, b'],
      ['On Insert', 'AFTER INSERT']
    ])
    expect(await triggers('sales')).toEqual([['gone', 'AFTER DELETE']])
    expect(await object('log')).not.toHaveProperty('triggers')
  })

  it('has the types that were made, with what each is made of', async () => {
    const many = Array.from({ length: 200 }, (_each, index) => `'value ${index}'`).join(', ')
    await made(
      `create schema sales; create type mood as enum('sad', 'it''s ok'); create type sales."a pair" as struct(m mood, n int); create type many as enum(${many}); ` +
        "comment on type mood is 'how it is'; attach ':memory:' as other; create type other.id as uuid"
    )
    const { types } = await database()
    expect(types!.map(({ schema, name }) => `${schema}.${name}`)).toEqual(['main.many', 'main.mood', 'sales.a pair'])
    expect(types![1]).toEqual({ schema: 'main', name: 'mood', definition: "ENUM('sad', 'it''s ok')", comment: 'how it is' })
    expect(types![2].definition).toBe("STRUCT(m ENUM('sad', 'it''s ok'), n INTEGER)")
    expect(types![0].definition).toMatch(/^ENUM\('value 0', .{280,}…$/)
    expect((await database('other')).types).toEqual([{ schema: 'main', name: 'id', definition: 'UUID' }])
  })

  it('says where a sequence starts and how it goes on', async () => {
    await made('create sequence s start 100 increment by -5 minvalue -1000 maxvalue 1000; select nextval(\'s\')')
    expect((await database()).sequences).toEqual([{ schema: 'main', name: 's', start: '100', increment: '-5' }])
  })

  it('has what COMMENT ON says', async () => {
    await made(
      "create table t(a int); create view v as select a from t; create macro m(x) as x; create sequence s; create index i on t(a); " +
        "comment on table t is 'a table'; comment on column t.a is 'a column'; comment on view v is 'a view'; " +
        "comment on macro m is 'a macro'; comment on sequence s is 'a sequence'; comment on index i is 'an index'"
    )
    const { macros, sequences } = await database()
    expect(await object('t')).toMatchObject({ comment: 'a table', columns: [{ comment: 'a column' }], indexes: [{ comment: 'an index' }] })
    expect((await object('v')).comment).toBe('a view')
    expect(macros[0].comment).toBe('a macro')
    expect(sequences).toEqual([{ schema: 'main', name: 's', start: '1', increment: '1', comment: 'a sequence' }])
  })

  it('lists schemas with nothing in them, and sequences, each in its own database', async () => {
    await made("attach ':memory:' as other; create schema other.fresh; create sequence other.fresh.numbers; create schema mine; create temp sequence passing")
    expect(await database()).toMatchObject({ schemas: ['mine'] })
    expect(await database()).not.toHaveProperty('sequences')
    expect(await database('other')).toMatchObject({ schemas: ['fresh'], sequences: [{ schema: 'fresh', name: 'numbers' }] })
  })

  it('has everything by name whatever the case, as DuckDB compares names, and columns as they were made', async () => {
    const names = ['"Customer"', 'address', '"Zone"', 'orders']
    await made(
      ['b_schema', '"Sales Data"', 'crm'].map((schema) => `create schema ${schema}; create table ${schema}.t(i int);`).join('') +
        names.map((name) => `create table ${name}("Z" int, a int, "B" int); create view ${name.replace(/\w+/, 'v_$&')} as select 1 as x;`).join('') +
        names.map((name) => `create macro ${name}(x) as x; create sequence ${name.replace(/\w+/, 's_$&')};`).join('') +
        names.map((name) => `create index ${name.replace(/\w+/, 'i_$&')} on address(a);`).join('')
    )
    const { objects, macros, sequences, schemas } = await database()
    const listed = (kind: string): string[] => objects.filter((each) => each.kind === kind).map(({ schema, name }) => (schema === 'main' ? name : `${schema}.${name}`))
    const sorted = ['address', 'Customer', 'orders', 'Zone']
    expect(schemas).toEqual(['b_schema', 'crm', 'Sales Data'])
    expect(listed('table')).toEqual(['b_schema.t', 'crm.t', ...sorted, 'Sales Data.t'])
    expect(listed('view')).toEqual(['v_address', 'v_Customer', 'v_orders', 'v_Zone'])
    expect(macros.map(({ name }) => name)).toEqual(sorted)
    expect(sequences!.map(({ name }) => name)).toEqual(['s_address', 's_Customer', 's_orders', 's_Zone'])
    const address = await object('address')
    expect(address.indexes!.map(({ name }) => name)).toEqual(['i_address', 'i_Customer', 'i_orders', 'i_Zone'])
    expect(address.columns.map(({ name }) => name)).toEqual(['Z', 'a', 'B'])
  })

  it('has the keys of a table of the same name in each database', async () => {
    await made("attach ':memory:' as other; create table t(a int primary key, b int); create table other.t(a int, b int primary key)")
    const keys = async (of: string): Promise<string[]> => (await object('t', of)).columns.filter((column) => column.primaryKey).map(({ name }) => name)
    expect(await keys('memory')).toEqual(['a'])
    expect(await keys('other')).toEqual(['b'])
  })
})
