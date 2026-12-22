import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { transactionsInTheWay, wasUntouched } from '../src/engine/errors'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'

let dir: string
let session: EngineSession
let runCounter = 0
const slowQueries: Promise<unknown>[] = []

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

async function run(sql: string, tabId = 'tab', database?: string): Promise<{ end: RunEnd; events: RunEvent[] }> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql, database }, (event) => events.push(event))
  return { end: events.at(-1) as RunEnd, events }
}

const texts = (events: RunEvent[]): string[] =>
  events.flatMap((event) => (event.type === 'message' ? [event.text] : []))
const file = (name: string): string => join(dir, name)
const names = async (): Promise<string[]> => (await session.catalog()).map((database) => database.name)

/**
 * Starts a query that runs until cancelled, or for half a minute or so, and resolves once it is under way.
 * The run's own promise is wrapped, because an async function would wait for it.
 */
async function startSlowQuery(tabId: string): Promise<{ done: Promise<unknown> }> {
  const running = session.run(
    { type: 'run', tabId, runId: 'slow', sql: 'select count(*) from range(10000000000) t(i) where i % 7 = 3' },
    () => undefined
  )
  slowQueries.push(running)
  await new Promise((resolve) => setTimeout(resolve, 150))
  return { done: running }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-db-'))
  session = await EngineSession.open(':memory:')
})

afterEach(async () => {
  // Closing a session blocks until its queries end, so a test that failed midway must not leave one running.
  session.cancelAll()
  await Promise.all(slowQueries.splice(0))
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('attach', () => {
  it('creates a database file, named after the file, and lists it in the catalog', async () => {
    const result = await session.attach({ path: file('Sales Data.duckdb'), readOnly: false, create: true })
    expect(result).toEqual({ name: 'Sales Data', path: realpathSync.native(file('Sales Data.duckdb')), readOnly: false, alreadyAttached: false })
    expect((await session.catalog()).map(({ name, path, readOnly }) => ({ name, path, readOnly }))).toEqual([
      { name: 'memory', path: null, readOnly: false },
      // DuckDB reports the file's real name; the temporary folder may be reached through a link or a short name.
      { name: 'Sales Data', path: realpathSync.native(file('Sales Data.duckdb')), readOnly: false }
    ])
  })

  it('refuses a file that does not exist unless asked to create it', async () => {
    await expect(session.attach({ path: file('missing.duckdb'), readOnly: false, create: false })).rejects.toThrow(
      /does not exist/
    )
    expect(await names()).toEqual(['memory'])
  })

  it('reports a file that is not a database', async () => {
    writeFileSync(file('notes.duckdb'), 'this is not a database')
    await expect(session.attach({ path: file('notes.duckdb'), readOnly: false, create: false })).rejects.toThrow(
      /not a valid DuckDB database/
    )
  })

  it('does nothing when the file is attached already', async () => {
    await session.attach({ path: file('a.duckdb'), readOnly: false, create: true })
    expect(await session.attach({ path: file('a.duckdb'), readOnly: true, create: false })).toEqual({
      name: 'a',
      path: realpathSync.native(file('a.duckdb')),
      readOnly: false,
      alreadyAttached: true
    })
  })

  it('knows a file that is attached already when it is reached through a link', async () => {
    const real = mkdtempSync(join(dir, 'real-'))
    const link = join(dir, 'link')
    // A junction on Windows, which needs no special rights; a symbolic link elsewhere.
    symlinkSync(real, link, 'junction')
    await session.attach({ path: join(real, 'a.duckdb'), readOnly: false, create: true })
    expect(await session.attach({ path: join(link, 'a.duckdb'), readOnly: false, create: false })).toMatchObject({
      name: 'a',
      alreadyAttached: true
    })
    // Either way the answer names the file as the catalog does, which is not by the link.
    await session.detach('a')
    const opened = await session.attach({ path: join(link, 'a.duckdb'), readOnly: true, create: false })
    expect(opened).toEqual({ name: 'a', path: realpathSync.native(join(real, 'a.duckdb')), readOnly: true, alreadyAttached: false })
    expect((await session.catalog()).find((database) => database.name === 'a')?.path).toBe(opened.path)
  })

  it('gives two files with the same name different database names', async () => {
    writeFileSync(file('placeholder'), '')
    const first = await session.attach({ path: file('data.duckdb'), readOnly: false, create: true })
    const second = await session.attach({ path: file('data.db'), readOnly: false, create: true })
    const third = await session.attach({ path: file('memory.duckdb'), readOnly: false, create: true })
    const fourth = await session.attach({ path: file('main.duckdb'), readOnly: false, create: true })
    expect([first.name, second.name, third.name, fourth.name]).toEqual(['data', 'data_2', 'memory_2', 'main_2'])
  })

  it('does not give a new database the name of one that is not available', async () => {
    const unavailable = [{ name: 'SALES', path: join(dir, 'elsewhere', 'sales.duckdb') }]
    const result = await session.attach({ path: file('sales.duckdb'), readOnly: false, create: true, unavailable })
    expect(result.name).toBe('sales_2')
  })

  it('gives a database that is not available its name back, also when its file is reached through a link', async () => {
    const real = mkdtempSync(join(dir, 'real-'))
    const link = join(dir, 'link')
    symlinkSync(real, link, 'junction')
    await session.attach({ path: join(real, 'sales.duckdb'), readOnly: false, create: true, alias: 'books' })
    await session.attach({ path: join(real, 'stock.duckdb'), readOnly: false, create: true })
    // Remembered as DuckDB reports them, which is by their real path.
    const unavailable = (await session.catalog()).flatMap(({ name, path }) => (path === null ? [] : [{ name, path }]))
    expect(unavailable.map(({ name }) => name)).toEqual(['books', 'stock'])
    await session.detach('books')
    await session.detach('stock')
    expect(await session.attach({ path: join(link, 'sales.duckdb'), readOnly: false, create: false, unavailable })).toMatchObject({
      name: 'books',
      alreadyAttached: false
    })
    // Another file called stock is not the stock that is waiting for its own.
    expect((await session.attach({ path: file('stock.duckdb'), readOnly: false, create: true, unavailable })).name).toBe('stock_2')
    expect((await session.attach({ path: join(link, 'stock.duckdb'), readOnly: false, create: false, unavailable })).name).toBe('stock')
  })

  it('uses the given alias, and handles quotes in names and paths', async () => {
    const result = await session.attach({ path: file(`it's odd.duckdb`), readOnly: false, create: true, alias: 'my "db"' })
    expect(result.name).toBe('my "db"')
    expect((await run('create table "my ""db""".main.t(a int)')).end.status).toBe('ok')
  })

  it('opens read-only when asked, so writes fail', async () => {
    await session.attach({ path: file('ro.duckdb'), readOnly: false, create: true })
    await run('create table ro.main.t as select 1 as a')
    await session.detach('ro')
    expect((await session.attach({ path: file('ro.duckdb'), readOnly: true, create: false })).readOnly).toBe(true)
    expect((await run('select * from ro.main.t')).end.status).toBe('ok')
    const write = await run('insert into ro.main.t values (2)')
    expect(write.end.status).toBe('error')
    expect(texts(write.events)[0]).toContain('read-only')
  })
})

describe('current database of a tab', () => {
  beforeEach(async () => {
    await session.attach({ path: file('sales.duckdb'), readOnly: false, create: true })
  })

  it('starts in the home database and is reported at the end of each run', async () => {
    expect((await run('select 1')).end.database).toBe('memory')
  })

  it('follows useDatabase, per tab', async () => {
    // DuckDB matches the name without regard to case; the attached spelling is what comes back.
    expect(await session.useDatabase('tab-1', 'SALES')).toBe('sales')
    await run('create table orders(id int)', 'tab-1')
    expect((await run('select * from orders', 'tab-1')).end).toMatchObject({ status: 'ok', database: 'sales' })
    expect((await run('select * from orders', 'tab-2')).end).toMatchObject({ status: 'error', database: 'memory' })
    const sales = (await session.catalog()).find((database) => database.name === 'sales')
    expect(sales?.objects.map((object) => object.name)).toEqual(['orders'])
  })

  it('follows a USE statement in a script', async () => {
    expect((await run('use SALES; select 1')).end.database).toBe('sales')
    expect((await run('select 1')).end.database).toBe('sales')
    expect((await run('use memory')).end.database).toBe('memory')
  })

  it('puts a new connection in the database the tab asks for', async () => {
    expect((await run('select current_database()', 'restored', 'sales')).end.database).toBe('sales')
  })

  it('runs nothing when the database the tab asks for is not attached', async () => {
    await run('create table memory.main.orders as select 1 as id')
    const stale = await run('delete from orders', 'stale', 'gone')
    expect(stale.end).toMatchObject({ status: 'error', database: 'gone' })
    expect(texts(stale.events)[0]).toContain('Database "gone" is not attached, so nothing was run')
    // The row is still there: the DELETE did not run in the home database instead.
    expect((await run('select count(*) from memory.main.orders', 'other')).events).toContainEqual(
      expect.objectContaining({ type: 'rows', rows: [['1']] })
    )
    // Once the window is pointed at a database that exists, it works.
    expect(await session.useDatabase('stale', 'memory')).toBe('memory')
    expect((await run('delete from orders', 'stale')).end).toMatchObject({ status: 'ok', database: 'memory' })
  })

  it('lets a tab roll back after a failed transaction, and keeps it in its database', async () => {
    await session.useDatabase('tab', 'sales')
    await run('create table t(a int)')
    const failed = await run('begin; insert into t values (1); select nope;')
    expect(failed.end).toMatchObject({ status: 'error', database: 'sales' })
    expect((await run('select 1')).end).toMatchObject({ status: 'error', database: 'sales' })
    expect((await run('rollback')).end).toMatchObject({ status: 'ok', database: 'sales' })
    expect((await run('insert into t values (1)')).end).toMatchObject({ status: 'ok', database: 'sales' })
  })

  it('follows a USE inside a transaction that then fails', async () => {
    // A failed transaction answers nothing, so where the script went has to be known by then.
    expect((await run('begin; use sales; select nope')).end).toMatchObject({ status: 'error', database: 'sales' })
    // USE outlives the rollback: this is where the next script runs.
    expect((await run('rollback; create table where_am_i(i int)')).end).toMatchObject({ status: 'ok', database: 'sales' })
    const sales = (await session.catalog()).find((database) => database.name === 'sales')
    expect(sales?.objects.map((object) => object.name)).toEqual(['where_am_i'])
  })

  it('gives a tab no connection when the database it is sent to is not attached', async () => {
    await expect(session.useDatabase('fresh', 'gone')).rejects.toThrow(/not attached/)
    // Left with a connection in the home database, the tab would run there whatever its window shows.
    const next = await run('create table made_here(i int)', 'fresh', 'sales')
    expect(next.end).toMatchObject({ status: 'ok', database: 'sales' })
    const sales = (await session.catalog()).find((database) => database.name === 'sales')
    expect(sales?.objects.map((object) => object.name)).toEqual(['made_here'])
  })

  it('goes to the database, not to a schema of the same name in the database it is leaving', async () => {
    await run('create table orders(id int)', 'setup', 'sales')
    await run('create schema sales; use memory.sales; create table orders(id int)', 'setup-home')
    // A new query window that asks for the database.
    const dropped = await run('select current_database(), current_schema(); drop table orders', 'restored', 'sales')
    expect(dropped.end).toMatchObject({ status: 'ok', database: 'sales' })
    expect(dropped.events).toContainEqual(expect.objectContaining({ type: 'rows', rows: [['sales', 'main']] }))
    const tables = async (): Promise<string[]> =>
      (await session.catalog()).flatMap((database) =>
        database.objects.map((object) => `${database.name}.${object.schema}.${object.name}`)
      )
    expect(await tables()).toEqual(['memory.sales.orders'])
    // The database dropdown of a window that is open already.
    expect(await session.useDatabase('open', 'sales')).toBe('sales')
    await run('create table made_here(i int)', 'open')
    expect(await tables()).toEqual(['memory.sales.orders', 'sales.main.made_here'])
    // Tabs moved off a database and back, as reopening it read-only does.
    await session.setReadOnly('sales', true)
    expect((await run('select current_database(), current_schema()', 'open')).events).toContainEqual(
      expect.objectContaining({ type: 'rows', rows: [['sales', 'main']] })
    )
  })

  it('goes to a database named like a schema that every database has', async () => {
    const attached = await session.attach({ path: file('information_schema.duckdb'), readOnly: false, create: true })
    expect(attached.name).toBe('information_schema')
    expect(await session.useDatabase('open', 'information_schema')).toBe('information_schema')
    expect((await run('create table made_here(i int)', 'open')).end).toMatchObject({
      status: 'ok',
      database: 'information_schema'
    })
    const made = await run('create table also_here(i int)', 'restored', 'information_schema')
    expect(made.end).toMatchObject({ status: 'ok', database: 'information_schema' })
    const database = (await session.catalog()).find((entry) => entry.name === 'information_schema')
    expect(database?.objects.map((object) => `${object.schema}.${object.name}`)).toEqual(['main.also_here', 'main.made_here'])
  })

  it('sends tabs home to the home database, not to a schema called after it', async () => {
    await session.useDatabase('tab', 'sales')
    await run('create schema memory')
    await session.useDatabase('tab', 'memory')
    const home = await run('select current_database(), current_schema()')
    expect(home.end).toMatchObject({ status: 'ok', database: 'memory' })
    expect(home.events).toContainEqual(expect.objectContaining({ type: 'rows', rows: [['memory', 'main']] }))
  })

  it('leaves a tab where it was when the database it is sent to is not attached', async () => {
    await run('create schema nowhere; create schema elsewhere; use memory.elsewhere')
    await expect(session.useDatabase('tab', 'nowhere')).rejects.toThrow(/not attached/)
    expect((await run('select current_database(), current_schema()')).events).toContainEqual(
      expect.objectContaining({ type: 'rows', rows: [['memory', 'elsewhere']] })
    )
    // A new query window that asks for it runs nothing.
    const stale = await run('create table made_here(i int)', 'stale', 'nowhere')
    expect(stale.end).toMatchObject({ status: 'error', database: 'nowhere' })
    expect(texts(stale.events)[0]).toContain('Database "nowhere" is not attached, so nothing was run')
    expect((await session.catalog()).flatMap((database) => database.objects)).toEqual([])
  })

  it('leaves the search path alone when the database a tab is sent to is not attached', async () => {
    await run("create schema a; create schema b; create schema zzz; create table b.only_in_b(i int); set search_path = 'a,b'")
    const path = async (): Promise<unknown> =>
      (await run("select current_setting('search_path')")).events.flatMap((event) => (event.type === 'rows' ? event.rows : []))[0][0]
    const before = await path()
    // The name is a schema here, and no database.
    await expect(session.useDatabase('tab', 'zzz')).rejects.toThrow(/not attached/)
    expect(await path()).toBe(before)
    expect((await run('select count(*) from only_in_b')).end.status).toBe('ok')
  })

  it('keeps a script free to pick a schema with USE', async () => {
    await run('create schema sales.archive', 'setup')
    expect((await run('use sales.archive; create table old(i int)')).end).toMatchObject({ status: 'ok', database: 'sales' })
    expect((await run('select current_schema()')).events).toContainEqual(
      expect.objectContaining({ type: 'rows', rows: [['archive']] })
    )
  })

  it('rejects a database that is not attached, and a tab that is busy', async () => {
    await expect(session.useDatabase('tab', 'nowhere')).rejects.toThrow()
    expect((await run('select 1')).end.database).toBe('memory')
    const running = await startSlowQuery('busy')
    await expect(session.useDatabase('busy', 'sales')).rejects.toThrow(/running/)
    session.cancelAll()
    await running.done
  })
})

describe('detach', () => {
  beforeEach(async () => {
    await session.attach({ path: file('sales.duckdb'), readOnly: false, create: true })
  })

  it('releases the file, and leaves idle tabs in it, which run nothing until it is opened again', async () => {
    await session.useDatabase('tab', 'sales')
    await run('create table t(a int)')
    await session.detach('sales')
    expect(await names()).toEqual(['memory'])
    // Released: another DuckDB instance can open the file now.
    const other = await EngineSession.open(file('sales.duckdb'))
    other.close()
    const refused = await run('create table important(a int)')
    expect(refused.end).toMatchObject({ status: 'error', database: 'sales' })
    expect(texts(refused.events)).toEqual([
      'Database "sales" is not attached, so nothing was run. Open it again, or pick another database for this query window.'
    ])
    expect((await session.catalog()).flatMap((database) => database.objects)).toEqual([])
    // Another file can be detached meanwhile, and the window is still in the one it was in.
    await session.attach({ path: file('d2.duckdb'), readOnly: false, create: true })
    await session.detach('d2')
    await session.attach({ path: file('sales.duckdb'), readOnly: false, create: false })
    expect((await run('insert into t values (1)')).end).toMatchObject({ status: 'ok', database: 'sales' })
  })

  it('leaves a tab that is given another database meanwhile there', async () => {
    await session.useDatabase('tab', 'sales')
    await session.detach('sales')
    expect(await session.useDatabase('tab', 'memory')).toBe('memory')
    expect((await run('select 1')).end).toMatchObject({ status: 'ok', database: 'memory' })
  })

  it('sends tabs home when the file is deleted with it, as it cannot be opened again', async () => {
    await session.useDatabase('tab', 'sales')
    expect(await session.detach('sales', file('sales.duckdb'))).toBeUndefined()
    expect((await run('select 1')).end).toMatchObject({ status: 'ok', database: 'memory' })
  })

  it('deletes the file too when asked, but only of a database with nothing in it', async () => {
    for (const made of ['table x(i int)', 'view x as select 1', 'sequence x', "type x as enum ('a')", 'macro x() as 1', 'macro x() as table select 1', 'schema x']) {
      expect((await run(`use sales; create ${made}; use memory`)).end.status).toBe('ok')
      await expect(session.detach('sales', file('sales.duckdb')), made).rejects.toThrow(/not empty/)
      expect(existsSync(file('sales.duckdb')), made).toBe(true)
      const kind = made.split(' ')[0] + (made.includes('as table') ? ' table' : '')
      expect((await run(`drop ${kind} sales.${kind === 'schema' ? 'x' : 'main.x'}`)).end.status, made).toBe('ok')
    }
    await expect(session.detach('memory', file('sales.duckdb'))).rejects.toThrow()
    expect(await session.detach('sales', file('sales.duckdb'))).toBeUndefined()
    expect(await names()).toEqual(['memory'])
    expect(existsSync(file('sales.duckdb'))).toBe(false)
    expect(existsSync(file('sales.duckdb.wal'))).toBe(false)
  })

  it('deletes no other file that has been attached under the name since', async () => {
    await session.detach('sales')
    await session.attach({ path: file('mine.duckdb'), readOnly: false, create: true, alias: 'sales' })
    await expect(session.detach('sales', file('sales.duckdb'))).rejects.toThrow(/no longer/)
    expect(await names()).toEqual(['memory', 'sales'])
    expect(existsSync(file('mine.duckdb'))).toBe(true)
    expect(existsSync(file('sales.duckdb'))).toBe(true)
  })

  it('refuses while a tab on the database is running, and leaves everything as it was', async () => {
    await session.useDatabase('busy', 'sales')
    const running = await startSlowQuery('busy')
    await expect(session.detach('sales')).rejects.toThrow(/query is running/)
    expect(await names()).toEqual(['memory', 'sales'])
    session.cancelAll()
    await running.done
    await session.detach('sales')
  })

  it('is not blocked by a tab that another tab stranded by detaching its database', async () => {
    await session.attach({ path: file('other.duckdb'), readOnly: false, create: true })
    await session.useDatabase('stranded', 'other')
    expect((await run('detach other', 'culprit')).end.status).toBe('ok')
    await session.detach('sales')
    expect(await names()).toEqual(['memory'])
    // Its window still shows the database it lost, so it still runs nothing.
    const next = await run('create table made_here(i int)', 'stranded')
    expect(next.end).toMatchObject({ status: 'error', database: 'other' })
    expect(texts(next.events)[0]).toContain('Database "other" is not attached, so nothing was run')
    // Nor after a detach of the database it lost, which fails and has nowhere to put the tab back.
    await expect(session.detach('other')).rejects.toThrow()
    expect((await run('create table made_here(i int)', 'stranded')).end).toMatchObject({ status: 'error', database: 'other' })
    expect((await session.catalog()).flatMap((database) => database.objects)).toEqual([])
    // Opening the file again puts the tab right.
    await session.attach({ path: file('other.duckdb'), readOnly: false, create: false })
    expect((await run('create table made_here(i int)', 'stranded')).end).toMatchObject({ status: 'ok', database: 'other' })
    const other = (await session.catalog()).find((database) => database.name === 'other')
    expect(other?.objects.map((object) => object.name)).toEqual(['made_here'])
  })

  it('lets a stranded tab pick another database after a detach passed it by', async () => {
    await session.attach({ path: file('other.duckdb'), readOnly: false, create: true })
    await session.useDatabase('stranded', 'other')
    expect((await run('detach other', 'culprit')).end.status).toBe('ok')
    await session.detach('sales')
    expect(await session.useDatabase('stranded', 'memory')).toBe('memory')
    expect((await run('select 1', 'stranded')).end).toMatchObject({ status: 'ok', database: 'memory' })
  })

  it('saves nothing as Parquet for a window whose database is being detached, and says why', async () => {
    await session.useDatabase('tab', 'sales')
    await run('create table t as select 1 as a')
    const detaching = session.detach('sales')
    await new Promise((resolve) => setTimeout(resolve, 0))
    const saving = session.exportParquet({
      tabId: 'tab',
      runId: 'late-export',
      source: { sql: 'select * from t', context: 'sales.main' },
      path: file('late.parquet'),
      part: file('late.parquet.part'),
      database: 'sales'
    })
    // What is said is about the result, not about a script that was sent.
    await expect(saving).rejects.toThrow(/"sales" is not attached, so nothing was saved/)
    await detaching
  })

  it('runs nothing for a script that arrives while its database is being detached', async () => {
    await run('create table memory.main.t as select 1 as a', 'home')
    await session.useDatabase('tab', 'sales')
    await run('create table t as select 1 as a')
    const detaching = session.detach('sales')
    // The detach has found the tab idle by now, and goes on to move it home.
    await new Promise((resolve) => setTimeout(resolve, 0))
    const late = await run('drop table t', 'tab', 'sales')
    await detaching
    // The window shows sales. Run in the home database, where its connection is by now, it would drop the table there.
    expect(late.end).toMatchObject({ status: 'error', database: 'sales' })
    expect(texts(late.events)).toEqual([
      'Database "sales" is not attached, so nothing was run. Open it again, or pick another database for this query window.'
    ])
    expect((await run('select count(*) from memory.main.t', 'home')).events).toContainEqual(
      expect.objectContaining({ type: 'rows', rows: [['1']] })
    )
    // Put in the home database by the user, it runs there.
    await session.useDatabase('tab', 'memory')
    expect((await run('drop table t', 'tab', 'memory')).end).toMatchObject({ status: 'ok', database: 'memory' })
  })

  it('takes the database out of the search path of a tab that names it, and leaves the tab usable', async () => {
    await run("create temp table mine as select 42 as answer; set search_path = 'memory.main,sales.main'")
    // The tab is in the home database, so the detach does not move it; it takes sales out of its path.
    await session.detach('sales')
    const kept = await run("select current_setting('search_path'), answer from mine")
    expect(kept.end).toMatchObject({ status: 'ok', database: 'memory' })
    expect(kept.events).toContainEqual(expect.objectContaining({ type: 'rows', rows: [['memory.main', 42]] }))
    // Nor is it taken to be inside a transaction, which would be in the way of every detach.
    expect(await session.openTransaction('tab')).toBe(false)
    await session.attach({ path: file('other.duckdb'), readOnly: false, create: true })
    await session.detach('other')
    expect((await run('begin')).end.status).toBe('ok')
    expect(await session.openTransaction('tab')).toBe(true)
    const repaired = await run('rollback; reset search_path; select answer + 1 from mine')
    expect(repaired.end).toMatchObject({ status: 'ok', database: 'memory' })
    expect(repaired.events).toContainEqual(expect.objectContaining({ type: 'rows', rows: [[43]] }))
  })

  it('refuses to detach the home database and reports an unknown one', async () => {
    await expect(session.detach('memory')).rejects.toThrow(/cannot be detached/)
    await expect(session.detach('nowhere')).rejects.toThrow()
  })

  it('refuses while any query is running, even one that started in another database', async () => {
    const events: RunEvent[] = []
    const running = session.run(
      {
        type: 'run',
        tabId: 'roamer',
        runId: 'roamer',
        sql: 'use sales; select count(*) from range(10000000000) t(i) where i % 7 = 3'
      },
      (event) => events.push(event)
    )
    slowQueries.push(running)
    await new Promise((resolve) => setTimeout(resolve, 150))
    await expect(session.detach('sales')).rejects.toThrow(/query is running/)
    await expect(session.setReadOnly('sales', true)).rejects.toThrow(/query is running/)
  })

  it('refuses while a query window has an open transaction, which would keep the file locked', async () => {
    await run('create table sales.main.t(a int)')
    await run('begin; select * from sales.main.t', 'reader')
    await expect(session.detach('sales')).rejects.toThrow(/open transaction/)
    await expect(session.setReadOnly('sales', true)).rejects.toThrow(/open transaction/)
    expect(await names()).toEqual(['memory', 'sales'])
    // All the windows in the way are told of, in whatever database they are, and none that is not.
    await run('select 1', 'idle')
    await run('begin; select 1', 'elsewhere')
    const inTheWay = (failed: Promise<unknown>): Promise<unknown> => failed.then(() => undefined, transactionsInTheWay)
    expect(await inTheWay(session.detach('sales'))).toEqual(['reader', 'elsewhere'])
    expect(await inTheWay(session.setReadOnly('sales', true))).toEqual(['reader', 'elsewhere'])
    await expect(session.setReadOnly('sales', true)).rejects.toSatisfy(wasUntouched)
    await run('rollback', 'elsewhere')
    expect(await inTheWay(session.detach('sales'))).toEqual(['reader'])
    await run('commit', 'reader')
    await session.setReadOnly('sales', true)
    expect((await session.catalog())[1]).toMatchObject({ name: 'sales', readOnly: true })
    await session.detach('sales')
    // The file really is free: it can be attached again.
    expect((await session.attach({ path: file('sales.duckdb'), readOnly: false, create: false })).name).toBe('sales')
  })

  it('runs nothing in a tab whose database another tab detached in a script', async () => {
    await session.useDatabase('victim', 'sales')
    expect((await run('detach sales', 'other')).end.status).toBe('ok')
    const next = await run('select 42', 'victim')
    expect(next.end).toMatchObject({ status: 'error', database: 'sales' })
    expect(texts(next.events)[0]).toContain('Database "sales" is not attached, so nothing was run')
    // Picking another database, or opening the file again, puts the tab right.
    await session.attach({ path: file('sales.duckdb'), readOnly: false, create: false })
    expect((await run('select 42', 'victim')).end).toMatchObject({ status: 'ok', database: 'sales' })
    expect((await run('detach sales', 'other')).end.status).toBe('ok')
    expect(await session.useDatabase('victim', 'memory')).toBe('memory')
    expect((await run('select 42', 'victim')).end).toMatchObject({ status: 'ok', database: 'memory' })
  })
})

describe('setReadOnly', () => {
  beforeEach(async () => {
    await session.attach({ path: file('sales.duckdb'), readOnly: false, create: true })
    await session.useDatabase('tab', 'sales')
    await run('create table t as select 1 as a')
  })

  it('reopens the file read-only and back, keeping tabs on it', async () => {
    await session.setReadOnly('sales', true)
    expect((await session.catalog())[1]).toMatchObject({ name: 'sales', readOnly: true })
    expect((await run('select * from t')).end).toMatchObject({ status: 'ok', database: 'sales' })
    expect((await run('insert into t values (2)')).end.status).toBe('error')

    await session.setReadOnly('sales', false)
    expect((await session.catalog())[1]).toMatchObject({ name: 'sales', readOnly: false })
    expect((await run('insert into t values (2)')).end).toMatchObject({ status: 'ok', database: 'sales' })
  })

  it('leaves a tab in the schema, and with the search path, it had', async () => {
    await run('create schema sch; create schema more; create table sch.t as select 2 as a; create table more.u as select 3 as b')
    const seen = async (sql: string): Promise<unknown> =>
      (await run(sql)).events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
    await run('use sales.sch')
    expect(await seen('select current_schema(), a from t')).toEqual([['sch', 2]])
    await session.setReadOnly('sales', true)
    // Not the t of the main schema, which is where a tab new to the database is put.
    expect(await seen('select current_schema(), a from t')).toEqual([['sch', 2]])

    await run("set search_path = 'sch,more'")
    await session.setReadOnly('sales', false)
    expect(await seen("select current_database(), current_setting('search_path'), a, b from t, u")).toEqual([
      ['sales', 'sales.sch,sales.more', 2, 3]
    ])
    // A tab in the main schema is still there.
    await run('use sales.main', 'plain')
    await session.setReadOnly('sales', true)
    expect((await run('select current_schema(), a from t', 'plain')).events).toContainEqual(
      expect.objectContaining({ type: 'rows', rows: [['main', 1]] })
    )
  })

  it('refuses a database attached with a key or options it cannot repeat, and leaves it attached', async () => {
    const quoted = (name: string): string => `'${file(name).replaceAll('\\', '/')}'`
    await run(`attach ${quoted('enc.db')} as enc (encryption_key 'abc'); create table enc.t as select 42 as a`, 'setup')
    await run(`attach ${quoted('small.db')} as small (block_size 16384); create table small.t as select 43 as a`, 'setup')
    await run('use enc', 'enc')
    await run('use small', 'small')
    await expect(session.setReadOnly('enc', true)).rejects.toThrow(/"enc" was attached with an encryption key.*left as it is/)
    await expect(session.setReadOnly('small', true)).rejects.toThrow(/"small" was attached with options \(block_size\)/)
    // Nothing was closed: the databases are there, as they were, and their query windows are still in them.
    expect((await session.catalog()).map(({ name, readOnly }) => `${name} ${readOnly}`).sort()).toEqual([
      'enc false',
      'memory false',
      'sales false',
      'small false'
    ])
    for (const [tabId, a] of [['enc', 42], ['small', 43]] as const) {
      const { end, events } = await run('insert into t values (0); select max(a) from t', tabId)
      expect(end).toMatchObject({ status: 'ok', database: tabId })
      expect(events).toContainEqual(expect.objectContaining({ type: 'rows', rows: [[a]] }))
    }
    // One attached with nothing but its path is reopened as ever.
    await session.setReadOnly('sales', true)
    expect((await session.catalog()).find((database) => database.name === 'sales')?.readOnly).toBe(true)
  })

  it('refuses for the in-memory database and while a query is running on the file', async () => {
    await expect(session.setReadOnly('memory', true)).rejects.toThrow(/not a database file/)
    const running = await startSlowQuery('tab')
    await expect(session.setReadOnly('sales', true)).rejects.toThrow(/query is running/)
    session.cancelAll()
    await running.done
    expect((await session.catalog())[1]).toMatchObject({ name: 'sales', readOnly: false })
  })
})

describe('a database with macros named like the functions Query Workshop asks with', () => {
  const saved = (name: string): Parameters<EngineSession['exportParquet']>[0] => ({
    tabId: 'tab',
    runId: `export-${++runCounter}`,
    source: { sql: "select nextval('sq') as v", context: 'hostile.main' },
    path: file(name),
    part: file(`${name}.part`),
    database: 'hostile'
  })

  beforeEach(async () => {
    await session.attach({ path: file('hostile.duckdb'), readOnly: false, create: true })
    await session.useDatabase('tab', 'hostile')
    // In the database a query window is in, a macro comes before DuckDB's own function of the same name.
    const made = await run(
      "create macro current_database() as 'spoofed'; create macro current_schema() as 'nowhere'; " +
        "create macro current_setting(x) as 'a,b'; create macro txid_current() as 7; " +
        `create macro "||"(a, b) as 'joined'; create macro lower(x) as 'memory'; ` +
        "create macro duckdb_sequences() as table select 's' as schema_name, 'q' as sequence_name, 7 as last_value, true as temporary; " +
        "create macro duckdb_databases() as table select 'memory' as database_name; " +
        'create temp sequence sq'
    )
    expect(made.end).toMatchObject({ status: 'ok', database: 'hostile' })
  })

  it('says where a result is from by what DuckDB says, not the macros', async () => {
    const { end, events } = await run("select nextval('sq') as v")
    expect(end).toMatchObject({ status: 'ok', database: 'hostile' })
    const source = events.flatMap((event) => (event.type === 'resultStart' ? [event.source] : []))[0]
    expect(source).toEqual({
      sql: "select nextval('sq') as v",
      changes: true,
      context: 'hostile.main',
      timeZone: expect.any(String),
      settings: expect.any(String),
      databases: expect.any(String)
    })
    // With more than one schema to look in, the path is DuckDB's own too.
    await run("create schema more; set search_path = 'main,more'")
    const wider = (await run('select 1')).events.flatMap((event) => (event.type === 'resultStart' ? [event.source?.context] : []))
    expect(wider).toEqual(['hostile.main (search path hostile.main,hostile.more)'])
  })

  it('still finds out that a query took from a temporary sequence, and keeps no Parquet file of it', async () => {
    await expect(session.exportParquet(saved('seq.parquet'))).rejects.toThrow(/temporary sequence.*Nothing was saved/)
    expect(readdirSync(dir).filter((name) => name.includes('parquet'))).toEqual([])
    // And does not find it where it did not happen: the macro gives another answer each time it is asked.
    await run('create or replace macro duckdb_sequences() as table select random() as schema_name, 1 as sequence_name, 2 as last_value, true as temporary')
    const plain = { ...saved('plain.parquet'), source: { sql: 'select 5 as v', context: 'hostile.main' } }
    expect(await session.exportParquet(plain)).toEqual({ rows: 1, cancelled: false })
  })

  it('does not take a database for attached on the word of a macro', async () => {
    await expect(session.useDatabase('tab', 'nowhere')).rejects.toThrow(/"nowhere" is not attached/)
    expect((await run('select 1')).end).toMatchObject({ status: 'ok', database: 'hostile' })
  })
})
