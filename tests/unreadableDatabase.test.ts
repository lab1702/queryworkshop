import { writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EngineSession } from '../src/engine/session'
import { touchedBy } from '../src/engine/touched'
import type { RunTrace } from '../src/engine/touched'
import type { CatalogDatabase, RunEvent } from '../src/shared/protocol'
import { startEngine, stopEngine } from './helpers/engineProcess'
import { attachesSqlite, eachUnreadable, shown, sqlite } from './helpers/unreadable'

let session: EngineSession
let logged: ReturnType<typeof vi.spyOn>
const { run, attached } = eachUnreadable((opened, errors) => {
  session = opened
  logged = errors
})

describe.skipIf(!attachesSqlite)('a SQLite file that cannot be read', () => {
  it('does not keep the other databases from being listed while another program has it locked', { timeout: 90_000 }, async () => {
    const path = await attached()
    await run('create table keyed (id int primary key)')
    const keyed = async (): Promise<unknown> => (await session.catalog())[0].objects.find(({ name }) => name === 'keyed')?.columns
    expect(await keyed()).toEqual([{ name: 'id', type: 'INTEGER', nullable: false, primaryKey: true }])
    expect(shown(await session.catalog())).toEqual({ memory: ['keyed'], lite: ['one'] })
    const other = new sqlite!.DatabaseSync(path)
    try {
      other.exec('BEGIN EXCLUSIVE')
      await run('create table two (a int); create macro twice(a) as a * 2')
      const [memory, lite] = await session.catalog()
      expect(shown([memory])).toEqual({ memory: ['keyed', 'two', 'twice'] })
      expect(memory).not.toHaveProperty('problem')
      expect(lite).toEqual({ name: 'lite', path: expect.stringContaining('lite.sqlite'), readOnly: false, objects: [], macros: [], problem: expect.stringMatching(/locked/) })

      // DuckDB waits for seconds before it gives a locked file up. That is not done again after every run.
      await run('create table three (a int)')
      const asked = performance.now()
      expect(shown(await session.catalog())).toMatchObject({ memory: ['keyed', 'three', 'two', 'twice'], lite: expect.stringMatching(/locked/) })
      expect(performance.now() - asked).toBeLessThan(2_000)
      // DuckDB would wait for it to list the keys of the others too, which are as they were instead.
      expect(await keyed()).toEqual([{ name: 'id', type: 'INTEGER', nullable: false, primaryKey: true }])
    } finally {
      other.exec('COMMIT')
      other.close()
    }
    // Asked for by the user, it is read again at once.
    const [, lite] = await session.catalog(true)
    expect(shown([lite])).toEqual({ lite: ['one'] })
    expect(lite).not.toHaveProperty('problem')
    expect(shown(await session.catalog())).toEqual({ memory: ['keyed', 'three', 'two', 'twice'], lite: ['one'] })
  })

  it('does not either once something else has been written over it', async () => {
    const path = await attached()
    writeFileSync(path, 'garbage!'.repeat(1024))
    await run('create table two (a int)')
    expect(shown(await session.catalog())).toEqual({ memory: ['two'], lite: expect.stringMatching(/not a database/) })
    await run('drop table two; detach lite')
    expect(shown(await session.catalog())).toEqual({ memory: [] })
  })
})

describe('a database that cannot be read', () => {
  /**
   * Has every lookup in `lists` that takes in one of `names` fail, as DuckDB does where one of them cannot be read:
   * by default those of the tables and the columns. `slowly` has each such failure take that many milliseconds, for
   * which the database is then left alone four times over.
   */
  function failing(names: string[], lists = /duckdb_(tables|columns)\(\)/, slowly = 0): { lookups: string[] } {
    const { utilityConnection } = session as unknown as { utilityConnection: { runAndReadAll: (sql: string) => Promise<unknown> } }
    const real = utilityConnection.runAndReadAll.bind(utilityConnection)
    const lookups: string[] = []
    utilityConnection.runAndReadAll = async (sql) => {
      if (lists.test(sql)) {
        lookups.push(sql)
        const leftOut = /database_name NOT IN \(([^)]*)\)/.exec(sql)?.[1]
        const only = /database_name = ('\w+')/.exec(sql)?.[1]
        const bad = names.find((name) => (only !== undefined ? only === `'${name}'` : !leftOut?.includes(`'${name}'`)))
        if (bad !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, slowly))
          throw new Error(`IO Error: cannot read ${bad}\n\nLINE 1: SELECT 'secret'`)
        }
      }
      return real(sql)
    }
    return { lookups }
  }

  it('is listed with why, in its place among the others, which are listed with what is in them', async () => {
    await run("attach ':memory:' as a; attach ':memory:' as b; attach ':memory:' as c; create table a.x (i int); create view c.y as select 1 as one")
    const names = ['b']
    const { lookups } = failing(names)
    expect(shown(await session.catalog())).toEqual({ memory: [], a: ['x'], b: 'IO Error: cannot read b', c: ['y'] })
    // From then on the others are read together again, and not each by itself.
    lookups.length = 0
    const catalog = await session.catalog()
    expect(catalog.map(({ name }) => name)).toEqual(['memory', 'a', 'b', 'c'])
    expect(catalog[1].objects[0].columns).toEqual([{ name: 'i', type: 'INTEGER', nullable: true }])
    expect(lookups.length).toBeLessThanOrEqual(3)
    // It is said in the log once, on one line and without the statement.
    expect(logged.mock.calls).toEqual([
      [expect.stringMatching(new RegExp(`^\\[QW mark\\] Could not read what is in a database: IO Error: cannot read b\\b[^\\n]*$`))]
    ])
    names.length = 0
    await session.catalog(true)
    lookups.length = 0
    expect(shown(await session.catalog())).toEqual({ memory: [], a: ['x'], b: [], c: ['y'] })
    // With nothing to leave out, one lookup each of the objects and the columns of all.
    expect(lookups).toHaveLength(2)
  })

  it('does not have a table made again meanwhile shown with the keys and indexes of the one before it', async () => {
    await run("attach ':memory:' as b; create table t (i int primary key); create index t_i on t(i); create table kept (i int primary key)")
    const tables = async (): Promise<Record<string, unknown>> =>
      Object.fromEntries((await session.catalog())[0].objects.map(({ name, columns, indexes }) => [name, [columns[0].primaryKey, indexes?.length]]))
    expect(await tables()).toEqual({ t: [true, 1], kept: [true, undefined] })
    failing(['b'])
    await run('drop table t; create table t (i int); alter table kept add column more int')
    expect(await tables()).toEqual({ t: [undefined, undefined], kept: [true, undefined] })
  })

  it('is listed with why also when it is only its macros that cannot be read', async () => {
    await run("attach ':memory:' as a; attach ':memory:' as b; create macro a.twice(x) as x * 2; create table b.t (i int)")
    failing(['b'], /duckdb_functions\(\)/)
    expect(shown(await session.catalog())).toEqual({ memory: [], a: ['twice'], b: 'IO Error: cannot read b' })
  })

  it('is asked again after a run that reads its default table, and not after one that reads a table of its name', async () => {
    await run("attach ':memory:' as b (default_table 't'); attach ':memory:' as c; create table b.t (i int); create table c (i int)")
    const names = ['b', 'c']
    failing(names, undefined, 500)
    expect(shown(await session.catalog())).toEqual({ memory: ['c'], b: 'IO Error: cannot read b', c: 'IO Error: cannot read c' })
    names.length = 0
    const trace = await run('select * from b; select * from c')
    expect(shown(await session.catalog({ touched: touchedBy(trace) }))).toEqual({ memory: ['c'], b: ['t'], c: 'IO Error: cannot read c' })
  })

  it('is asked again at once after a run that read it, and not after one that left it alone', async () => {
    await run("attach ':memory:' as b; create table b.t (i int)")
    const names: string[] = []
    failing(names, undefined, 500)
    /** What the tree shows of b after a run of `sql` in a window whose database is `database`, when b had just failed. */
    const afterRun = async (sql: string, database = 'memory'): Promise<string[] | string | undefined> => {
      names.push('b')
      expect(shown(await session.catalog(true))).toMatchObject({ b: 'IO Error: cannot read b' })
      names.length = 0
      const tabId = `${database} window`
      const trace = await session.run({ type: 'run', tabId, runId: String(Math.random()), sql, database }, () => undefined)
      return shown(await session.catalog({ touched: touchedBy(trace) })).b
    }
    // A statement that failed once DuckDB had read it, and what lists its tables.
    expect(await afterRun('select nope from b.t')).toEqual(['t'])
    expect(await afterRun('show tables from b')).toEqual(['t'])
    expect(await afterRun('show all tables')).toEqual(['t'])
    // One that only went into it, or named it after another statement's ATTACH in the batch before.
    expect(await afterRun('use b; use memory')).toBe('IO Error: cannot read b')
    expect(await afterRun("attach ':memory:' as m\nGO\nselect 0 as b")).toBe('IO Error: cannot read b')
    // One that failed before DuckDB read it: running the ATTACH that made it again, which finds the name taken.
    expect(await afterRun("attach ':memory:' as b")).toBe('IO Error: cannot read b')
    // In a window whose database it is, one that made or read a table there, but not one that reads none, nor
    // one that makes a table elsewhere with a column called type.
    expect(await afterRun('select 0', 'b')).toBe('IO Error: cannot read b')
    expect(await afterRun('create table memory.t5 (id int, type varchar)', 'b')).toBe('IO Error: cannot read b')
    expect(await afterRun('create table u (i int)', 'b')).toEqual(['t', 'u'])
    expect(await afterRun('select * from u', 'b')).toEqual(['t', 'u'])
  })

  it('fails the whole reading when it is every one of them, with the reason', async () => {
    const names = ['memory']
    failing(names)
    await expect(session.catalog()).rejects.toThrow(/^IO Error: cannot read memory$/)
    names.length = 0
    expect(shown(await session.catalog(true))).toEqual({ memory: [] })
  })
})

describe('the catalog as the page is told of it', () => {
  afterEach(stopEngine)

  const catalog: CatalogDatabase[] = [{ name: 'memory', path: null, readOnly: false, objects: [], macros: [] }]

  it('answers a refresh once the catalog is sent, which it is also when nothing has changed', async () => {
    const read = vi.fn(async (_all?: boolean) => catalog)
    const { page } = await startEngine({ catalog: read, run: async () => undefined })
    await vi.waitFor(() => expect(page.told('catalog')).toHaveLength(1))
    page.ask({ type: 'refreshCatalog', requestId: 'r' })
    await vi.waitFor(() => expect(page.told('reply')).toEqual([{ type: 'reply', requestId: 'r', ok: true, value: null }]))
    expect(page.told('catalog')).toHaveLength(2)
    expect(page.posted.at(-2)?.type).toBe('catalog')
    // Every database is asked, also one left alone for having just failed.
    expect(read.mock.lastCall).toEqual([true])
    // After a run it is sent only when it has changed.
    page.ask({ type: 'run', tabId: 'a', runId: '1', sql: 'select 1' })
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(page.told('catalog')).toHaveLength(2)
  })

  it('has a database that has just failed asked again after a run that shows it can be read', async () => {
    const read = vi.fn(async (_asking?: unknown) => catalog)
    const run = async (request: { tabId: string; runId: string; sql: string }, emit: (event: RunEvent) => void): Promise<RunTrace> => {
      if (request.sql.includes('locked')) {
        emit({ ...request, type: 'message', severity: 'error', text: 'Invalid Error: Failed to prepare query: database is locked' })
        emit({ ...request, type: 'runEnd', status: 'error', elapsedMs: 1, database: 'ended' })
        return { done: [], held: request.sql }
      }
      emit({ ...request, type: 'runEnd', status: 'ok', elapsedMs: 1, database: 'ended' })
      return { done: [request.sql] }
    }
    const { page } = await startEngine({ catalog: read, run })
    await vi.waitFor(() => expect(page.told('catalog')).toHaveLength(1))
    const asked = async (sql: string, calls: number): Promise<boolean[]> => {
      page.ask({ type: 'run', tabId: 'a', runId: String(calls), sql, database: 'began' })
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(calls))
      const [asking] = read.mock.lastCall as [{ touched: (database: { name: string; options: string[] }) => boolean }]
      return ['lite', 'began', 'ended', 'other'].map((name) => asking.touched({ name, options: [] }))
    }
    // Where it ran is no sign: a window whose database is a locked file would wait on the lock after every run.
    expect(await asked('insert into lite.one values (1)', 2)).toEqual([true, false, false, false])
    // The error of a run held up by the lock goes to the page all the same.
    expect(await asked('select * from lite.locked', 3)).toEqual([false, false, false, false])
    expect(page.told('message').map(({ text }) => text)).toEqual(['Invalid Error: Failed to prepare query: database is locked'])
  })

  it('says that it is out of date, refuses a refresh with why, and is sent again once it can be read', async () => {
    let failure: Error | null = null
    const read = vi.fn(async () => {
      if (failure) throw failure
      return catalog
    })
    const { page } = await startEngine({ catalog: read, run: async () => undefined })
    await vi.waitFor(() => expect(page.told('catalog')).toHaveLength(1))
    failure = new Error('IO Error: gone')
    page.ask({ type: 'run', tabId: 'a', runId: '1', sql: 'select 1' })
    await vi.waitFor(() => expect(page.told('catalogFailed')).toEqual([{ type: 'catalogFailed', text: 'IO Error: gone' }]))
    page.ask({ type: 'refreshCatalog', requestId: 'r' })
    await vi.waitFor(() => expect(page.told('reply')).toEqual([{ type: 'reply', requestId: 'r', ok: false, error: 'IO Error: gone' }]))
    expect(page.told('catalog')).toHaveLength(1)
    // The same as the last one that was sent, and sent all the same: it says that the tree is right again.
    failure = null
    page.ask({ type: 'run', tabId: 'a', runId: '2', sql: 'select 1' })
    await vi.waitFor(() => expect(page.told('catalog')).toEqual([{ type: 'catalog', catalog }, { type: 'catalog', catalog }]))
  })
})
