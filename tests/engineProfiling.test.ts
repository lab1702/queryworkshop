/** What Query Workshop asks DuckDB for itself is in no actual plan, and not in the profile file the user has set. */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { QueryPlan, ResultSource, RunEvent } from '../src/shared/protocol'
import { end, inSession, profiled, rowsOf, sourceOf, pathInSql as sql } from './helpers/engineSession'

let dir: string
let session: EngineSession
let runCounter = 0
const helpers = inSession(() => session)
const { run } = helpers

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-profiling-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('an ATTACH with an option DuckDB does not list', () => {
  const plansOf = (events: RunEvent[]): QueryPlan[] => events.flatMap((event) => (event.type === 'plan' ? [event.plan] : []))
  const run = (sql: string, tabId = 'tab', plan?: 'actual'): Promise<RunEvent[]> => helpers.run(sql, tabId, plan ? { plan } : {})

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

describe('a COPY FROM DATABASE, after which the databases are looked up', () => {
  it.each([
    ['from memory to a file', 'memory', 'kept'],
    ['from a file to another', 'kept', 'other']
  ])('has its own plan shown, or none, and leaves the profile file to what the user ran, %s', async (_what, from, to) => {
    const attach = ['kept', 'other'].map((name) => `attach '${sql(join(dir, `${name}.duckdb`))}' as ${name}`).join('; ')
    expect(end(await run(`${attach}; create table t(i int); insert into t values (1)`)).status).toBe('ok')
    const copied = await run(`copy from database ${from} to ${to}`, 'tab', { plan: 'actual' })
    expect(end(copied).status).toBe('ok')
    const plans = copied.flatMap((event) => (event.type === 'plan' ? [event.plan.sql] : []))
    expect(plans.filter((text) => /duckdb_databases/i.test(text))).toEqual([])

    const mine = join(dir, 'mine.json')
    expect(end(await run(`drop table if exists ${to}.t; set enable_profiling = 'json'; set profiling_output = '${sql(mine)}'`)).status).toBe('ok')
    expect(end(await run(`select 42 as marker; copy from database ${from} to ${to}`)).status).toBe('ok')
    expect(profiled(mine)).not.toMatch(/duckdb_databases/i)
  })
})

describe("profiling_coverage = 'all'", () => {
  const plansOf = (events: RunEvent[]): string[] => events.flatMap((event) => (event.type === 'plan' ? [event.plan.sql] : []))

  it("shows no lookup of Query Workshop's own as a statement's actual plan, and leaves the user's coverage as it was", async () => {
    expect(end(await run("set profiling_coverage = 'all'")).status).toBe('ok')
    const events = await run("create table w(i int); attach ':memory:' as d9 (recovery_mode 'no_wal_writes'); select 7 as seven", 'tab', {
      plan: 'actual'
    })
    expect(end(events).status).toBe('ok')
    const plans = plansOf(events)
    expect(plans.filter((text) => /current_setting|profiling_|duckdb_databases|txid_current/i.test(text))).toEqual([])
    expect(plans.at(-1)).toBe('select 7 as seven')
    // A statement that changes the coverage itself has no plan of the settings made after it.
    const setting = await run("set profiling_coverage = 'all'; select 8 as eight", 'tab', { plan: 'actual' })
    expect(end(setting).status).toBe('ok')
    expect(plansOf(setting)).toEqual(['select 8 as eight'])
    expect(rowsOf(await run("select current_setting('profiling_coverage')"))).toEqual([['ALL']])
  })

  it("leaves the user's own profile file to what they ran, with actual plans taken meanwhile too", async () => {
    const mine = join(dir, 'mine.json')
    const set = await run(`set enable_profiling = 'json'; set profiling_output = '${sql(mine)}'; set profiling_coverage = 'all'`)
    expect(end(set).status).toBe('ok')
    expect(end(await run('select 42 as marker')).status).toBe('ok')
    expect(profiled(mine)).toBe('select 42 as marker')
    // Actual plans are written to a file of Query Workshop's, and the user's settings are put back after.
    const actual = await run('select 43 as marker', 'tab', { plan: 'actual' })
    expect(plansOf(actual)).toEqual(['select 43 as marker'])
    expect(profiled(mine)).toBe('select 42 as marker')
    expect(end(await run('select 44 as marker')).status).toBe('ok')
    expect(profiled(mine)).toBe('select 44 as marker')
    expect(rowsOf(await run("select current_setting('profiling_coverage')"))).toEqual([['ALL']])
    expect(profiled(mine)).toBe("select current_setting('profiling_coverage')")
  })

  it("leaves the user's own profile file alone as the window is asked about, moved and has plans estimated", async () => {
    const mine = join(dir, 'mine.json')
    const set = await run(`set enable_profiling = 'json'; set profiling_output = '${sql(mine)}'; set profiling_coverage = 'all'`)
    expect(end(set).status).toBe('ok')
    expect(end(await run("attach ':memory:' as d2", 'other')).status).toBe('ok')
    expect(end(await run('select 42 as marker')).status).toBe('ok')
    expect(await session.openTransaction('tab')).toBe(false)
    expect(profiled(mine)).toBe('select 42 as marker')
    expect(await session.useDatabase('tab', 'd2')).toBe('d2')
    expect(profiled(mine)).toBe('select 42 as marker')
    const estimated = await run('select 43 as marker', 'tab', { plan: 'estimated', database: 'd2' })
    expect(plansOf(estimated)).toEqual(['select 43 as marker'])
    expect(profiled(mine)).toBe('select 42 as marker')
  })

  it("leaves the user's own profile file alone as a database another window names, or is in, is detached", async () => {
    const mine = join(dir, 'mine.json')
    const set = await run(`set enable_profiling = 'json'; set profiling_output = '${sql(mine)}'; set profiling_coverage = 'all'`)
    expect(end(set).status).toBe('ok')
    expect(end(await run("attach ':memory:' as d2; attach ':memory:' as d3", 'other')).status).toBe('ok')
    // The window names d2 in its search path, which the detach takes out of it.
    expect(end(await run("set search_path = 'memory.main,d2.main'")).status).toBe('ok')
    expect(end(await run('select 42 as marker')).status).toBe('ok')
    expect(profiled(mine)).toBe('select 42 as marker')
    await session.detach('d2')
    expect(profiled(mine)).toBe('select 42 as marker')
    expect(rowsOf(await run("select current_setting('search_path')"))).toEqual([['memory.main']])

    // The window is in d3, which the detach moves its connection out of.
    expect(end(await run('use d3')).status).toBe('ok')
    expect(end(await run('select 43 as marker')).status).toBe('ok')
    expect(profiled(mine)).toBe('select 43 as marker')
    await session.detach('d3')
    expect(profiled(mine)).toBe('select 43 as marker')

    // And reopening a database read-only moves the window off it and back, with its search path.
    const path = join(dir, 'file.duckdb')
    await session.attach({ path, readOnly: false, create: true, alias: 'f' })
    expect(await session.useDatabase('tab', 'f')).toBe('f')
    expect(end(await run("set search_path = 'f.main,memory.main'")).status).toBe('ok')
    expect(end(await run('select 44 as marker')).status).toBe('ok')
    expect(profiled(mine)).toBe('select 44 as marker')
    await session.setReadOnly('f', true)
    expect(profiled(mine)).toBe('select 44 as marker')
    expect(rowsOf(await run('select current_database()'))).toEqual([['f']])
  })
})

describe("saving as Parquet with the user's own profiling on", () => {
  const save = (source: ResultSource, name: string): ReturnType<EngineSession['exportParquet']> =>
    session.exportParquet({
      tabId: 'tab',
      runId: `export-${++runCounter}`,
      source,
      path: join(dir, name),
      part: join(dir, `${name}.part`),
      database: 'memory'
    })

  it("leaves the user's profile file to the query they ran, whatever the coverage", async () => {
    const mine = join(dir, 'mine.json')
    expect(end(await run(`set enable_profiling = 'json'; set profiling_output = '${sql(mine)}'`)).status).toBe('ok')
    const first = await run('select 42 as marker')
    expect(profiled(mine)).toBe('select 42 as marker')
    expect(await save(sourceOf(first), 'first.parquet')).toEqual({ rows: 1, cancelled: false })
    expect(profiled(mine)).toBe('select 42 as marker')

    expect(end(await run("set profiling_coverage = 'all'")).status).toBe('ok')
    const second = await run('select 43 as marker')
    expect(profiled(mine)).toBe('select 43 as marker')
    expect(await save(sourceOf(second), 'second.parquet')).toEqual({ rows: 1, cancelled: false })
    expect(profiled(mine)).toBe('select 43 as marker')
    // And the user's profiling is still on.
    expect(end(await run('select 44 as marker')).status).toBe('ok')
    expect(profiled(mine)).toBe('select 44 as marker')
  })
})
