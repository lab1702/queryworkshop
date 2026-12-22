/** Reopening a database read-only or read-write: which can be, what is refused, and what a failure leaves. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { wasUntouched } from '../src/engine/errors'
import { EngineSession } from '../src/engine/session'
import { end, inSession, quoted, rowsOf, texts } from './helpers/engineSession'

let dir: string
let session: EngineSession
const { run } = inSession(() => session)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-reopening-databases-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('whether a database can be reopened by its path', () => {
  it('is said of each database, as a plain attach of its path would find it', async () => {
    const quoted = (name: string): string => `'${join(dir, name).replaceAll('\\', '/')}'`
    await session.attach({ path: join(dir, 'plain.duckdb'), readOnly: false, create: true })
    await run(`attach ${quoted('enc.db')} as enc (encryption_key 'abc')`, 'setup')
    await run(`attach ${quoted('small.db')} as small (block_size 16384)`, 'setup')
    const reopenable = Object.fromEntries((await session.catalog()).map((database) => [database.name, database.reopenable]))
    // A key and options cannot be repeated by the app, which attaches only the path, so it must not remember them.
    expect(reopenable).toEqual({ memory: undefined, plain: undefined, enc: false, small: false })
  })
})

describe('the order the databases are listed in', () => {
  it("is the session's own first, then the others by name whatever the case, also after one is reopened", async () => {
    for (const alias of ['zebra', 'Berlin', 'aachen', 'ålesund', 'Zagreb']) {
      await session.attach({ path: join(dir, `${alias}.duckdb`), readOnly: false, create: true, alias })
    }
    const listed = async (): Promise<string[]> => (await session.catalog()).map(({ name, readOnly }) => (readOnly ? `${name} read-only` : name))
    expect(await listed()).toEqual(['memory', 'aachen', 'Berlin', 'Zagreb', 'zebra', 'ålesund'])
    await session.setReadOnly('Berlin', true)
    expect(await listed()).toEqual(['memory', 'aachen', 'Berlin read-only', 'Zagreb', 'zebra', 'ålesund'])
    await session.setReadOnly('Berlin', false)
    expect(await listed()).toEqual(['memory', 'aachen', 'Berlin', 'Zagreb', 'zebra', 'ålesund'])
  })
})

describe('a write to a database attached read-only', () => {
  it('is refused in the name of the statement the user wrote', async () => {
    const { name } = await session.attach({ path: join(dir, 'db.duckdb'), readOnly: false, create: true, alias: 'db' })
    expect(end(await run(`create table ${name}.main.x(a int)`)).status).toBe('ok')
    await session.setReadOnly(name, true)
    for (const [sql, type] of [
      ['insert into db.main.x values (1)', 'INSERT'],
      ['delete from db.main.x', 'DELETE'],
      ['create table db.main.y(a int)', 'CREATE'],
      ['drop table db.main.x', 'DROP']
    ]) {
      const events = await run(sql)
      expect(end(events).status).toBe('error')
      expect(texts(events).join('\n')).toContain(`Cannot execute statement of type "${type}" on database "db"`)
    }
  })

  it('still names an EXECUTE the user wrote', async () => {
    await session.attach({ path: join(dir, 'db.duckdb'), readOnly: false, create: true, alias: 'db' })
    await run('create table db.main.x(a int)')
    await run('prepare put as insert into db.main.x values (1)')
    await session.setReadOnly('db', true)
    const events = await run('execute put')
    expect(end(events).status).toBe('error')
    expect(texts(events).join('\n')).toMatch(/statement of type "(EXECUTE|INSERT)"/)
  })
})

describe('reopening a database whose file cannot be opened again either way', () => {
  it('takes it out of the search path of the other query windows, as a detach does', async () => {
    await session.attach({ path: join(dir, 'sales.duckdb'), readOnly: false, create: true, alias: 'sales' })
    expect(end(await run("set search_path = 'memory.main,sales.main'", 't2')).status).toBe('ok')
    // Stands in for a drive that has dropped: every ATTACH on the utility connection fails.
    const internals = session as unknown as { utilityConnection: { run: (sql: string) => Promise<unknown> } }
    const utility = internals.utilityConnection
    const realRun = utility.run.bind(utility)
    utility.run = (sql: string) => (/^ATTACH/i.test(sql) ? Promise.reject(new Error('IO Error: the drive is gone')) : realRun(sql))
    await expect(session.setReadOnly('sales', true)).rejects.toThrow(/the drive is gone/)
    utility.run = realRun
    expect((await session.catalog()).map((database) => database.name)).not.toContain('sales')
    // Not "Catalog "sales" does not exist!" for a query that has nothing to do with it.
    const events = await run('select * from range(1)', 't2')
    expect(end(events).status).toBe('ok')
    expect(rowsOf(events)).toEqual([['0']])
  })

  it('leaves the search path alone when the database could be put back as it was', async () => {
    await session.attach({ path: join(dir, 'sales.duckdb'), readOnly: false, create: true, alias: 'sales' })
    expect(end(await run("set search_path = 'memory.main,sales.main'", 't2')).status).toBe('ok')
    const internals = session as unknown as { utilityConnection: { run: (sql: string) => Promise<unknown> } }
    const utility = internals.utilityConnection
    const realRun = utility.run.bind(utility)
    // Only the read-only one fails: the database is attached again as it was.
    utility.run = (sql: string) => (/^ATTACH.*READ_ONLY/i.test(sql) ? Promise.reject(new Error('IO Error: no')) : realRun(sql))
    await expect(session.setReadOnly('sales', true)).rejects.toThrow(/no/)
    utility.run = realRun
    const path = await run("select current_setting('search_path') as p", 't2')
    expect(rowsOf(path)).toEqual([['memory.main,sales.main']])
  })
})

describe('a database a script attached with options DuckDB does not list', () => {
  for (const option of ["DEFAULT_TABLE 'x'", "RECOVERY_MODE 'no_wal_writes'"]) {
    it(`is neither reopened nor remembered when attached with ${option.split(' ')[0]}`, async () => {
      const path = join(dir, 'd5.duckdb').replaceAll("'", "''")
      const made = await run(`attach '${path}' as d5 (${option}); create table d5.x as select 42 as v`)
      expect(end(made).status).toBe('ok')
      await expect(session.setReadOnly('d5', true)).rejects.toThrow(/cannot repeat/)
      const d5 = (await session.catalog()).find((database) => database.name === 'd5')
      expect(d5?.reopenable).toBe(false)
      expect(d5?.readOnly).toBe(false)
      if (option.startsWith('DEFAULT_TABLE')) expect(rowsOf(await run('select * from d5'))).toEqual([[42]])
    })
  }

  it('is reopenable again once it is attached anew without them', async () => {
    const path = join(dir, 'd5.duckdb').replaceAll("'", "''")
    expect(end(await run(`attach '${path}' as d5 (DEFAULT_TABLE 'x'); detach d5; attach '${path}' as d5`)).status).toBe('ok')
    const d5 = (await session.catalog()).find((database) => database.name === 'd5')
    expect(d5?.reopenable).toBeUndefined()
    await session.setReadOnly('d5', true)
  })

  it('does not hold back one attached plainly', async () => {
    const path = join(dir, 'plain.duckdb').replaceAll("'", "''")
    expect(end(await run(`attach '${path}' as plain`)).status).toBe('ok')
    expect((await session.catalog()).find((database) => database.name === 'plain')?.reopenable).toBeUndefined()
    await session.setReadOnly('plain', true)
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
