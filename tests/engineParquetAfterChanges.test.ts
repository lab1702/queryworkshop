/** Saving as Parquet runs the query again: it is refused once something the query depended on has changed. */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { CellValue, ResultSource, RunEvent } from '../src/shared/protocol'
import { end, errors, inSession, profiled, rowsOf, sourcesOf, pathInSql as sql, texts } from './helpers/engineSession'

let dir: string
let session: EngineSession
let runCounter = 0
const { run } = inSession(() => session)

const save = (source: ResultSource, name: string, tabId = 'tab'): ReturnType<EngineSession['exportParquet']> =>
  session.exportParquet({
    tabId,
    runId: `export-${++runCounter}`,
    source,
    path: join(dir, name),
    part: join(dir, `${name}.part`),
    database: 'memory'
  })
const parquets = (): string[] => readdirSync(dir).filter((name) => name.includes('parquet'))

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-parquet-after-changes-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('saving a result as Parquet after the time zone has changed', () => {
  const query =
    "select timestamptz '2024-01-01 00:00:00' as t, (timestamptz '2024-07-01 02:00:00+00')::date as d, " +
    "strftime(timestamptz '2024-07-01 02:00:00+00', '%H') as h"

  it('is refused, rather than save other instants, dates and hours than the grid shows', async () => {
    const events = await run(`set timezone = 'America/New_York'; ${query}`)
    expect(end(events).status).toBe('ok')
    const [source] = sourcesOf(events)
    expect(source).toMatchObject({ context: 'memory.main', timeZone: 'America/New_York' })
    expect(end(await run("set timezone = 'Asia/Tokyo'")).status).toBe('ok')
    await expect(save(source!, 'zoned.parquet')).rejects.toThrow(/time zone America\/New_York.*now in Asia\/Tokyo/)
    expect(readdirSync(dir).filter((name) => name.includes('parquet'))).toEqual([])
    // Back in the zone it ran in, it is saved.
    await run("set timezone = 'America/New_York'")
    expect(await save(source!, 'zoned.parquet')).toEqual({ rows: 1, cancelled: false })
  })

  it('records the zone a later SET in the same script changed to', async () => {
    const events = await run(`select 1 as a; set timezone = 'Asia/Tokyo'; select 2 as b`)
    expect(texts(events).some((text) => /error/i.test(text))).toBe(false)
    const [first, second] = sourcesOf(events)
    expect(second?.timeZone).toBe('Asia/Tokyo')
    expect(first?.timeZone).not.toBe('Asia/Tokyo')
  })
})

describe('saving as Parquet after a temporary object took the name of what the query read', () => {
  const rowsIn = async (name: string): Promise<CellValue[][]> =>
    rowsOf(await run(`select * from read_parquet('${sql(join(dir, name))}') order by all`, 'reader'))

  it('is refused for a temporary table made after it', async () => {
    const events = await run('create table sales as select range as id from range(5); select * from sales')
    expect(end(events).status).toBe('ok')
    const [source] = sourcesOf(events)
    expect(source).toBeDefined()
    expect(end(await run('create temp table sales as select 999 as id')).status).toBe('ok')
    await expect(save(source!, 'sales.parquet')).rejects.toThrow(/temporary tables, views or macros.*Run the query again/)
    expect(parquets()).toEqual([])
    // With the temporary one gone, the query reads what it read before, and is saved.
    expect(end(await run('drop table temp.main.sales')).status).toBe('ok')
    expect(await save(source!, 'sales.parquet')).toEqual({ rows: 5, cancelled: false })
    expect(await rowsIn('sales.parquet')).toEqual([['0'], ['1'], ['2'], ['3'], ['4']])
  })

  it('is refused for a temporary view made after it, and for a temporary table the query read that is gone', async () => {
    const made = await run('create table sales as select range as id from range(5); create temp table sales as select 999 as id')
    expect(end(made).status).toBe('ok')
    const events = await run('select * from sales')
    expect(rowsOf(events)).toEqual([[999]])
    const [source] = sourcesOf(events)
    expect(end(await run('drop table temp.main.sales')).status).toBe('ok')
    await expect(save(source!, 'gone.parquet')).rejects.toThrow(/temporary tables, views or macros/)

    const again = await run('select * from sales')
    const [fresh] = sourcesOf(again)
    expect(end(await run('create temp view sales as select 7 as id')).status).toBe('ok')
    await expect(save(fresh!, 'view.parquet')).rejects.toThrow(/temporary tables, views or macros/)
    expect(parquets()).toEqual([])
  })

  it('is refused for a temporary macro made after it, also one undone by a ROLLBACK', async () => {
    const events = await run('create table sales as select range as id from range(5); select max(id) as top from sales')
    const [source] = sourcesOf(events)
    expect(end(await run("create temp macro max(a) as 'temporary macro'")).status).toBe('ok')
    await expect(save(source!, 'macro.parquet')).rejects.toThrow(/temporary tables, views or macros/)
    expect(end(await run('drop macro temp.main.max')).status).toBe('ok')
    expect(await save(source!, 'macro.parquet')).toEqual({ rows: 1, cancelled: false })

    // A query that read a temporary macro made in a transaction, which a ROLLBACK then took away.
    const inside = await run("begin; create temp macro max(a) as 'temporary macro'; select max(id) as top from sales")
    expect(rowsOf(inside)[0]).toEqual(['temporary macro'])
    const [undone] = sourcesOf(inside)
    expect(end(await run('rollback')).status).toBe('ok')
    await expect(save(undone!, 'undone.parquet')).rejects.toThrow(/temporary tables, views or macros/)
  })

  it('is not refused for temporary objects that were there already when the query ran', async () => {
    const made = await run(
      "create table sales as select range as id from range(5); create temp table extra as select 1 as x; create temp macro twice(a) as a * 2"
    )
    expect(end(made).status).toBe('ok')
    const events = await run('select twice(id) as id from sales')
    const [source] = sourcesOf(events)
    expect(end(await run('insert into sales values (5)')).status).toBe('ok')
    expect(await save(source!, 'kept.parquet')).toEqual({ rows: 6, cancelled: false })
    // The protocol names what the engine recorded of them, so a source made again from the
    // fields it names keeps it, and is saved as well.
    const { sql: query, context, timeZone, temporary } = source!
    expect(temporary).toEqual(expect.any(String))
    expect(await save({ sql: query, context, timeZone, temporary }, 'again.parquet')).toEqual({ rows: 6, cancelled: false })
  })

  it('writes no profile of its own for the temporary objects it looks up', async () => {
    const path = join(dir, 'mine.json')
    expect(end(await run(`set enable_profiling = 'json'; set profiling_output = '${sql(path)}'`)).status).toBe('ok')
    expect(end(await run('create temp macro twice(a) as a * 2; select 42 as marker')).status).toBe('ok')
    expect(profiled(path)).toMatch(/select 42 as marker/)
    expect(end(await run('select 43 as marker')).status).toBe('ok')
    expect(profiled(path)).toMatch(/select 43 as marker/)
  })
})

describe('the temporary macros looked up for a query that may be saved as Parquet', () => {
  /** Counts the lookups of the macros on the tab's connection, which list all of DuckDB's own functions. */
  function countLookups(): () => number {
    const { tabs } = session as unknown as {
      tabs: Map<string, { connection: { runAndReadAll: (sql: string) => Promise<unknown> } }>
    }
    const { connection } = tabs.get('tab')!
    const real = connection.runAndReadAll.bind(connection)
    let lookups = 0
    connection.runAndReadAll = (text: string) => {
      if (/duckdb_functions\(\)/.test(text)) lookups++
      return real(text)
    }
    return () => lookups
  }

  it('are looked up again after a statement that may change them, and not after a CREATE TABLE and the like', async () => {
    // Looked up once already, for this first query.
    expect(end(await run('select 1')).status).toBe('ok')
    const lookups = countLookups()
    const ran = async (script: string): Promise<number> => {
      expect(end(await run(script)).status).toBe('ok')
      return lookups()
    }
    // Statements of the type a CREATE MACRO has, and of a DROP MACRO's, that are of other objects.
    expect(await ran('create table t as select 1 as a; select * from t')).toBe(0)
    expect(await ran('create or replace temp view v as select 1 as a; select * from v')).toBe(0)
    expect(await ran('create temporary table tt (a int); create unique index i on tt (a); select 1')).toBe(0)
    expect(await ran('create schema s; create sequence q; alter table t add column b int; select 1')).toBe(0)
    expect(await ran('drop view v; drop table if exists t; drop sequence q; insert into tt values (1); select 1')).toBe(0)
    expect(await ran('begin; select 1')).toBe(0)
    expect(await ran('explain select 1; commit; select 1')).toBe(1)
    // Those that may change a temporary macro, written with comments between the words too.
    expect(await ran('-- a macro\ncreate /* of this window */ temp macro twice(a) as a * 2; select twice(2)')).toBe(2)
    expect(await ran('create or replace temporary function thrice(a) as a * 3; select 1')).toBe(3)
    expect(await ran('drop macro twice; select 1')).toBe(4)
    expect(await ran('create or replace temp macro once(a) as a; select 1')).toBe(5)
    expect(await ran('drop function temp.main.once; select 1')).toBe(6)
    expect(await ran('begin; create temp macro twice(a) as a * 2; select 1')).toBe(7)
    expect(await ran('rollback; select 1')).toBe(8)
    expect(await ran('explain analyze create temp macro twice(a) as a * 2; select 1')).toBe(9)
  })

  it('still has a saved query refused for a macro made by a statement starting with a comment', async () => {
    const events = await run('create table sales as select range as id from range(5); select max(id) as top from sales')
    const [source] = sourcesOf(events)
    expect(end(await run("/* mine */ create temp macro max(a) as 'temporary macro'")).status).toBe('ok')
    await expect(
      session.exportParquet({
        tabId: 'tab',
        runId: `export-${++runCounter}`,
        source: source!,
        path: join(dir, 'macro.parquet'),
        part: join(dir, 'macro.parquet.part'),
        database: 'memory'
      })
    ).rejects.toThrow(/temporary tables, views or macros/)
  })
})

describe('saving as Parquet after what the query depended on has changed', () => {
  const sourcesOf = (events: RunEvent[]): ResultSource[] =>
    events.flatMap((event) => (event.type === 'resultStart' && event.source ? [event.source] : []))
  // In the order the file holds them.
  const rowsIn = async (name: string): Promise<CellValue[][]> =>
    rowsOf(await run(`select * from read_parquet('${join(dir, name).replaceAll('\\', '/')}')`, 'reader'))
  const path = (name: string): string => join(dir, name).replaceAll('\\', '/')

  it('is refused for a variable a later statement of the script set again, and saved once it holds what it did', async () => {
    const events = await run(`
      create table sales as select range as id, range % 3 as region from range(9);
      set variable r = 0;
      select id from sales where region = getvariable('r') order by id;
      set variable r = 1;
      select id from sales where region = getvariable('r') order by id`)
    expect(end(events).status).toBe('ok')
    const [first, second] = sourcesOf(events)
    await expect(save(first, 'first.parquet')).rejects.toThrow(/SET VARIABLE.*Run the query again/)
    expect(parquets()).toEqual([])
    expect(await save(second, 'second.parquet')).toEqual({ rows: 3, cancelled: false })
    expect(await rowsIn('second.parquet')).toEqual([['1'], ['4'], ['7']])
    // The same value again, of the same type, gives the rows the grid showed.
    expect(end(await run("set variable r = '0'")).status).toBe('ok')
    await expect(save(first, 'first.parquet')).rejects.toThrow(/SET VARIABLE/)
    expect(end(await run('set variable r = 0')).status).toBe('ok')
    expect(await save(first, 'first.parquet')).toEqual({ rows: 3, cancelled: false })
    expect(await rowsIn('first.parquet')).toEqual([['0'], ['3'], ['6']])
  })

  it('is refused for a variable set after a query that ran with none, and saved once it is reset', async () => {
    const events = await run("select coalesce(getvariable('v'), 'none') as v")
    const [source] = sourcesOf(events)
    expect(source.variables).toBeUndefined()
    expect(end(await run("set variable v = 'some'")).status).toBe('ok')
    await expect(save(source, 'v.parquet')).rejects.toThrow(/SET VARIABLE/)
    expect(end(await run('reset variable v')).status).toBe('ok')
    expect(await save(source, 'v.parquet')).toEqual({ rows: 1, cancelled: false })
    expect(await rowsIn('v.parquet')).toEqual([['none']])
  })

  it('is refused for a sort order another query window changed for every window, saying how to set it back', async () => {
    const events = await run('select range as x from range(3) order by x')
    expect(rowsOf(events)).toEqual([['0'], ['1'], ['2']])
    const [source] = sourcesOf(events)
    expect(end(await run("set default_order = 'desc'", 'other')).status).toBe('ok')
    await expect(save(source, 'order.parquet')).rejects.toThrow(
      /default_order set to 'ASCENDING', and it is now 'DESC'\. Run SET default_order = 'ASCENDING'/
    )
    expect(parquets()).toEqual([])
    expect(end(await run("set default_order = 'ASCENDING'", 'other')).status).toBe('ok')
    expect(await save(source, 'order.parquet')).toEqual({ rows: 3, cancelled: false })
    expect(await rowsIn('order.parquet')).toEqual([['0'], ['1'], ['2']])
  })

  it('is refused for the order of nulls and the collation changed since, and for integer division a later statement turned on', async () => {
    const nulls = sourcesOf(await run('select * from (values (1), (null), (2)) v(x) order by x'))[0]
    const words = sourcesOf(await run("select * from (values ('b'), ('A'), ('a')) v(s) order by s"))[0]
    expect(end(await run("set default_null_order = 'nulls_first'; set default_collation = 'nocase'", 'other')).status).toBe('ok')
    await expect(save(nulls, 'nulls.parquet')).rejects.toThrow(/default_(null_order|collation) set to/)
    await expect(save(words, 'words.parquet')).rejects.toThrow(/default_(null_order|collation) set to/)
    expect(end(await run("set default_null_order = 'nulls_last'; set default_collation = ''", 'other')).status).toBe('ok')
    expect(await save(nulls, 'nulls.parquet')).toEqual({ rows: 3, cancelled: false })

    const divided = await run('select 7 / 2 as q; set integer_division = true')
    expect(rowsOf(divided)).toEqual([[3.5]])
    await expect(save(sourcesOf(divided)[0], 'q.parquet')).rejects.toThrow(/integer_division set to 'false'.*SET integer_division = 'false'/)
    expect(parquets()).toEqual(['nulls.parquet'])
  })

  it('is refused for a database file detached and another attached under its name, whether the window is in it or names it', async () => {
    const made = await run(`
      attach '${path('b.duckdb')}' as b; create table b.main.t as select 'from b' as s; detach b;
      attach '${path('a.duckdb')}' as x; create table x.main.t as select 'from a' as s`)
    expect(end(made).status).toBe('ok')
    const named = sourcesOf(await run('select s from x.main.t'))[0]
    const inside = await run('use x; select s from t; use memory')
    expect(rowsOf(inside)).toEqual([['from a']])
    const [within] = sourcesOf(inside)
    expect(within.context).toBe('x.main')

    expect(end(await run(`detach x; attach '${path('b.duckdb')}' as X`, 'other')).status).toBe('ok')
    await expect(save(named, 'named.parquet')).rejects.toThrow(/the database x has been detached and another attached under its name/)
    expect(end(await run('use X', 'tab')).status).toBe('ok')
    await expect(save(within, 'within.parquet')).rejects.toThrow(/the database x has been detached/)
    expect(parquets()).toEqual([])
  })

  it('is refused for a database in memory attached again under its name, but not for a file reopened read-only', async () => {
    const made = await run(`
      attach ':memory:' as m; create table m.main.t as select 1 as n;
      attach '${path('f.duckdb')}' as f; create table f.main.t as select 2 as n`)
    expect(end(made).status).toBe('ok')
    const file = sourcesOf(await run('select n from f.main.t'))[0]
    // Reopening detaches the file and attaches it again from the same path, under the same name.
    await session.setReadOnly('f', true)
    expect(await save(file, 'file.parquet')).toEqual({ rows: 1, cancelled: false })
    expect(await rowsIn('file.parquet')).toEqual([[2]])

    const memory = sourcesOf(await run('select n from m.main.t'))[0]
    expect(end(await run("detach m; attach ':memory:' as m; create table m.main.t as select 9 as n", 'other')).status).toBe('ok')
    await expect(save(memory, 'memory.parquet')).rejects.toThrow(/the database m has been detached/)
    expect(parquets()).toEqual(['file.parquet'])
  })

  it('is told what changed by DuckDB, not by macros of the database the window is in', async () => {
    // Each gives another answer each time it is asked, which would refuse every save if it were asked.
    const made = await run(`
      create macro duckdb_settings() as table select 'default_order' as name, random()::varchar as value;
      create macro duckdb_variables() as table select random()::varchar as name, 1 as value, 'INTEGER' as type;
      create macro duckdb_databases() as table select 'memory' as database_name, random() as database_oid, null as path, 'duckdb' as type;
      create table sales as select range as id from range(3)`)
    expect(end(made).status).toBe('ok')
    const [source] = sourcesOf(await run('select * from sales'))
    expect(await save(source, 'sales.parquet')).toEqual({ rows: 3, cancelled: false })
    expect(end(await run('set variable v = 1')).status).toBe('ok')
    await expect(save(source, 'again.parquet')).rejects.toThrow(/SET VARIABLE/)
  })

  it('is not refused for databases attached or detached that are not under a name the query could have read', async () => {
    const made = await run(`attach ':memory:' as gone; create table sales as select range as id from range(3)`)
    expect(end(made).status).toBe('ok')
    const [source] = sourcesOf(await run('select * from sales'))
    expect(end(await run(`detach gone; attach ':memory:' as fresh`, 'other')).status).toBe('ok')
    expect(await save(source, 'sales.parquet')).toEqual({ rows: 3, cancelled: false })
  })
})

describe('the time zone a result is recorded with', () => {
  it('is asked for each query, as another window can change it with SET GLOBAL while a script runs', async () => {
    expect(end(await run("set global timezone = 'America/New_York'", 'b')).status).toBe('ok')
    // From a table, so that DuckDB works the date out as the query runs, and not as it is prepared.
    expect(end(await run("create table z as select timestamptz '2024-07-01 02:00:00+00' as t", 'b')).status).toBe('ok')
    const { conditions: spied } = session as unknown as { conditions: { sharedState: (connection: unknown) => Promise<unknown> } }
    const original = spied.sharedState.bind(spied)
    let calls = 0
    vi.spyOn(spied, 'sharedState').mockImplementation(async (connection) => {
      // Between the two queries of the script, another window changes the zone of every connection.
      if (++calls === 2) expect(end(await run("set global timezone = 'UTC'", 'b')).status).toBe('ok')
      return original(connection)
    })
    const events = await run(
      'select 1 as one; select t, t::date as d from z'
    )
    expect(errors(events)).toEqual([])
    const [first, second] = sourcesOf(events)
    expect(first?.timeZone).toBe('America/New_York')
    expect(second?.timeZone).toBe('UTC')
    // The grid of the second was written in UTC, and so is the date it has.
    expect(rowsOf(events)[1]).toEqual(['2024-07-01 02:00:00+00', '2024-07-01'])
    vi.restoreAllMocks()

    // Saved as it is, in the zone it was made in; the first is refused, as it was made in another.
    const save = (source: ResultSource, name: string): ReturnType<EngineSession['exportParquet']> =>
      session.exportParquet({ tabId: 'tab', runId: `export-${++runCounter}`, source, path: join(dir, name), part: join(dir, `${name}.part`) })
    expect(await save(second!, 'second.parquet')).toEqual({ rows: 1, cancelled: false })
    await expect(save(first!, 'first.parquet')).rejects.toThrow(/time zone America\/New_York/)
  })
})
