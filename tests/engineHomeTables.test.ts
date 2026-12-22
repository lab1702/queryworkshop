// How many tables of the memory database go with the app: none once all of it is in a database file.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { inSession } from './helpers/engineSession'

let session: EngineSession
let dir: string
const { run } = inSession(() => session)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-home-'))
  session = await EngineSession.open(':memory:')
})
afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

/** The tables that would be lost, asked as after a run, when the catalog has been read. */
async function lost(): Promise<number> {
  await session.catalog()
  return session.homeTables()
}
const COPY = 'COPY FROM DATABASE "memory" TO "kept"'

async function saved(): Promise<void> {
  await run('create table a(i int); create table b(i int); insert into a values (1)')
  await session.attach({ path: join(dir, 'kept.duckdb'), readOnly: false, create: true })
  expect(await lost()).toBe(2)
  await run(`-- Copies it\n${COPY};\n`, 'copy', { database: 'kept' })
  expect(await lost()).toBe(0)
}

describe('the tables that go with the app', () => {
  it('are those in memory, not views, temporary tables or those of a file', async () => {
    expect(await lost()).toBe(0)
    await session.attach({ path: join(dir, 'kept.duckdb'), readOnly: false, create: true })
    await run('create table a(i int); create view v as select 1; create temp table t(i int); create table kept.b(i int)')
    expect(await lost()).toBe(1)
    await run('drop table a')
    expect(await lost()).toBe(0)
  })

  it('are none after a copy to a file, also when the file is worked in from then on', async () => {
    await saved()
    await run('select * from a', 'tab')
    await run('create table c(i int); begin; insert into c values (1); commit', 'copy')
    expect(await lost()).toBe(0)
  })

  it.each([
    ['a change', 'insert into a values (2)', 'tab'],
    ['a query that changes data', 'with x as (insert into a values (2) returning i) select * from x', 'tab'],
    ['a table made by a PIVOT that lists no values', 'create table p as pivot a on i using count(*)', 'tab'],
    ['a change found by the search path', "set search_path = 'kept,memory'; drop table kept.a; insert into a values (2)", 'copy'],
    ['a change by its full name from another database', 'update memory.main.a set i = 3', 'copy']
  ])('are all of them again after %s', async (_what, sql, tabId) => {
    await saved()
    await run(sql, tabId)
    expect(await lost()).toBeGreaterThanOrEqual(2)
  })

  it('are none after a transaction that only reads, and after a PIVOT', async () => {
    await saved()
    await run('begin; select * from a; commit; pivot a on i using count(*)')
    expect(await lost()).toBe(0)
  })

  it('are all of them where a change was committed only after the copy, which does not have it', async () => {
    await run('create table a(i int)')
    await session.attach({ path: join(dir, 'kept.duckdb'), readOnly: false, create: true })
    await run('begin; insert into a values (1)', 'open')
    await run(COPY, 'copy', { database: 'kept' })
    await run('commit', 'open')
    expect(await lost()).toBe(1)
  })

  it('are all of them after a copy that failed, copied no rows, went to memory or is not committed', async () => {
    await run('create table a(i int); insert into a values (1)')
    await run('COPY FROM DATABASE memory TO nosuch', 'copy')
    expect(await lost()).toBe(1)
    await run("attach ':memory:' as other; COPY FROM DATABASE memory TO other", 'copy')
    expect(await lost()).toBe(1)
    await session.attach({ path: join(dir, 'kept.duckdb'), readOnly: false, create: true })
    await run('COPY FROM DATABASE memory TO kept (SCHEMA)', 'copy')
    expect(await lost()).toBe(1)
    await run(`drop table kept.a; begin; ${COPY}`, 'copy')
    expect(await lost()).toBe(1)
  })
})
