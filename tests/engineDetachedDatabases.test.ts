/** What is left for a query window of a database that has been detached: its search path, its transaction, its connection. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { end, inSession, messages, quoted, rowsOf, texts } from './helpers/engineSession'

let dir: string
let session: EngineSession
const { run, start, value, holdAdmin } = inSession(() => session)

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

  const insert = `insert into t values (1); ${place}`
  /** The next run writes nothing and says why, once: the one after it runs in the main schema. */
  const refusedOnce = async (path = 'a.s2'): Promise<void> => {
    const refused = await run(insert)
    expect(messages(refused)).toEqual([
      `This query window is in the main schema of "a" now, so nothing was run: the search path it had there, ${path}, could not be ` +
        'set again. Choose a schema with USE, or run the script again to run it in the main schema.'
    ])
    expect(end(refused)).toMatchObject({ status: 'error', database: 'a' })
    expect(await value('select count(*)::int from a.main.t')).toBe(0)
    expect(rowsOf(await run(insert)).at(-1)).toEqual(['main'])
    expect(await value('select count(*)::int from a.main.t')).toBe(1)
  }

  it.each(['another window', 'that window'])('says so before it runs anything where the schema is gone, with the file opened from %s', async (from) => {
    await open()
    await run('drop schema a.s2 cascade', 'other')
    if (from === 'that window') await session.useDatabase('tab', 'a')
    await refusedOnce()
  })

  it('still says so after a run that was cancelled while it waited for a database to be opened', async () => {
    await open()
    await run('drop schema a.s2 cascade', 'other')
    const release = holdAdmin()
    const { events, done } = start('tab', insert, 'cancelled')
    session.cancel('tab', 'cancelled')
    release()
    await done
    expect(end(events).status).toBe('cancelled')
    await refusedOnce()
  })

  it('still says so after the database was reopened read-only and read-write', async () => {
    await open()
    await run('drop schema a.s2 cascade', 'other')
    await session.setReadOnly('a', true)
    await session.setReadOnly('a', false)
    await refusedOnce()
  })

  it('still says so after a result of the main schema was saved as Parquet', async () => {
    await open()
    const events = await run('use a.main; select 1 as i; use a.s2')
    const source = events.flatMap((event) => (event.type === 'resultStart' && event.source ? [event.source] : []))[0]
    await session.detach('a')
    await open()
    await run('drop schema a.s2 cascade', 'other')
    const saved = await session.exportParquet({ tabId: 'tab', runId: 'save', source, path: join(dir, 'o.parquet'), part: join(dir, 'o.part') })
    expect(saved.rows).toBe(1)
    await refusedOnce()
  })

  it('goes on in that schema where a script detached it and another database was detached or reopened then', async () => {
    const b = await session.attach({ path: join(dir, 'b.duckdb'), readOnly: false, create: true })
    for (const act of [() => session.setReadOnly(b.name, true), () => session.detach(b.name)]) {
      await open()
      expect(rowsOf(await run(place))).toEqual([['s2']])
      expect(end(await run('detach a', 'other')).status).toBe('ok')
      await act()
      await open()
      expect(rowsOf(await run(place))).toEqual([['s2']])
    }
  })

  it('does so where a script detached it and the file was opened from that window', async () => {
    await open()
    expect(rowsOf(await run(place))).toEqual([['s2']])
    expect(end(await run('detach a', 'other')).status).toBe('ok')
    await open()
    await session.useDatabase('tab', 'a')
    expect(rowsOf(await run(place))).toEqual([['s2']])
  })

  it('does so without another database of its search path that was detached meanwhile', async () => {
    const b = await session.attach({ path: join(dir, 'b.duckdb'), readOnly: false, create: true })
    await run('create table b.main.z as select 1 as i', 'other')
    await open()
    expect(end(await run(`set search_path = 'a.s2,b.main'`)).status).toBe('ok')
    await session.detach('a')
    await session.detach(b.name)
    mkdirSync(join(dir, 'x'))
    await session.attach({ path: join(dir, 'x', 'b.duckdb'), readOnly: false, create: true })
    await run('create table b.main.z as select 99 as i', 'other')
    await open()
    expect(rowsOf(await run(insert)).at(-1)).toEqual(['s2'])
    expect(texts(await run('select * from z')).join('\n')).toMatch(/z does not exist/)
  })

  it('does so where the file has another name now', async () => {
    await open()
    await run('create schema a."s.2"; create table a."s.2".t(i int)')
    for (const [schema, name] of [['s2', 'a_2'], ['s.2', 'my "own".db']]) {
      await session.useDatabase('tab', 'a')
      expect(end(await run(`use a."${schema}"`)).status).toBe('ok')
      await session.detach('a')
      await session.attach({ path: path(), readOnly: false, create: false, alias: name })
      expect(await session.useDatabase('tab', name)).toBe(name)
      const events = await run(`insert into t values (1); select current_database(), current_schema()`)
      expect(rowsOf(events).at(-1)).toEqual([name, schema])
      await session.useDatabase('tab', 'memory')
      await session.detach(name)
      await open()
    }
  })

  it('is told of a schema that is gone without losing the transaction it has open', async () => {
    await open()
    const b = await session.attach({ path: join(dir, 'b.duckdb'), readOnly: false, create: true })
    expect(rowsOf(await run(place))).toEqual([['s2']])
    expect(end(await run('begin; create temp table kept as select 7 as i')).status).toBe('ok')
    expect(end(await run('detach a', 'other')).status).toBe('ok')
    // Refused, but the window's connection has been sent home to be asked.
    await expect(session.detach(b.name)).rejects.toThrow(/open transaction/)
    await open()
    await run('drop schema a.s2 cascade', 'other')
    expect(end(await run(place)).status).toBe('error')
    expect(end(await run('commit')).status).toBe('ok')
    expect(await value('select i from kept', 'tab')).toBe(7)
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
