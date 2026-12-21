import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EngineSession, wasUntouched } from '../src/engine/session'
import type { CellValue, ColumnInfo, ResultSource, RunEvent } from '../src/shared/protocol'

let dir: string
let session: EngineSession
let runCounter = 0

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

async function run(sql: string, tabId = 'tab', database?: string): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run(
    { type: 'run', tabId, runId: `run-${++runCounter}`, sql, ...(database === undefined ? {} : { database }) },
    (event) => events.push(event)
  )
  return events
}

const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd
const rowsOf = (events: RunEvent[]): CellValue[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
const errors = (events: RunEvent[]): string[] =>
  events.flatMap((event) => (event.type === 'message' && event.severity === 'error' ? [event.text] : []))
const sourcesOf = (events: RunEvent[]): (ResultSource | undefined)[] =>
  events.flatMap((event) => (event.type === 'resultStart' ? [event.source] : []))
const columnsOf = (events: RunEvent[]): ColumnInfo[] =>
  events.flatMap((event) => (event.type === 'resultStart' ? event.columns : []))
/** A path as a SQL string literal, with forward slashes, which DuckDB takes on Windows too. */
const quoted = (path: string): string => `'${path.replaceAll('\\', '/').replaceAll("'", "''")}'`

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review12-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a query window whose database is detached and another attached under its name', () => {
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
      connections: Map<string, unknown>
      stoppable: (run: unknown, connection: unknown, query: () => Promise<unknown>) => Promise<unknown>
    }
    const own = internals.connections.get('w')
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
    const internals = session as unknown as { sharedState: (connection: unknown) => Promise<unknown> }
    const sharedState = internals.sharedState.bind(session)
    let swapped = false
    const spied = vi.spyOn(internals, 'sharedState').mockImplementation(async (connection) => {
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
      connections: Map<string, { runAndReadAll: (sql: string) => Promise<{ getRows: () => unknown[][] }> }>
      stranded: Set<string>
    }
    expect(internals.stranded.has('s')).toBe(true)
    const connection = internals.connections.get('s')!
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

  it('goes on running at home when a detach could not take its connection home with the window', async () => {
    const internals = session as unknown as {
      connections: Map<string, unknown>
      switchTo: (connection: unknown, database: string) => Promise<void>
    }
    const own = internals.connections.get('w')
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
      // The window shows the home database, and is not told that it has been replaced there.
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

describe('the time zone a result is recorded with', () => {
  it('is asked for each query, as another window can change it with SET GLOBAL while a script runs', async () => {
    expect(end(await run("set global timezone = 'America/New_York'", 'b')).status).toBe('ok')
    // From a table, so that DuckDB works the date out as the query runs, and not as it is prepared.
    expect(end(await run("create table z as select timestamptz '2024-07-01 02:00:00+00' as t", 'b')).status).toBe('ok')
    const spied = session as unknown as { sharedState: (connection: unknown) => Promise<unknown> }
    const original = spied.sharedState.bind(session)
    let calls = 0
    vi.spyOn(spied, 'sharedState').mockImplementation(async (connection) => {
      // Between the two queries of the script, another window changes the zone of every connection.
      if (++calls === 2) expect(end(await run("set global timezone = 'UTC'", 'b')).status).toBe('ok')
      return original(connection)
    })
    const events = await run(
      'select 1 as one; select t, t::date as d from z'
    )
    expect(errors(events)).toEqual([])
    const [first, second] = sourcesOf(events)
    expect(first?.timeZone).toBe('America/New_York')
    expect(second?.timeZone).toBe('UTC')
    // The grid of the second was written in UTC, and so is the date it has.
    expect(rowsOf(events)[1]).toEqual(['2024-07-01 02:00:00+00', '2024-07-01'])
    vi.restoreAllMocks()

    // Saved as it is, in the zone it was made in; the first is refused, as it was made in another.
    const save = (source: ResultSource, name: string): ReturnType<EngineSession['exportParquet']> =>
      session.exportParquet({ tabId: 'tab', runId: `export-${++runCounter}`, source, path: join(dir, name), part: join(dir, `${name}.part`) })
    expect(await save(second!, 'second.parquet')).toEqual({ rows: 1, cancelled: false })
    await expect(save(first!, 'first.parquet')).rejects.toThrow(/time zone America\/New_York/)
  })
})

describe('the type a column is labelled with', () => {
  it('names JSON inside a list, struct, map, array or union as JSON, as DuckDB does', async () => {
    const events = await run(
      `select ['{"a":1}'::json] as j, {'k': '{}'::json} as s, map {'k': '{}'::json} as m, ['{}'::json, '[]'::json]::json[2] as a,
              union_value(k := '{}'::json) as u, '{}'::json as x, [1, 2] as l, {'n': 1} as plain`
    )
    expect(errors(events)).toEqual([])
    expect(Object.fromEntries(columnsOf(events).map((column) => [column.name, column.type]))).toEqual({
      j: 'JSON[]',
      s: 'STRUCT("k" JSON)',
      m: 'MAP(VARCHAR, JSON)',
      a: 'JSON[2]',
      u: 'UNION("k" JSON)',
      x: 'JSON',
      l: 'INTEGER[]',
      plain: 'STRUCT("n" INTEGER)'
    })
  })

  it('does not report a list of JSON as of another type once it is saved as Parquet', async () => {
    const events = await run(`select ['{"a":1}'::json] as j`)
    const [source] = sourcesOf(events)
    const saved = await session.exportParquet({
      tabId: 'tab',
      runId: 'save',
      source: source!,
      path: join(dir, 'j.parquet'),
      part: join(dir, 'j.parquet.part')
    })
    expect(saved).toEqual({ rows: 1, cancelled: false })
  })

  it('names JSON inside a struct as JSON where saving as Parquet reports the column as of another type, as the grid does', async () => {
    const sql = `select {'h': 1::hugeint, 'j': '{}'::json} as st, {'k': ['{}'::json]} as kept`
    const events = await run(sql)
    expect(errors(events)).toEqual([])
    expect(columnsOf(events).map((column) => column.type)).toEqual(['STRUCT("h" HUGEINT, "j" JSON)', 'STRUCT("k" JSON[])'])
    const [source] = sourcesOf(events)
    const saved = await session.exportParquet({
      tabId: 'tab',
      runId: 'save',
      source: source!,
      path: join(dir, 'st.parquet'),
      part: join(dir, 'st.parquet.part')
    })
    // The file holds the JSON as JSON, nested as it is; only the HUGEINT is another type there.
    expect(saved).toEqual({
      rows: 1,
      cancelled: false,
      retyped: [{ column: 'st', from: 'STRUCT("h" HUGEINT, "j" JSON)', to: 'STRUCT("h" DECIMAL(38,0), "j" JSON)' }]
    })
  })
})

describe('the functions the editor is given to suggest', () => {
  it("are DuckDB's own, with those named in capitals, and none of the user's macros", async () => {
    const made = await run(
      "attach ':memory:' as archive; create macro archive.main.arch_fx(x) as x + 1; create schema s2; " +
        'create macro s2.s2_fx(x) as x; create macro MyFx(x) as x + 2; create macro my_fx(x) as x + 3',
      'other'
    )
    expect(errors(made)).toEqual([])
    const names = (await session.vocabulary()).functions.map((fn) => fn.name)
    for (const macro of ['arch_fx', 's2_fx', 'MyFx', 'myfx', 'my_fx']) expect(names).not.toContain(macro)
    expect(names).toContain('formatReadableSize')
    expect(names).toContain('sum')
    expect(names).toContain('read_parquet')
    // DuckDB's own macros are still among them.
    expect((await session.vocabulary()).functions.some((fn) => fn.kind === 'macro')).toBe(true)
  })
})

describe('the options DuckDB does not list for a database a script attached', () => {
  const reopenable = async (name: string): Promise<boolean | undefined> =>
    (await session.catalog()).find((database) => database.name === name)?.reopenable

  it('are not found in its path, its alias or a comment', async () => {
    const statements = [
      `attach ${quoted(join(dir, 'recovery_mode.duckdb'))} as r1`,
      `attach ${quoted(join(dir, 'c.duckdb'))} as recovery_mode`,
      `-- as the default_table setup does\nattach ${quoted(join(dir, 'd.duckdb'))} as d /* recovery_mode */`,
      `attach ${quoted(join(dir, 'default_table.duckdb'))}`
    ]
    for (const statement of statements) expect(end(await run(statement)).status).toBe('ok')
    for (const name of ['r1', 'recovery_mode', 'd', 'default_table']) expect(await reopenable(name)).toBeUndefined()
    await session.setReadOnly('d', true)
    expect((await session.catalog()).find((database) => database.name === 'd')?.readOnly).toBe(true)
  })

  it('are found in its list of options, however they are written', async () => {
    const path = join(dir, 'e.duckdb')
    expect(end(await run(`attach ${quoted(path)} as e; create table e.x as select 1 as v; detach e`)).status).toBe('ok')
    expect(end(await run(`attach if not exists ${quoted(path)} as e (READ_ONLY, "Default_Table" 'x')`)).status).toBe('ok')
    expect(await reopenable('e')).toBe(false)
    expect(end(await run(`attach ${quoted(join(dir, 'f.duckdb'))} (recovery_mode 'no_wal_writes')`)).status).toBe('ok')
    expect(await reopenable('f')).toBe(false)
  })

  it('are not put on a database another window attached while the ATTACH ran', async () => {
    const spied = session as unknown as { databaseOids: (connection: unknown) => Promise<unknown> }
    const original = spied.databaseOids.bind(session)
    let calls = 0
    vi.spyOn(spied, 'databaseOids').mockImplementation(async (connection) => {
      // Between the databases listed before the ATTACH and those after it, another window attaches one.
      if (++calls === 2) expect(end(await run(`attach ${quoted(join(dir, 'h.duckdb'))} as h`, 'other')).status).toBe('ok')
      return original(connection)
    })
    expect(end(await run(`attach ${quoted(join(dir, 'g.duckdb'))} as g (recovery_mode 'no_wal_writes')`)).status).toBe('ok')
    vi.restoreAllMocks()
    expect(await reopenable('g')).toBe(false)
    expect(await reopenable('h')).toBeUndefined()
  })
})

describe('a reopen turned down before it closed anything', () => {
  it('says so, for a database that is not attached, not a file, or attached with options it cannot repeat', async () => {
    const refusal = async (name: string): Promise<unknown> => session.setReadOnly(name, true).then(() => null, (error: unknown) => error)
    expect(wasUntouched(await refusal('gone'))).toBe(true)
    expect(end(await run("attach ':memory:' as m")).status).toBe('ok')
    expect(wasUntouched(await refusal('m'))).toBe(true)
    expect(end(await run(`attach ${quoted(join(dir, 'k.duckdb'))} as k (default_table 'x')`)).status).toBe('ok')
    const options = await refusal('k')
    expect(options).toBeInstanceOf(Error)
    expect(wasUntouched(options)).toBe(true)
  })

  it('says so when a window keeps it from closing the file', async () => {
    await session.attach({ path: join(dir, 'busy.duckdb'), readOnly: false, create: true })
    expect(end(await run('begin; create table busy.t(i int)', 'w')).status).toBe('ok')
    const error = await session.setReadOnly('busy', true).then(() => null, (failure: unknown) => failure)
    expect(String(error)).toMatch(/open transaction/)
    expect(wasUntouched(error)).toBe(true)
  })

  it('is not said of any other failure', () => {
    expect(wasUntouched(new Error('Could not open the file.'))).toBe(false)
    expect(wasUntouched('untouched')).toBe(false)
  })
})

describe('saving results as Parquet while the window is being asked about its transaction', () => {
  const sourced = async (): Promise<ResultSource> => {
    const [source] = sourcesOf(await run('select 42 as answer', 't'))
    return source!
  }

  it('stops, and gives the window no connection, when the window is closed meanwhile', async () => {
    const source = await sourced()
    const path = join(dir, 'closed.parquet')
    // The probe takes the tab at once, and the save waits for it.
    const asked = session.openTransaction('t')
    const saving = session.exportParquet({ tabId: 't', runId: 'save', source, path, part: `${path}.part` })
    session.closeTab('t')
    expect(await saving).toEqual({ rows: 0, cancelled: true })
    await asked
    expect(existsSync(path)).toBe(false)
    expect(readdirSync(dir)).toEqual([])
    expect(session.tabDatabaseList().map((tab) => tab.tabId)).not.toContain('t')
  })

  it('stops when it is cancelled meanwhile', async () => {
    const source = await sourced()
    const path = join(dir, 'cancelled.parquet')
    const asked = session.openTransaction('t')
    const saving = session.exportParquet({ tabId: 't', runId: 'save', source, path, part: `${path}.part` })
    session.cancel('t', 'save')
    expect(await saving).toEqual({ rows: 0, cancelled: true })
    await asked
    expect(existsSync(path)).toBe(false)
    // The window is still there, and free.
    expect(rowsOf(await run('select 1', 't'))).toEqual([[1]])
  })

  it('stops before it asks DuckDB anything, when the window is closed while a database is being opened', async () => {
    const source = await sourced()
    const path = join(dir, 'queued.parquet')
    const internals = session as unknown as {
      utility: (task: unknown) => Promise<unknown>
      connectionFor: (tabId: string, database?: string) => Promise<unknown>
    }
    // The attach is held up, as one that replays a large file's log is, and the save waits for it.
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    const utility = internals.utility.bind(session)
    const slow = vi.spyOn(internals, 'utility').mockImplementation(async (task) => {
      await held
      return utility(task)
    })
    const connected = vi.spyOn(internals, 'connectionFor')
    try {
      const attaching = session.attach({ path: join(dir, 'slow.duckdb'), readOnly: false, create: true })
      const saving = session.exportParquet({ tabId: 'u', runId: 'save', source, path, part: `${path}.part` })
      session.closeTab('u')
      release()
      expect(await saving).toEqual({ rows: 0, cancelled: true })
      await attaching
      expect(connected).not.toHaveBeenCalledWith('u', undefined)
      expect(existsSync(path)).toBe(false)
      expect(existsSync(`${path}.part`)).toBe(false)
      expect(session.tabDatabaseList().map((tab) => tab.tabId)).not.toContain('u')
    } finally {
      slow.mockRestore()
      connected.mockRestore()
    }
  })

  it('is still made once the question is answered', async () => {
    const source = await sourced()
    const path = join(dir, 'made.parquet')
    const asked = session.openTransaction('t')
    expect(await session.exportParquet({ tabId: 't', runId: 'save', source, path, part: `${path}.part` })).toEqual({
      rows: 1,
      cancelled: false
    })
    expect(await asked).toBe(false)
    expect(existsSync(path)).toBe(true)
  })
})
