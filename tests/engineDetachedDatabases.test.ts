/** What is left for a query window of a database that has been detached: its search path, its transaction, its connection. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { end, inSession, messages, quoted, rowsOf, texts } from './helpers/engineSession'

let dir: string
let session: EngineSession
const { run, value } = inSession(() => session)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-detached-databases-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a tab whose search path names a database that is detached', () => {
  it('has that database taken out of its path, and can still run queries', async () => {
    const { name } = await session.attach({ path: join(dir, 'x.duckdb'), readOnly: false, create: true })
    const weird = await session.attach({ path: join(dir, 'w.duckdb'), readOnly: false, create: true, alias: 'we,ird."db' })
    expect(end(await run(`set search_path = 'memory.main,x.main,"we,ird.""db".main'`)).status).toBe('ok')
    await session.detach(name)
    expect(rowsOf(await run('select 1 + 1'))).toEqual([[2]])
    expect(await value("select current_setting('search_path')", 'tab')).toBe('memory.main,"we,ird.""db".main')
    await session.detach(weird.name)
    expect(await value("select current_setting('search_path')", 'tab')).toBe('memory.main')
  })

  it('keeps an entry of one name, which is a schema of the tab’s own database, though a database had that name', async () => {
    await run('create schema sales; create table sales.t as select 7 as x')
    expect(end(await run(`set search_path = 'main,sales'`)).status).toBe('ok')
    const { name } = await session.attach({ path: join(dir, 'sales.duckdb'), readOnly: false, create: true })
    expect(name).toBe('sales')
    await session.detach(name)
    expect(await value("select current_setting('search_path')", 'tab')).toBe('main,sales')
    expect(rowsOf(await run('select * from t'))).toEqual([[7]])
  })

  it('keeps the current schema where that entry comes first', async () => {
    await run('create schema sales; create table sales.t as select 7 as x')
    expect(end(await run(`set search_path = 'sales,main'`)).status).toBe('ok')
    const { name } = await session.attach({ path: join(dir, 'sales.duckdb'), readOnly: false, create: true })
    await session.detach(name)
    expect(await value('select current_schema()', 'tab')).toBe('sales')
  })
})

describe('a tab in a schema of a database that is detached and opened again', () => {
  const path = (): string => join(dir, 'a.duckdb')
  const open = (): Promise<unknown> => session.attach({ path: path(), readOnly: false, create: true })
  const place = 'select current_schema()'

  beforeEach(async () => {
    await open()
    await run('create schema a.s2; create table a.s2.t(i int); create table a.main.t(i int); use a.s2')
    await session.detach('a')
  })

  it('goes on in that schema, also where it was detached twice', async () => {
    await open()
    await session.detach('a')
    await open()
    const events = await run(`insert into t values (2); ${place}`)
    expect(rowsOf(events).at(-1)).toEqual(['s2'])
    expect(texts(events).join('\n')).not.toContain('main schema')
    expect(await value('select count(*)::int from a.s2.t')).toBe(1)
  })

  it('does so too where the file was opened from that window, which is then put in it', async () => {
    await open()
    expect(await session.useDatabase('tab', 'a')).toBe('a')
    expect(rowsOf(await run(place))).toEqual([['s2']])
    // Chosen by the user after another, it is gone into as any database is.
    await session.useDatabase('tab', 'memory')
    await session.useDatabase('tab', 'a')
    expect(rowsOf(await run(place))).toEqual([['main']])
  })

  it.each(['another window', 'that window'])('says so where the schema is gone, with the file opened from %s', async (from) => {
    await open()
    await run('drop schema a.s2 cascade', 'other')
    if (from === 'that window') await session.useDatabase('tab', 'a')
    const events = await run(place)
    expect(rowsOf(events)).toEqual([['main']])
    expect(texts(events)).toContain('This query window is in the main schema of "a" now: the search path it had there, a.s2, could not be set again.')
    // Once.
    expect(texts(await run(place)).join('\n')).not.toContain('main schema')
  })
})

describe('a tab left with a transaction open on a database that was detached', () => {
  it('says it has one, and can roll it back', async () => {
    const x = await session.attach({ path: join(dir, 'x.duckdb'), readOnly: false, create: true })
    const y = await session.attach({ path: join(dir, 'y.duckdb'), readOnly: false, create: true })
    await run(`create table ${x.name}.t(i int)`, 'setup')
    expect(end(await run(`use ${x.name}; begin; insert into t values (1);`, 'A')).status).toBe('ok')
    expect(end(await run(`detach ${x.name}`, 'B')).status).toBe('ok')
    expect(await session.openTransaction('A')).toBe(true)
    // The open transaction is in the way of closing any other file.
    await expect(session.detach(y.name)).rejects.toThrow(/open transaction/)
    // Ending it runs, though the window's database is gone.
    const rolledBack = await run('rollback', 'A')
    expect(end(rolledBack).status).toBe('ok')
    expect(await session.openTransaction('A')).toBe(false)
    await expect(session.detach(y.name)).resolves.toBeUndefined()
    // Anything else is still refused there.
    expect(texts(await run('select 1', 'A')).join('\n')).toMatch(/is not attached/)
  })
})

it('gives a new query window no connection where a script has detached the home database', async () => {
  const file = join(dir, 's.duckdb')
  expect(end(await run(`attach ${quoted(file)} as s; use s; detach memory`)).status).toBe('ok')
  for (const more of [{ database: 'memory' }, {}]) {
    const refused = await run('create table wrong(a int)', 'fresh', more)
    expect(messages(refused)).toEqual(['Database "memory" is not attached, so nothing was run. Open it again, or pick another database for this query window.'])
    expect(end(refused)).toMatchObject({ status: 'error', database: 'memory' })
  }
  expect(rowsOf(await run('select count(*)::int from duckdb_tables()'))).toEqual([[0]])
  // The window is let into the database that is there when it asks for that one.
  expect(end(await run('select 1', 'fresh', { database: 's' })).status).toBe('ok')
})
