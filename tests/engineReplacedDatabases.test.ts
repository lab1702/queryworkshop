/** A query window whose database is no longer the one attached under its name: nothing is run or saved in the other. */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'
import { end, errors, inSession, messages, quoted, rowsOf, sourceOf, sourcesOf } from './helpers/engineSession'

let dir: string
let session: EngineSession
const helpers = inSession(() => session)
const { run } = helpers

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-replaced-databases-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a query window whose database is detached and another attached under its name', () => {
  /** Runs a script in a window that says it is in `database`. */
  const run = (sql: string, tabId?: string, database?: string): Promise<RunEvent[]> =>
    helpers.run(sql, tabId, database === undefined ? {} : { database })

  /** Makes a database file whose table t holds `marker`, and leaves it closed. */
  const made = async (path: string, marker: string): Promise<void> => {
    const sql = `attach ${quoted(path)} as maker; create table maker.t(v varchar); insert into maker.t values ('${marker}'); detach maker`
    expect(end(await run(sql, 'maker')).status).toBe('ok')
  }

  let a: string
  let b: string
  beforeEach(async () => {
    a = join(dir, 'a.duckdb')
    b = join(dir, 'b.duckdb')
    await made(a, 'A')
    await made(b, 'B')
    expect(end(await run(`attach ${quoted(a)} as x`, 'other')).status).toBe('ok')
    expect(rowsOf(await run('use x; select * from t', 'w'))).toEqual([['A']])
  })

  it('runs nothing there, rather than read and change the other file under the name the window shows', async () => {
    expect(end(await run(`detach x; attach ${quoted(b)} as x`, 'other')).status).toBe('ok')
    const refused = await run("select * from t; insert into t values ('from w')", 'w', 'x')
    expect(end(refused).status).toBe('error')
    expect(errors(refused)).toEqual([expect.stringContaining('another database attached under its name since, so nothing was run')])
    expect(rowsOf(refused)).toEqual([])
    expect(end(refused).database).toBe('x')
    expect(rowsOf(await run('select count(*)::int from x.t', 'other'))).toEqual([[1]])
    // Every run after it too: the run that was refused did not make the other file the window's.
    expect(end(await run('select 1', 'w', 'x')).status).toBe('error')

    // Picked again, by way of another, it is the window's database.
    expect(await session.useDatabase('w', 'memory')).toBe('memory')
    expect(await session.useDatabase('w', 'x')).toBe('x')
    expect(rowsOf(await run('select * from t', 'w', 'x'))).toEqual([['B']])
  })

  it('also for ATTACH OR REPLACE', async () => {
    expect(end(await run(`attach or replace ${quoted(b)} as x`, 'other')).status).toBe('ok')
    expect(errors(await run('select * from t', 'w', 'x'))).toEqual([expect.stringContaining('attached under its name since')])
  })

  it('also for a database in memory, which is another one once it is attached anew', async () => {
    expect(end(await run("attach ':memory:' as m; create table m.t as select 'first' as v", 'other')).status).toBe('ok')
    expect(rowsOf(await run('use m; select * from t', 'w'))).toEqual([['first']])
    expect(end(await run("detach m; attach ':memory:' as m; create table m.t as select 'second' as v", 'other')).status).toBe('ok')
    expect(errors(await run('select * from t', 'w', 'm'))).toEqual([expect.stringContaining('attached under its name since')])
  })

  it('goes on running in the same file opened again under the name', async () => {
    expect(end(await run(`detach x; attach ${quoted(a)} as x`, 'other')).status).toBe('ok')
    expect(rowsOf(await run('select * from t', 'w', 'x'))).toEqual([['A']])
  })

  it('goes on running in its database once the app has reopened it read-only and read-write', async () => {
    await session.setReadOnly('x', true)
    expect(rowsOf(await run('select * from t', 'w', 'x'))).toEqual([['A']])
    await session.setReadOnly('x', false)
    const events = await run("insert into t values ('more'); select count(*)::int from t", 'w', 'x')
    expect(errors(events)).toEqual([])
    expect(rowsOf(events)).toEqual([[2]])
  })

  it('takes what a script of its own attached under the name for its database', async () => {
    expect(end(await run(`use memory; detach x; attach ${quoted(b)} as x; use x`, 'w')).status).toBe('ok')
    expect(rowsOf(await run('select * from t', 'w', 'x'))).toEqual([['B']])
  })

  it('takes what an ATTACH OR REPLACE of its own put in place of its database, with the window still in it', async () => {
    const events = await run(`attach or replace ${quoted(b)} as x; select * from t`, 'w', 'x')
    expect(errors(events)).toEqual([])
    expect(rowsOf(events)).toEqual([['B']])
    const next = await run('select * from t', 'w', 'x')
    expect(errors(next)).toEqual([])
    expect(rowsOf(next)).toEqual([['B']])
  })

  it('and one that names it by its file, as DuckDB does when given no name', async () => {
    mkdirSync(join(dir, 'two'))
    const other = join(dir, 'two', 'x.v2.duckdb')
    await made(other, 'X2')
    expect(errors(await run(`attach or replace ${quoted(other)}; select * from t`, 'w', 'x'))).toEqual([])
    expect(rowsOf(await run('select * from t', 'w', 'x'))).toEqual([['X2']])
  })

  it('and one from a file named main, which DuckDB attaches as main_db', async () => {
    mkdirSync(join(dir, 'one'))
    mkdirSync(join(dir, 'three'))
    const first = join(dir, 'one', 'main.duckdb')
    const second = join(dir, 'three', 'main.duckdb')
    await made(first, 'M1')
    await made(second, 'M2')
    expect(errors(await run(`attach ${quoted(first)}; use main_db`, 'w'))).toEqual([])
    expect(errors(await run(`attach or replace ${quoted(second)}; select * from t`, 'w', 'main_db'))).toEqual([])
    const next = await run('select * from t', 'w', 'main_db')
    expect(errors(next)).toEqual([])
    expect(rowsOf(next)).toEqual([['M2']])
  })

  /**
   * Runs `sql` in the window, with another window detaching its database and attaching b under its name
   * as soon as the first statement of the script has run, as it may while a slow ATTACH or a USE runs.
   */
  const swappedWhile = async (sql: string): Promise<RunEvent[]> => {
    const internals = session as unknown as {
      tabs: Map<string, { connection: unknown }>
      stoppable: (run: unknown, connection: unknown, query: () => Promise<unknown>) => Promise<unknown>
    }
    const own = internals.tabs.get('w')?.connection
    const stoppable = internals.stoppable.bind(session)
    let swapped = false
    const spied = vi.spyOn(internals, 'stoppable').mockImplementation(async (active, connection, query) => {
      const result = await stoppable(active, connection, query)
      if (connection === own && !swapped) {
        swapped = true
        expect(end(await run(`detach x; attach ${quoted(b)} as x`, 'other')).status).toBe('ok')
      }
      return result
    })
    try {
      const events = await run(sql, 'w', 'x')
      expect(swapped).toBe(true)
      return events
    } finally {
      spied.mockRestore()
    }
  }

  for (const statement of ["attach ':memory:' as y", "attach or replace ':memory:' as y", 'use x', "detach database if exists nowhere"]) {
    it(`does not take what another window attached under the name while ${statement} of its own ran`, async () => {
      expect(errors(await swappedWhile(`${statement}; select 1`))).toEqual([])
      const refused = await run("select * from t; insert into t values ('from w')", 'w', 'x')
      expect(errors(refused)).toEqual([expect.stringContaining('attached under its name since')])
      expect(rowsOf(refused)).toEqual([])
      expect(rowsOf(await run('select count(*)::int from x.t', 'other'))).toEqual([[1]])
    })
  }

  /**
   * Runs `sql` in the window, with another window detaching its database and attaching b under its name
   * as the first query of the script is about to run: in the middle of the script, between its statements.
   */
  const swappedDuring = async (sql: string): Promise<RunEvent[]> => {
    const { conditions } = session as unknown as { conditions: { sharedState: (connection: unknown) => Promise<unknown> } }
    const sharedState = conditions.sharedState.bind(conditions)
    let swapped = false
    const spied = vi.spyOn(conditions, 'sharedState').mockImplementation(async (connection) => {
      if (!swapped) {
        swapped = true
        expect(end(await run(`detach x; attach ${quoted(b)} as x`, 'other')).status).toBe('ok')
      }
      return sharedState(connection)
    })
    try {
      const events = await run(sql, 'w', 'x')
      expect(swapped).toBe(true)
      return events
    } finally {
      spied.mockRestore()
    }
  }

  it('does not take what another window attached under the name while a script of its own that sets something ran', async () => {
    expect(end(await swappedDuring('set threads = 2; select 1')).status).toBe('ok')
    const refused = await run("select * from t; insert into t values ('from w')", 'w', 'x')
    expect(errors(refused)).toEqual([expect.stringContaining('attached under its name since')])
    expect(rowsOf(await run('select count(*)::int from x.t', 'other'))).toEqual([[1]])
  })

  it('nor after a USE of its own that came before it', async () => {
    expect(end(await swappedDuring('use x; select 1')).status).toBe('ok')
    expect(errors(await run('select * from t', 'w', 'x'))).toEqual([expect.stringContaining('attached under its name since')])
  })

  it('nor by a USE, an ATTACH or a DETACH of its own that came after it', async () => {
    const events = await swappedDuring("select 1; attach ':memory:' as y; detach y; use x")
    expect(errors(events)).toEqual([])
    expect(errors(await run('select * from t', 'w', 'x'))).toEqual([expect.stringContaining('attached under its name since')])
  })

  it('is told so when its database file is opened again but another file of the same name is chosen', async () => {
    // A script detaches the window's database; the window is told it is not attached.
    const one = join(dir, 'one')
    const two = join(dir, 'two')
    mkdirSync(one)
    mkdirSync(two)
    await made(join(one, 'sales.duckdb'), 'one')
    await made(join(two, 'sales.duckdb'), 'two')
    expect((await session.attach({ path: join(one, 'sales.duckdb'), readOnly: false, create: false })).name).toBe('sales')
    expect(await session.useDatabase('s', 'sales')).toBe('sales')
    expect(end(await run('detach sales', 'other')).status).toBe('ok')
    expect(errors(await run('select * from t', 's', 'sales'))).toEqual([expect.stringContaining('"sales" is not attached')])

    // The user opens it again, but picks the file of the same name in the other folder.
    expect((await session.attach({ path: join(two, 'sales.duckdb'), readOnly: false, create: false })).name).toBe('sales')
    const refused = await run("create table u(i int); insert into t values ('from s')", 's', 'sales')
    expect(errors(refused)).toEqual([expect.stringContaining('attached under its name since')])
    expect(rowsOf(await run('select count(*)::int from sales.t', 'other'))).toEqual([[1]])
  })

  it('is told so as well when its connection had been sent home to be asked about its transaction', async () => {
    const one = join(dir, 'one')
    const two = join(dir, 'two')
    mkdirSync(one)
    mkdirSync(two)
    await made(join(one, 'sales.duckdb'), 'one')
    await made(join(two, 'sales.duckdb'), 'two')
    await session.attach({ path: join(one, 'sales.duckdb'), readOnly: false, create: false })
    expect(await session.useDatabase('s', 'sales')).toBe('sales')
    expect(end(await run('detach sales', 'other')).status).toBe('ok')
    // Detaching another database asks every window about its transaction, which strands this one at home.
    await session.attach({ path: join(dir, 'c.duckdb'), readOnly: false, create: true })
    await session.detach('c')

    await session.attach({ path: join(two, 'sales.duckdb'), readOnly: false, create: false })
    expect(errors(await run('select * from t', 's', 'sales'))).toEqual([expect.stringContaining('attached under its name since')])
    // It was not put in the other file meanwhile: picked again, it is.
    expect(await session.useDatabase('s', 'memory')).toBe('memory')
    expect(await session.useDatabase('s', 'sales')).toBe('sales')
    expect(rowsOf(await run('select * from t', 's', 'sales'))).toEqual([['two']])
  })

  it('is not put in the other file by a script that only ends a transaction, once its connection was sent home', async () => {
    const one = join(dir, 'one')
    const two = join(dir, 'two')
    mkdirSync(one)
    mkdirSync(two)
    await made(join(one, 'sales.duckdb'), 'one')
    await made(join(two, 'sales.duckdb'), 'two')
    await session.attach({ path: join(one, 'sales.duckdb'), readOnly: false, create: false })
    expect(await session.useDatabase('s', 'sales')).toBe('sales')
    expect(end(await run('detach sales', 'other')).status).toBe('ok')
    await session.attach({ path: join(dir, 'c.duckdb'), readOnly: false, create: true })
    await session.detach('c')
    await session.attach({ path: join(two, 'sales.duckdb'), readOnly: false, create: false })

    // Such a script runs wherever the connection is, as it must be able to end a transaction there; and it is
    // not checked afterwards which database that is. So it is not to be taken into the other file first.
    await run('rollback', 's', 'sales')
    const internals = session as unknown as {
      tabs: Map<string, { stranded: boolean; connection: { runAndReadAll: (sql: string) => Promise<{ getRows: () => unknown[][] }> } }>
    }
    const { stranded, connection } = internals.tabs.get('s')!
    expect(stranded).toBe(true)
    expect((await connection.runAndReadAll('select current_database()')).getRows()).toEqual([['memory']])
    expect(errors(await run('select * from t', 's', 'sales'))).toEqual([expect.stringContaining('attached under its name since')])
  })

  it('says so in words that fit a save, when a result of the window is saved as Parquet', async () => {
    const [source] = sourcesOf(await run('select * from t', 'w', 'x'))
    expect(end(await run(`detach x; attach ${quoted(b)} as x`, 'other')).status).toBe('ok')
    const path = join(dir, 'w.parquet')
    const saving = session.exportParquet({ tabId: 'w', runId: 'save', source: source!, path, part: `${path}.part`, database: 'x' })
    await expect(saving).rejects.toThrow(/so nothing was saved\. .* and run the query there before saving it as Parquet\.$/)
    await expect(saving).rejects.not.toThrow(/nothing was run/)
    expect(existsSync(path)).toBe(false)
  })

  it('does not ask the file system whether the database is the same file when DuckDB lists it as it did', async () => {
    // A file on a network share that has gone away can hold up a call that resolves its path for as long as the share takes.
    const resolved = vi.spyOn(realpathSync, 'native')
    try {
      expect(rowsOf(await run('select * from t', 'w', 'x'))).toEqual([['A']])
      expect(resolved).not.toHaveBeenCalled()
    } finally {
      resolved.mockRestore()
    }
  })

  it('can be put in another database when a detach could not take its connection home', async () => {
    const internals = session as unknown as {
      tabs: Map<string, { connection: unknown }>
      switchTo: (connection: unknown, database: string) => Promise<void>
    }
    const own = internals.tabs.get('w')?.connection
    const switchTo = internals.switchTo.bind(session)
    let failed = false
    const spied = vi.spyOn(internals, 'switchTo').mockImplementation(async (connection, database) => {
      if (connection === own && database === 'memory' && !failed) {
        failed = true
        throw new Error('could not switch')
      }
      return switchTo(connection, database)
    })
    try {
      await session.detach('x')
      expect(failed).toBe(true)
      // The window is still in the one detached, and once it is put at home is not told that it has been replaced there.
      expect(errors(await run('select 42', 'w', 'x'))).toEqual([expect.stringContaining('"x" is not attached')])
      expect(await session.useDatabase('w', 'memory')).toBe('memory')
      const events = await run('select 42', 'w', 'memory')
      expect(errors(events)).toEqual([])
      expect(rowsOf(events)).toEqual([[42]])
    } finally {
      spied.mockRestore()
    }
  })

  it('rejoins its database when the same file is opened again after its connection was sent home', async () => {
    await session.attach({ path: join(dir, 'sales.duckdb'), readOnly: false, create: true })
    expect(end(await run("create table sales.t as select 'same' as v", 'other')).status).toBe('ok')
    expect(await session.useDatabase('s', 'sales')).toBe('sales')
    expect(end(await run('detach sales', 'other')).status).toBe('ok')
    await session.attach({ path: join(dir, 'c.duckdb'), readOnly: false, create: true })
    await session.detach('c')
    await session.attach({ path: join(dir, 'sales.duckdb'), readOnly: false, create: false })
    expect(rowsOf(await run('select * from t', 's', 'sales'))).toEqual([['same']])
  })
})

describe('a query window that has not run yet', () => {
  const made = async (path: string, marker: string): Promise<string> => {
    const events = await run(`attach ${quoted(path)} as maker; use maker; create table t as select '${marker}' v`, 'maker')
    expect(end(events).status).toBe('ok')
    expect(end(await run('use memory; detach maker', 'maker')).status).toBe('ok')
    return end(events).file!
  }

  let a: string
  let b: string
  beforeEach(async () => {
    mkdirSync(join(dir, 'a'))
    mkdirSync(join(dir, 'b'))
    // By the path the engine gave for each, which is how the page knows them.
    a = await made(join(dir, 'a', 'shop.duckdb'), 'A')
    b = await made(join(dir, 'b', 'shop.duckdb'), 'B')
    expect(end(await run(`attach ${quoted(b)} as shop`, 'other')).status).toBe('ok')
  })

  it('runs nothing in another file attached under the name of its database', async () => {
    const refused = await run("update t set v = 'changed'", 'w', { database: 'shop', file: a })
    expect(end(refused).status).toBe('error')
    expect(messages(refused)).toEqual([expect.stringContaining('another database attached under its name since, so nothing was run')])
    // It is still where its window has it, or its next run would go to the other file.
    expect(end(refused)).toMatchObject({ database: 'shop', file: a })
    expect(session.tabDatabaseList().map(({ tabId }) => tabId)).not.toContain('w')
    expect(end(await run('select 1', 'w', { database: 'shop', file: null })).status).toBe('error')
    expect(rowsOf(await run('select v from shop.t', 'other'))).toEqual([['B']])

    // Nor is anything saved from there.
    const source = sourceOf(await run('use shop; select * from t', 'other'))
    const path = join(dir, 'out.parquet')
    await expect(
      session.exportParquet({ tabId: 'w', runId: 'save', source, path, part: `${path}.0123456789ab.part`, database: 'shop', file: a })
    ).rejects.toThrow('so nothing was saved')
    expect(existsSync(path)).toBe(false)

    // Picked for the window, by way of another, it is the window's database.
    await session.useDatabase('w', 'memory')
    await session.useDatabase('w', 'shop')
    expect(rowsOf(await run('select * from t', 'w', { database: 'shop', file: a }))).toEqual([['B']])
  })

  it('runs in its own file, and where the page does not know the file', async () => {
    const own = await run('select * from t', 'w', { database: 'shop', file: b })
    expect(rowsOf(own)).toEqual([['B']])
    expect(end(own)).toMatchObject({ database: 'shop', file: b })
    // Another spelling of the same path is the same file.
    expect(rowsOf(await run('select * from t', 'w2', { database: 'shop', file: join(dir, 'a', '..', 'b', 'shop.duckdb') }))).toEqual([['B']])
    expect(rowsOf(await run('select * from t', 'w3', { database: 'shop' }))).toEqual([['B']])
    expect(end(await run('select 1', 'w4', { database: 'memory', file: null })).status).toBe('ok')
  })

  it('is told the file of its database as each run ends, and so is a page that connects', async () => {
    expect(end(await run('select 1', 'w', { database: 'memory' }))).toMatchObject({ database: 'memory', file: null })
    expect(end(await run('use shop', 'w', { database: 'memory', file: null }))).toMatchObject({ database: 'shop', file: b })
    expect(session.tabDatabaseList()).toContainEqual({ tabId: 'w', database: 'shop', file: b })
    // What another window attaches under the name since is not this window's.
    expect(end(await run(`detach shop; attach ${quoted(a)} as shop`, 'other')).status).toBe('ok')
    expect(end(await run('select 1', 'w', { database: 'shop', file: b }))).toMatchObject({ status: 'error', database: 'shop', file: b })
    expect(session.tabDatabaseList()).toContainEqual({ tabId: 'w', database: 'shop', file: b })
  })
})
