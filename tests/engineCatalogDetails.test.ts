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
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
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
    expect(sequences).toEqual([{ schema: 'main', name: 's', comment: 'a sequence' }])
  })

  it('lists schemas with nothing in them, and sequences, each in its own database', async () => {
    await made("attach ':memory:' as other; create schema other.fresh; create sequence other.fresh.numbers; create schema mine; create temp sequence passing")
    expect(await database()).toMatchObject({ schemas: ['mine'] })
    expect(await database()).not.toHaveProperty('sequences')
    expect(await database('other')).toMatchObject({ schemas: ['fresh'], sequences: [{ schema: 'fresh', name: 'numbers' }] })
  })

  it('has the keys of a table of the same name in each database', async () => {
    await made("attach ':memory:' as other; create table t(a int primary key, b int); create table other.t(a int, b int primary key)")
    const keys = async (of: string): Promise<string[]> => (await object('t', of)).columns.filter((column) => column.primaryKey).map(({ name }) => name)
    expect(await keys('memory')).toEqual(['a'])
    expect(await keys('other')).toEqual(['b'])
  })
})
