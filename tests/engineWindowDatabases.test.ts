/** Which database a query window is moved to by the dropdown or a USE, and which names are the same database. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { end, inSession, rowsOf } from './helpers/engineSession'

let dir: string
let session: EngineSession
const { run, count, holdAdmin } = inSession(() => session)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-window-databases-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a USE that waits for another admin task', () => {
  it('gives no connection to a window closed while it waited', async () => {
    const release = holdAdmin()
    const used = session.useDatabase('closed', 'memory')
    session.closeTab('closed')
    release()
    await used
    expect(session.tabDatabaseList()).toEqual([])
  })

  it('still moves a window that stays open', async () => {
    const release = holdAdmin()
    const used = session.useDatabase('open', 'memory')
    session.closeTab('other')
    release()
    expect(await used).toBe('memory')
    expect(session.tabDatabaseList()).toEqual([{ tabId: 'open', database: 'memory', file: null }])
  })
})

describe('Changing database in a window with an open transaction', () => {
  it('refuses a database detached meanwhile without aborting the transaction', async () => {
    expect(end(await run("create table t(i int); attach ':memory:' as sales", 'a')).status).toBe('ok')
    expect(end(await run('begin; insert into t values (1), (2)', 'b')).status).toBe('ok')
    expect(end(await run('detach sales', 'a')).status).toBe('ok')

    await expect(session.useDatabase('b', 'sales')).rejects.toThrow('Database "sales" is not attached')
    expect(session.tabDatabaseList()).toContainEqual({ tabId: 'b', database: 'memory', file: null })
    // The transaction is still healthy: what it inserted is there to read, and the COMMIT keeps it.
    expect(rowsOf(await run('select count(*) from t', 'b'))).toEqual([['2']])
    expect(end(await run('commit', 'b')).status).toBe('ok')
    expect(await count('t')).toBe(2)
  })

  it('still moves the window to an attached database inside the transaction, which then commits', async () => {
    expect(end(await run("create table t(i int); attach ':memory:' as sales; create table sales.main.s as select 5 as i", 'a')).status).toBe('ok')
    expect(end(await run('begin; insert into t values (1)', 'b')).status).toBe('ok')
    expect(await session.useDatabase('b', 'SALES')).toBe('sales')
    // Named without its database, the table is looked up in the one the window is in now.
    expect(rowsOf(await run('select i from s', 'b', { database: 'sales' }))).toEqual([[5]])
    expect(end(await run('commit', 'b', { database: 'sales' })).status).toBe('ok')
    expect(await count('memory.main.t')).toBe(1)
    expect(await count('sales.main.s')).toBe(1)
  })

  it('refuses a name that is only a schema of the current database, leaving the window where it was', async () => {
    expect(end(await run('create table t(i int); create schema sales', 'a')).status).toBe('ok')
    expect(end(await run('begin; insert into t values (1)', 'b')).status).toBe('ok')
    await expect(session.useDatabase('b', 'sales')).rejects.toThrow('Database "sales" is not attached')
    expect(rowsOf(await run('select current_database(), current_schema()', 'b'))).toEqual([['memory', 'main']])
    expect(end(await run('commit', 'b')).status).toBe('ok')
    expect(await count('t')).toBe(1)
  })
})

describe('Database names that differ only in the case of a letter outside ASCII', () => {
  // DuckDB folds only A to Z: "Äpfel" and "äpfel" are two databases.
  const setUp = async (): Promise<void> => {
    const made = await run(
      `attach ':memory:' as "Äpfel"; create table "Äpfel".main.fruit as select 'from Äpfel' as src;
       attach ':memory:' as "äpfel"; create table "äpfel".main.fruit as select 'from äpfel' as src`,
      'a'
    )
    expect(end(made).status).toBe('ok')
  }

  it('records the window in the database USE put it in, and runs there', async () => {
    await setUp()
    const used = await run('use "äpfel"', 'b')
    expect(end(used).database).toBe('äpfel')
    expect(session.tabDatabaseList()).toContainEqual({ tabId: 'b', database: 'äpfel', file: null })
    expect(rowsOf(await run('select src from fruit', 'b', { database: 'äpfel' }))).toEqual([['from äpfel']])
    // A window that asks for the other one is told it is not there, and nothing runs.
    const other = await run('select src from fruit', 'b', { database: 'Äpfel' })
    expect(end(other).status).toBe('error')
    expect(rowsOf(other)).toEqual([])
  })

  it('moves a window from the dropdown to the one it names', async () => {
    await setUp()
    expect(await session.useDatabase('b', 'äpfel')).toBe('äpfel')
    expect(rowsOf(await run('select src from fruit', 'b', { database: 'äpfel' }))).toEqual([['from äpfel']])
    expect(await session.useDatabase('b', 'Äpfel')).toBe('Äpfel')
    expect(rowsOf(await run('select src from fruit', 'b', { database: 'Äpfel' }))).toEqual([['from Äpfel']])
    // An ASCII letter in another case names the same database, as it does to DuckDB.
    expect(await session.useDatabase('b', 'äPFEL')).toBe('äpfel')
  })

  it('leaves a window on one alone when the other is detached', async () => {
    await setUp()
    expect(await session.useDatabase('b', 'äpfel')).toBe('äpfel')
    expect(end(await run('set search_path = \'"äpfel".main,"Äpfel".main\'', 'b', { database: 'äpfel' })).status).toBe('ok')
    await session.detach('Äpfel')
    expect(session.tabDatabaseList()).toContainEqual({ tabId: 'b', database: 'äpfel', file: null })
    const searched = await run("select current_setting('search_path')", 'b', { database: 'äpfel' })
    expect(String(rowsOf(searched)[0][0])).toContain('äpfel')
    expect(rowsOf(await run('select src from fruit', 'b', { database: 'äpfel' }))).toEqual([['from äpfel']])
  })

  it('gives a new file a name that differs from an attached one only outside ASCII, and not one DuckDB takes for the same', async () => {
    expect(end(await run(`attach ':memory:' as "äpfel"`, 'a')).status).toBe('ok')
    const first = await session.attach({ path: join(dir, 'one.duckdb'), readOnly: false, create: true, alias: 'Äpfel' })
    expect(first.name).toBe('Äpfel')
    const second = await session.attach({ path: join(dir, 'two.duckdb'), readOnly: false, create: true, alias: 'ÄPFEL' })
    expect(second.name).toBe('ÄPFEL_2')
  })
})
