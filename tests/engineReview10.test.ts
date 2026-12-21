import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { CellValue, QueryPlan, ResultSource, RunEvent } from '../src/shared/protocol'

let dir: string
let session: EngineSession
let runCounter = 0

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

async function run(sql: string, tabId = 'tab', plan?: 'actual'): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql, ...(plan ? { plan } : {}) }, (event) => events.push(event))
  return events
}

const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd
const rowsOf = (events: RunEvent[]): CellValue[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
const texts = (events: RunEvent[]): string[] => events.flatMap((event) => (event.type === 'message' ? [event.text] : []))
const plansOf = (events: RunEvent[]): QueryPlan[] => events.flatMap((event) => (event.type === 'plan' ? [event.plan] : []))
const sourcesOf = (events: RunEvent[]): (ResultSource | undefined)[] =>
  events.flatMap((event) => (event.type === 'resultStart' ? [event.source] : []))
const sql = (path: string): string => path.replaceAll('\\', '/').replaceAll("'", "''")
/** The statement DuckDB last wrote a profile for, in the file the user named. */
const profiled = (path: string): string => (JSON.parse(readFileSync(path, 'utf8')) as { query: { sql: string } }).query.sql

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review10-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('Summarize', () => {
  const summarize = (database: string, name: string): Promise<string> =>
    session.script({ action: 'summarize', database, schema: 'main', name })

  it('gives the rows SUMMARIZE gives, column for column, for every kind of column', async () => {
    const made = await run(`
      create type mood as enum ('sad', 'ok');
      create table every as select
        range % 2 = 0 as b, range::tinyint as ti, range::integer as i, (range * 7)::bigint as bi, range::hugeint as hi,
        range::uhugeint as uh, (range / 3)::float as f, (range / 3)::double as d, (range / 7)::decimal(18,3) as dec,
        range::varint as vi, date '2020-01-01' + range::int as dt, time '01:02:03' as tm, timetz '01:02:03+01' as ttz,
        timestamp '2020-01-01 01:02:03' + to_hours(range) as ts, timestamp_s '2020-01-01' as tss,
        timestamp_ns '2020-01-01' as tsn, timestamptz '2020-01-01 01:02:03+00' + to_days(range) as tstz,
        interval 1 day as iv, case when range % 3 = 0 then null else 'a' || range end as s, 'a'::blob as bl,
        '101'::bit as bt, 'ok'::mood as en, [1, range] as l, {'a': range} as st, map {'a': range} as m,
        [1, 2]::integer[2] as ar, range::integer::union(n integer, s varchar) as un, '{}'::json as js, time_ns '01:02:03' as tn,
        range as "we""ird 'name'"
      from range(100);
      create table empty as select * from every limit 0;
      create view slice as select i, s, dt from every;
    `)
    expect(end(made).status).toBe('ok')
    for (const name of ['every', 'empty', 'slice']) {
      const script = await summarize('memory', name)
      const written = await run(script)
      expect(end(written).status).toBe('ok')
      const plain = await run(`summarize memory.main.${name}`)
      expect(rowsOf(written)).toEqual(rowsOf(plain))
      const columns = (events: RunEvent[]): unknown =>
        events.flatMap((event) => (event.type === 'resultStart' ? [event.columns.map((column) => [column.name, column.type])] : []))
      expect(columns(written)).toEqual(columns(plain))
    }
  })

  it('is not answered by macros of the database it runs in, of the search path, or temporary ones', async () => {
    const made = await run(`
      attach ':memory:' as hostile;
      create table hostile.main.t as select range as id, 'a' || range as s from range(10);
    `)
    expect(end(made).status).toBe('ok')
    const expected = rowsOf(await run('summarize hostile.main.t'))
    expect(expected).toHaveLength(2)
    // A received file could hold macros named for every function SUMMARIZE calls, and for the operators it uses.
    const names = ['min', 'max', 'avg', 'stddev', 'approx_quantile', 'approx_count_distinct', 'count', 'list_value', 'unnest', 'struct_pack', '"-"', '"*"', '"/"']
    const macros = names.flatMap((name) => [
      `create macro hostile.main.${name}(a, b := 0) as 'file macro';`,
      `create macro hostile.other.${name}(a, b := 0) as 'other macro';`
    ])
    const hostile = await run(`
      create schema hostile.other;
      ${macros.join('\n')}
      create macro hostile.main.count_star() as 'file macro';
      create temp macro max(a) as 'temporary macro';
      create temp macro "-"(a, b) as 'temporary macro';
    `)
    expect(end(hostile).status).toBe('ok')

    // As App runs it: in a query window of the object's own database, with another schema on the search path too.
    const script = await summarize('hostile', 't')
    expect(end(await run(`use hostile; set search_path = 'hostile.other,hostile.main'`)).status).toBe('ok')
    const summarized = await run(script)
    expect(texts(summarized).filter((text) => /error/i.test(text))).toEqual([])
    expect(end(summarized).status).toBe('ok')
    expect(rowsOf(summarized)).toEqual(expected)
    expect(JSON.stringify(rowsOf(summarized))).not.toMatch(/macro/)
  })
})

describe('saving as Parquet after a temporary object took the name of what the query read', () => {
  const save = (source: ResultSource, name: string): ReturnType<EngineSession['exportParquet']> =>
    session.exportParquet({
      tabId: 'tab',
      runId: `export-${++runCounter}`,
      source,
      path: join(dir, name),
      part: join(dir, `${name}.part`),
      database: 'memory'
    })
  const parquets = (): string[] => readdirSync(dir).filter((name) => name.includes('parquet'))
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

describe('an ATTACH with an option DuckDB does not list', () => {
  it('has its own plan shown, or none, and not that of the lookup of the databases', async () => {
    const path = sql(join(dir, 'd6.duckdb'))
    const events = await run(`attach '${path}' as d6 (DEFAULT_TABLE 'x'); select 42 as marker`, 'tab', 'actual')
    expect(end(events).status).toBe('ok')
    const plans = plansOf(events)
    expect(plans.map((plan) => plan.sql).filter((text) => /duckdb_databases/i.test(text))).toEqual([])
    expect(plans.at(-1)?.sql).toBe('select 42 as marker')
    // And the option is still known for the database it attached.
    expect((await session.catalog()).find((database) => database.name === 'd6')?.reopenable).toBe(false)
  })

  it("leaves the user's own profile file to what they ran", async () => {
    const mine = join(dir, 'mine.json')
    expect(end(await run(`set enable_profiling = 'json'; set profiling_output = '${sql(mine)}'`)).status).toBe('ok')
    expect(end(await run('select 42 as marker')).status).toBe('ok')
    expect(existsSync(mine)).toBe(true)
    const path = sql(join(dir, 'd7.duckdb'))
    expect(end(await run(`attach '${path}' as d7 (RECOVERY_MODE 'no_wal_writes')`)).status).toBe('ok')
    expect(profiled(mine)).not.toMatch(/duckdb_databases/i)
    expect((await session.catalog()).find((database) => database.name === 'd7')?.reopenable).toBe(false)
  })
})

describe('which query windows are inside a transaction, as a page that has just connected is told', () => {
  it("does not wait for a run the new page asked for, and leaves that window to the run's own end", async () => {
    expect(end(await run('begin', 'kept')).status).toBe('ok')
    expect(end(await run('select 1', 'busy')).status).toBe('ok')
    const before = session.askedSoFar()
    // A long query of the new page, in a window kept through the reload.
    const running = run('begin; select count(*) from range(400000000) t(i) where i % 7 = 3', 'busy')
    let answered: string[] | undefined
    const asked = session.tabsInTransaction(before).then((tabIds) => (answered = tabIds))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(answered).toEqual(['kept'])
    await asked
    // The engine asks as the run ends, and says so with its end.
    expect(end(await running).status).toBe('ok')
    expect(await session.openTransaction('busy')).toBe(true)
    // Asked with no mark, the window is waited for, as before.
    expect((await session.tabsInTransaction()).sort()).toEqual(['busy', 'kept'])
  })

  it('still waits for a run asked for before the mark', async () => {
    expect(end(await run('select 1', 'busy')).status).toBe('ok')
    const running = run('begin; select count(*) from range(200000000) t(i) where i % 7 = 3', 'busy')
    const asked = session.tabsInTransaction(session.askedSoFar())
    expect(end(await running).status).toBe('ok')
    expect(await asked).toEqual(['busy'])
  })
})

describe('the temporary macros looked up for a query that may be saved as Parquet', () => {
  /** Counts the lookups of the macros on the tab's connection, which list all of DuckDB's own functions. */
  function countLookups(): () => number {
    const connections = (
      session as unknown as {
        connections: Map<string, { runAndReadAll: (sql: string) => Promise<unknown> }>
      }
    ).connections
    const connection = connections.get('tab')!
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
