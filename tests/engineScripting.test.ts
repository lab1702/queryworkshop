import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { splitBatches } from '../src/shared/batches'
import type { RunEvent } from '../src/shared/protocol'

let session: EngineSession

async function run(sql: string, tabId = 'tab', database?: string): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId: crypto.randomUUID(), sql, database }, (event) => events.push(event))
  return events
}

const status = (events: RunEvent[]): string => (events.at(-1) as Extract<RunEvent, { type: 'runEnd' }>).status
const rows = (events: RunEvent[]): unknown[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
const create = (database: string, schema: string, name: string): Promise<string> =>
  session.script({ action: 'create', database, schema, name })

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
  // A schema called as a database is: DuckDB's own "other.name" could then mean either.
  const setup = await run(`
    attach ':memory:' as other;
    create schema other.other;
    create table other.other.t(i integer);
    create index by_i on other.other.t(i);
    create view other.other.vv as select 1 as x;
    create view other.other."v v" (a, b) as select 1, 2;
    create schema memory.other;
    create view memory.other.mv as select 3 as x;
    create schema other.plain;
    create view other.plain.pv as select 4 as x;
  `)
  expect(status(setup)).toBe('ok')
})

afterAll(() => session.close())

describe('CREATE script for an object in a schema named like an attached database', () => {
  it('names the database of a view too, so that the script runs', async () => {
    const sql = await create('other', 'other', 'vv')
    expect(sql).toBe('CREATE VIEW other.other.vv AS\nSELECT 1 AS x;')
    expect(status(await run('drop view other.other.vv'))).toBe('ok')
    // In a window on that database, where "other.vv" alone is refused as ambiguous.
    expect(status(await run(sql, 'there', 'other'))).toBe('ok')
    expect(rows(await run('select x from other.other.vv'))).toEqual([[1]])
  })

  it('does so for a view with a quoted name and a list of column names', async () => {
    const sql = await create('other', 'other', 'v v')
    expect(sql.startsWith('CREATE VIEW other.other."v v"(a, b) AS')).toBe(true)
    expect(status(await run('drop view other.other."v v"'))).toBe('ok')
    expect(status(await run(sql, 'there', 'other'))).toBe('ok')
    expect(rows(await run('select a, b from other.other."v v"'))).toEqual([[1, 2]])
  })

  it('puts a view back in its own database, not in the one of that name', async () => {
    const sql = await create('memory', 'other', 'mv')
    expect(sql.startsWith('CREATE VIEW memory.other.mv AS')).toBe(true)
    expect(status(await run('drop view memory.other.mv'))).toBe('ok')
    expect(status(await run(sql))).toBe('ok')
    expect(rows(await run('select x from memory.other.mv'))).toEqual([[3]])
  })

  it('still does so for a table and its indexes', async () => {
    expect(await create('other', 'other', 't')).toBe('CREATE TABLE other.other.t(i INTEGER);\n\nCREATE INDEX by_i ON other.other.t(i);')
  })

  it('leaves a view alone whose schema no database is named like', async () => {
    expect((await create('other', 'plain', 'pv')).startsWith('CREATE VIEW plain.pv AS')).toBe(true)
  })
})

describe('the comments of an object in its CREATE script', () => {
  /** What is said of everything in a database, as Object Explorer has it. */
  const said = async (database: string): Promise<unknown> => {
    const { objects, macros } = (await session.catalog()).find((each) => each.name === database)!
    return {
      objects: objects.map(({ name, comment, columns, indexes = [] }) => [name, comment, columns.map((column) => column.comment), indexes.map((index) => index.comment)]),
      macros: macros.map(({ name, comment }) => [name, comment])
    }
  }
  const text = "'it''s\nGO\n-- \"kept\"; /*'"

  it('are set again in another database, where the script runs as it is', async () => {
    const setup = await run(`
      attach ':memory:' as origin; attach ':memory:' as copy; attach ':memory:' as "t 1"; attach ':memory:' as plain_name;
      create schema origin."a b"; create schema copy."a b";
      create table origin.main."t 1"(id integer primary key, "it's" varchar, go integer, twice integer generated always as (id * 2), quiet integer);
      create index "by it" on origin.main."t 1"("it's"); create index by_go on origin.main."t 1"(go);
      comment on table origin.main."t 1" is ${text}; comment on column origin.main."t 1"."it's" is ${text};
      comment on column origin.main."t 1".go is 'go'; comment on column origin.main."t 1".twice is 'worked out';
      comment on index origin.main."by it" is ${text};
      create table origin.main.plain_name(id integer); comment on column origin.main.plain_name.id is 'a column';
      create table origin."a b".t(i integer); create index i on origin."a b".t(i);
      comment on table origin."a b".t is 'in a schema'; comment on column origin."a b".t.i is 'its column'; comment on index origin."a b".i is 'its index';
      create view origin."a b".v as select 1 as x, 2 as x; comment on view origin."a b".v is ${text}; comment on column origin."a b".v.x is 'the first';
      create macro origin.main.m(a) as a; comment on macro origin.main.m is ${text};
      create macro origin."a b".rows_of() as table select 1 as one; comment on macro table origin."a b".rows_of is 'rows';
    `)
    expect(status(setup)).toBe('ok')
    const scripts = [
      await create('origin', 'main', 't 1'),
      await create('origin', 'main', 'plain_name'),
      await create('origin', 'a b', 't'),
      await create('origin', 'a b', 'v'),
      await session.scriptMacro({ action: 'create', database: 'origin', schema: 'main', name: 'm', table: false }),
      await session.scriptMacro({ action: 'create', database: 'origin', schema: 'a b', name: 'rows_of', table: true })
    ]
    for (const sql of scripts) {
      // A line GO in a comment does not end the batch.
      expect(splitBatches(sql)).toHaveLength(1)
      expect(status(await run(sql, 'copying', 'copy')), sql).toBe('ok')
    }
    expect(JSON.stringify(await said('origin'))).toContain('worked out')
    expect(await said('copy')).toEqual(await said('origin'))
  })

  it('come after its indexes, and there are none for what nothing is said of', async () => {
    await run("create table noted(i integer); create index on_i on noted(i); comment on table noted is 'hello'; comment on column noted.i is 'where'")
    expect(await create('memory', 'main', 'noted')).toBe(
      "CREATE TABLE noted(i INTEGER);\n\nCREATE INDEX on_i ON noted(i);\n\nCOMMENT ON TABLE noted IS 'hello';\nCOMMENT ON COLUMN noted.i IS 'where';"
    )
    await run('create table silent(i integer)')
    expect(await create('memory', 'main', 'silent')).toBe('CREATE TABLE silent(i INTEGER);')
  })

  it('name the database where the CREATE does', async () => {
    await run("create table other.other.noted(i integer); comment on table other.other.noted is 'hello'; comment on column other.other.noted.i is 'where'")
    const sql = await create('other', 'other', 'noted')
    expect(sql.match(/COMMENT ON .*/g)).toEqual([
      "COMMENT ON TABLE other.other.noted IS 'hello';",
      "COMMENT ON COLUMN other.other.noted.i IS 'where';"
    ])
    expect(status(await run('drop table other.other.noted'))).toBe('ok')
    expect(status(await run(sql))).toBe('ok')
  })
})
