/** The temporary tables and views of a query window as the engine tells the page of them, for completion there. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'
import { end, inSession, pathInSql, profiled, rowsOf } from './helpers/engineSession'

let dir: string
let session: EngineSession
const { run, count } = inSession(() => session)

/** Each temporary table and view the end of a run tells of, with its columns. */
const told = (events: RunEvent[]): string[] | undefined =>
  end(events).temporary?.map(({ kind, name, columns }) => `${kind} ${name}(${columns.map((each) => `${each.name} ${each.type}`).join(', ')})`)
const after = async (sql: string, tabId = 'tab'): Promise<string[] | undefined> => told(await run(sql, tabId))

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-temporary-tables-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('the temporary tables of a query window', () => {
  it('are told with their columns as they are made, changed and dropped, and to no other window', async () => {
    expect(await after('create table plain(i int)')).toBeUndefined()
    expect(await after('create temp table big(id integer not null, qty bigint)')).toEqual(['table big(id INTEGER, qty BIGINT)'])
    expect(await after('create temp view "Odd one" as select 1 as z, 2 as a')).toEqual([
      'view Odd one(z INTEGER, a INTEGER)',
      'table big(id INTEGER, qty BIGINT)'
    ])
    // Also at the end of a run that has nothing to do with them.
    expect(await after('select 1; drop view "Odd one"; alter table big add column more varchar')).toEqual([
      'table big(id INTEGER, qty BIGINT, more VARCHAR)'
    ])
    expect(await after('select 1')).toEqual(['table big(id INTEGER, qty BIGINT, more VARCHAR)'])
    expect(await after('select 1', 'other')).toBeUndefined()
    expect(await after('drop table big')).toBeUndefined()
  })

  it('are told to a page that connects later, and are gone with the connection', async () => {
    await run('create temp table big(id integer)')
    expect(session.tabDatabaseList()).toEqual([
      expect.objectContaining({ tabId: 'tab', temporary: [expect.objectContaining({ name: 'big', kind: 'table' })] })
    ])
    session.closeTab('tab')
    expect(await after('select 1')).toBeUndefined()
  })

  it('are as they were while the transaction has failed, and as the rollback leaves them after it', async () => {
    await run('create temp table before(i int)')
    const failed = await run('begin; create temp table inside(i int); select no_such_column')
    expect(end(failed).status).toBe('error')
    expect(told(failed)).toEqual(['table before(i INTEGER)'])
    expect(await after('rollback')).toEqual(['table before(i INTEGER)'])
    expect(await after('begin; create temp table inside(i int)')).toEqual(['table before(i INTEGER)', 'table inside(i INTEGER)'])
    expect(await after('rollback')).toEqual(['table before(i INTEGER)'])
  })

  it('are told after an EXPLAIN ANALYZE that makes one, which runs what it explains', async () => {
    expect(await after('explain analyze create temp table made as select 1 as a')).toEqual(['table made(a INTEGER)'])
  })

  it('are asked for without starting to read a database for an open transaction, or ending it', async () => {
    await run('create table t(i int)', 'other')
    const open = await run('begin; create temp table inside(i int)')
    expect(told(open)).toEqual(['table inside(i INTEGER)'])
    // A transaction sees a database as it is when it first looks there, which it has not done yet.
    await run('insert into t values (1)', 'other')
    expect(rowsOf(await run('select count(*) from t'))).toEqual([['1']])
    expect(end(await run('insert into t values (2); commit')).status).toBe('ok')
    expect(await count('t')).toBe(2)
  })

  it("are asked for without taking the place of the user's query in a profile of their own", async () => {
    const mine = join(dir, 'mine.json')
    await run(`set enable_profiling = 'json'; set profiling_output = '${pathInSql(mine)}'; set profiling_coverage = 'all'`)
    const sql = 'create temp table big as select 42 as marker'
    expect(told(await run(sql))).toEqual(['table big(marker INTEGER)'])
    expect(profiled(mine)).toBe(sql)
    expect(rowsOf(await run("select current_setting('enable_profiling')"))).toEqual([['json']])
  })

  it("are DuckDB's own answer where the user has macros named as its functions are", async () => {
    await run('create macro duckdb_columns() as table select 1 as a; create macro duckdb_views() as table select 1 as a')
    expect(await after('create temp view v as select 1 as a')).toEqual(['view v(a INTEGER)'])
  })
})
