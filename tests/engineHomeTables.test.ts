// How many tables of the databases in memory go with the app: none of one once all of it is in a database file.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { inSession, quoted } from './helpers/engineSession'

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
  return (await lostFrom()).memory ?? 0
}
/** The same of each database in memory that has any, by its name. */
async function lostFrom(): Promise<Record<string, number>> {
  await session.catalog()
  return Object.fromEntries(session.memoryTables().map(({ database, tables }) => [database, tables]))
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

  it.each(['copy from database `memory` to kept', "pragma copy_database('memory', 'kept')"])(
    'are none after a copy, however it is written: %s',
    async (sql) => {
      await run('create table a(i int); insert into a values (1)')
      await session.attach({ path: join(dir, 'kept.duckdb'), readOnly: false, create: true })
      await run(sql)
      expect(await lost()).toBe(0)
    }
  )

  it('are still there after a copy without the rows', async () => {
    await run('create table a(i int); insert into a values (1)')
    await session.attach({ path: join(dir, 'kept.duckdb'), readOnly: false, create: true })
    await run('copy from database memory to kept (schema)')
    expect(await lost()).toBeGreaterThanOrEqual(1)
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

describe('the tables of other databases in memory', () => {
  const SAVE = 'COPY FROM DATABASE scratch TO "kept"'

  it('go with the app as well, also those of one DuckDB made of a CSV file', async () => {
    writeFileSync(join(dir, 'people.csv'), 'id,name\n1,Ann\n')
    await run(`create table a(i int); attach ':memory:' as scratch; attach ${quoted(join(dir, 'people.csv'))} as people`)
    expect(await lostFrom()).toEqual({ memory: 1 })
    await run('create table scratch.b(i int); create table scratch.c(i int); create table people.orders(i int)')
    expect(await lostFrom()).toEqual({ memory: 1, scratch: 2, people: 1 })
    await run('detach scratch; drop table people.orders')
    expect(await lostFrom()).toEqual({ memory: 1 })
  })

  it('are kept by a copy of their own database to a file, which says nothing of the others', async () => {
    await run("create table a(i int); attach ':memory:' as scratch; create table scratch.b(i int)")
    await session.attach({ path: join(dir, 'kept.duckdb'), readOnly: false, create: true })
    await run(SAVE)
    expect(await lostFrom()).toEqual({ memory: 1 })
    await run('insert into scratch.b values (1)')
    expect(await lostFrom()).toEqual({ memory: 1, scratch: 1 })
  })

  it('are not kept once a database with a quote in its name was changed, or one was given another name', async () => {
    await run(`attach ':memory:' as "a""b"; create table "a""b".t(i int); attach ':memory:' as scratch; create table scratch.t(i int)`)
    await session.attach({ path: join(dir, 'kept.duckdb'), readOnly: false, create: true })
    await session.attach({ path: join(dir, 'kept2.duckdb'), readOnly: false, create: true })
    await run('COPY FROM DATABASE "a""b" TO "kept"; COPY FROM DATABASE scratch TO "kept2"')
    expect(await lostFrom()).toEqual({})
    await run('insert into "a""b".t values (1); alter database scratch set alias to other; insert into other.t values (1)')
    expect(await lostFrom()).toEqual({ 'a"b': 1, other: 1 })
  })

  it('are not kept by a copy that a change made in the run that attached it was committed after', async () => {
    await session.attach({ path: join(dir, 'kept.duckdb'), readOnly: false, create: true })
    await run("attach ':memory:' as scratch; create table scratch.b(i int); begin; insert into scratch.b values (1)", 'open')
    await run(SAVE, 'copy')
    expect(await lostFrom()).toEqual({})
    await run('commit', 'open')
    expect(await lostFrom()).toEqual({ scratch: 1 })
  })

  it('that were copied into another database in memory change that one', async () => {
    await saved()
    await run("attach ':memory:' as scratch; create table scratch.b2(i int); COPY FROM DATABASE scratch TO memory")
    expect(await lostFrom()).toEqual({ memory: 3, scratch: 1 })
  })
})
