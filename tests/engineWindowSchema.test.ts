/** The current schema of each query window as the engine tells the page of it, by which names are written there. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { end, inSession } from './helpers/engineSession'

let dir: string
let session: EngineSession
const { run, start, settled } = inSession(() => session)

/** Where the page is told the window is, once it has run `sql`. */
const after = async (sql: string): Promise<string> => {
  const { database, schema = 'main' } = end(await run(sql))
  return `${database}.${schema}`
}
/** The same as a page is told that connects now. */
const known = (tabId = 'tab'): string | undefined => {
  const place = session.schemaOf(tabId)
  return place && `${place.database}.${place.schema ?? 'main'}`
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-window-schema-'))
  session = await EngineSession.open(':memory:')
  await session.attach({ path: join(dir, 'w.duckdb'), readOnly: false, create: true, alias: 'w' })
  await run('create schema w.sales; create table w.sales.t(i int); create schema memory.other', 'setup')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('the current schema of a query window', () => {
  it('is told at the end of a run that chose it, by whatever statement', async () => {
    expect(await after('select 1')).toBe('memory.main')
    expect(await after('use w.sales')).toBe('w.sales')
    expect(await after('select 1')).toBe('w.sales')
    expect(await after("set schema = 'w.main'")).toBe('w.main')
    expect(await after("set search_path = 'w.sales,w.main'")).toBe('w.sales')
    expect(await after('reset search_path')).toBe('memory.main')
    // Dropped from under the window, DuckDB goes on in main.
    expect(await after('use other')).toBe('memory.other')
    expect(await after('drop schema other')).toBe('memory.main')
  })

  it('is told to a page that connects to a window it did not see the last run of', async () => {
    await run('use w.sales')
    expect(session.tabDatabaseList()).toContainEqual(expect.objectContaining({ tabId: 'tab', database: 'w', schema: 'sales' }))
  })

  it('is the one chosen before a transaction failed, which cannot be asked for then', async () => {
    const events = await run('begin; use w.sales; select no_such_column')
    expect(end(events)).toMatchObject({ status: 'error', database: 'w', schema: 'sales' })
    expect(await after('select 1')).toBe('w.sales')
    expect(await after('rollback')).toBe('w.sales')
  })

  it('is still told after a run that was cancelled', async () => {
    const running = start('tab', 'use w.sales; select count(*) from range(100000000000) a, range(1000) b', 'long')
    try {
      // Known as soon as the USE has run, so the query after it is what the cancel stops.
      await expect.poll(() => known(), { timeout: 30_000 }).toBe('w.sales')
    } finally {
      session.cancel('tab', 'long')
      await settled()
    }
    expect(end(running.events)).toMatchObject({ status: 'cancelled', database: 'w', schema: 'sales' })
  }, 60_000)

  it('is main in another database, and stays in the one the window is in already', async () => {
    await run('use w.sales')
    await session.useDatabase('tab', 'w')
    expect(known()).toBe('w.sales')
    await session.useDatabase('tab', 'memory')
    expect(known()).toBe('memory.main')
  })

  it('stays over a reopening of its database, and a detach after which the file is opened again', async () => {
    await run('use w.sales')
    await session.setReadOnly('w', true)
    expect(known()).toBe('w.sales')
    expect(await after('select * from t')).toBe('w.sales')
    await session.detach('w')
    expect(known()).toBe('w.sales')
    expect(end(await run('select 1'))).toMatchObject({ status: 'error', database: 'w', schema: 'sales' })
    await session.attach({ path: join(dir, 'w.duckdb'), readOnly: false, create: false, alias: 'w' })
    await session.useDatabase('tab', 'w')
    expect(known()).toBe('w.sales')
    expect(await after('select * from t')).toBe('w.sales')
  })

  it('is main once the window cannot have its schema again, as the refused run says', async () => {
    await run('use w.sales')
    await session.detach('w')
    await run(`attach '${join(dir, 'w.duckdb').replaceAll('\\', '/')}' as w; drop schema w.sales cascade`, 'setup')
    expect(end(await run('select 1')).status).toBe('error')
    expect(known()).toBe('w.main')
  })
})
