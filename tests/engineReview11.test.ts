import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shutDown } from '../src/engine/closing'
import { EngineSession } from '../src/engine/session'
import {
  ENGINE_CLOSE_RISKS,
  ENGINE_CLOSE_RISKS_ANSWER,
  ENGINE_SHUTDOWN,
  ENGINE_SHUTDOWN_DONE,
  ENGINE_SHUTDOWN_PROGRESS
} from '../src/shared/protocol'
import type { CellValue, EngineEvent, ResultSource, RunEvent } from '../src/shared/protocol'

let dir: string
let session: EngineSession
let runCounter = 0

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

async function run(sql: string, tabId = 'tab', options: { plan?: 'estimated' | 'actual'; database?: string } = {}): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql, ...options }, (event) => events.push(event))
  return events
}

const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd
const rowsOf = (events: RunEvent[]): CellValue[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
const texts = (events: RunEvent[]): string[] => events.flatMap((event) => (event.type === 'message' ? [event.text] : []))
const errors = (events: RunEvent[]): string[] =>
  events.flatMap((event) => (event.type === 'message' && event.severity === 'error' ? [event.text] : []))
const planCount = (events: RunEvent[]): number => events.filter((event) => event.type === 'plan').length
const count = async (table: string, tabId = 'other'): Promise<number> => Number(rowsOf(await run(`select count(*) from ${table}`, tabId))[0][0])

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review11-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('Estimated plans inside a transaction', () => {
  it('plans nothing while a transaction is open, so that a statement that cannot be planned does not throw its changes away', async () => {
    expect(end(await run('create table t(i int)', 'a')).status).toBe('ok')
    expect(end(await run('begin; insert into t values (1), (2)', 'b')).status).toBe('ok')

    // The second statement refers to a table the first would make, so it cannot be planned.
    const estimated = await run('create table u as select 1 as x; select * from u', 'b', { plan: 'estimated' })
    expect(end(estimated).status).toBe('error')
    expect(planCount(estimated)).toBe(0)
    expect(errors(estimated)).toEqual([expect.stringContaining('open transaction, so nothing was planned')])
    expect(texts(estimated).some((text) => text.includes('no statement was executed'))).toBe(false)

    expect(await session.openTransaction('b')).toBe(true)
    const committed = await run('commit', 'b')
    expect(end(committed).status).toBe('ok')
    expect(texts(committed)).toEqual(['Commands completed successfully.'])
    expect(await count('t')).toBe(2)
  })

  it('still plans outside a transaction, and after the transaction has ended', async () => {
    expect(end(await run('create table t(i int)', 'b')).status).toBe('ok')
    expect(planCount(await run('select * from t', 'b', { plan: 'estimated' }))).toBe(1)
    expect(end(await run('begin; insert into t values (1); commit', 'b')).status).toBe('ok')
    const after = await run('select * from t; select * from nope', 'b', { plan: 'estimated' })
    expect(planCount(after)).toBe(1)
    expect(errors(after)).toEqual([expect.stringContaining('No plan for: select * from nope')])
  })

  it('says a failed transaction must be rolled back, and plans nothing in it', async () => {
    expect(end(await run('create table t(i int)', 'b')).status).toBe('ok')
    expect(end(await run('begin; insert into t values (1)', 'b')).status).toBe('ok')
    expect(end(await run('select * from nope', 'b')).status).toBe('error')
    const estimated = await run('select * from t', 'b', { plan: 'estimated' })
    expect(end(estimated).status).toBe('error')
    expect(planCount(estimated)).toBe(0)
    expect(errors(estimated)).toEqual([expect.stringContaining('has failed, so nothing was planned. Roll it back')])
    expect(end(await run('rollback', 'b')).status).toBe('ok')
    expect(planCount(await run('select * from t', 'b', { plan: 'estimated' }))).toBe(1)
  })
})

describe('COMMIT of a failed transaction', () => {
  it('is reported as the rollback DuckDB made of it, and stops the script there', async () => {
    expect(end(await run('create table t(i int)', 'a')).status).toBe('ok')
    expect(end(await run('begin; insert into t values (1), (2)', 'b')).status).toBe('ok')
    expect(end(await run('select * from nope', 'b')).status).toBe('error')

    const committed = await run('commit; insert into t values (3)', 'b')
    expect(end(committed).status).toBe('error')
    expect(texts(committed)).not.toContain('Commands completed successfully.')
    expect(errors(committed)).toEqual([expect.stringContaining('DuckDB rolled it back instead of committing it')])
    // The transaction is over, and the statement after the COMMIT was not run.
    expect(await session.openTransaction('b')).toBe(false)
    expect(await count('t')).toBe(0)
  })

  it('says nothing more of a COMMIT or END of a healthy transaction, or of a ROLLBACK of a failed one', async () => {
    expect(end(await run('create table t(i int)', 'a')).status).toBe('ok')
    expect(texts(await run('begin; insert into t values (1); commit', 'b')).slice(-1)).toEqual(['(1 row affected)'])
    expect(end(await run('begin transaction; insert into t values (2); end transaction', 'b')).status).toBe('ok')
    expect(await count('t')).toBe(2)
    expect(end(await run('begin; insert into t values (3)', 'b')).status).toBe('ok')
    expect(end(await run('select * from nope', 'b')).status).toBe('error')
    const rolledBack = await run('rollback', 'b')
    expect(end(rolledBack).status).toBe('ok')
    expect(texts(rolledBack)).toEqual(['Commands completed successfully.'])
    expect(await count('t')).toBe(2)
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

describe('saving as Parquet after what the query depended on has changed', () => {
  const save = (source: ResultSource, name: string, tabId = 'tab'): ReturnType<EngineSession['exportParquet']> =>
    session.exportParquet({
      tabId,
      runId: `export-${++runCounter}`,
      source,
      path: join(dir, name),
      part: join(dir, `${name}.part`),
      database: 'memory'
    })
  const sourcesOf = (events: RunEvent[]): ResultSource[] =>
    events.flatMap((event) => (event.type === 'resultStart' && event.source ? [event.source] : []))
  const parquets = (): string[] => readdirSync(dir).filter((name) => name.includes('parquet'))
  // In the order the file holds them.
  const rowsIn = async (name: string): Promise<CellValue[][]> =>
    rowsOf(await run(`select * from read_parquet('${join(dir, name).replaceAll('\\', '/')}')`, 'reader'))
  const path = (name: string): string => join(dir, name).replaceAll('\\', '/')

  it('is refused for a variable a later statement of the script set again, and saved once it holds what it did', async () => {
    const events = await run(`
      create table sales as select range as id, range % 3 as region from range(9);
      set variable r = 0;
      select id from sales where region = getvariable('r') order by id;
      set variable r = 1;
      select id from sales where region = getvariable('r') order by id`)
    expect(end(events).status).toBe('ok')
    const [first, second] = sourcesOf(events)
    await expect(save(first, 'first.parquet')).rejects.toThrow(/SET VARIABLE.*Run the query again/)
    expect(parquets()).toEqual([])
    expect(await save(second, 'second.parquet')).toEqual({ rows: 3, cancelled: false })
    expect(await rowsIn('second.parquet')).toEqual([['1'], ['4'], ['7']])
    // The same value again, of the same type, gives the rows the grid showed.
    expect(end(await run("set variable r = '0'")).status).toBe('ok')
    await expect(save(first, 'first.parquet')).rejects.toThrow(/SET VARIABLE/)
    expect(end(await run('set variable r = 0')).status).toBe('ok')
    expect(await save(first, 'first.parquet')).toEqual({ rows: 3, cancelled: false })
    expect(await rowsIn('first.parquet')).toEqual([['0'], ['3'], ['6']])
  })

  it('is refused for a variable set after a query that ran with none, and saved once it is reset', async () => {
    const events = await run("select coalesce(getvariable('v'), 'none') as v")
    const [source] = sourcesOf(events)
    expect(source.variables).toBeUndefined()
    expect(end(await run("set variable v = 'some'")).status).toBe('ok')
    await expect(save(source, 'v.parquet')).rejects.toThrow(/SET VARIABLE/)
    expect(end(await run('reset variable v')).status).toBe('ok')
    expect(await save(source, 'v.parquet')).toEqual({ rows: 1, cancelled: false })
    expect(await rowsIn('v.parquet')).toEqual([['none']])
  })

  it('is refused for a sort order another query window changed for every window, saying how to set it back', async () => {
    const events = await run('select range as x from range(3) order by x')
    expect(rowsOf(events)).toEqual([['0'], ['1'], ['2']])
    const [source] = sourcesOf(events)
    expect(end(await run("set default_order = 'desc'", 'other')).status).toBe('ok')
    await expect(save(source, 'order.parquet')).rejects.toThrow(
      /default_order set to 'ASCENDING', and it is now 'DESC'\. Run SET default_order = 'ASCENDING'/
    )
    expect(parquets()).toEqual([])
    expect(end(await run("set default_order = 'ASCENDING'", 'other')).status).toBe('ok')
    expect(await save(source, 'order.parquet')).toEqual({ rows: 3, cancelled: false })
    expect(await rowsIn('order.parquet')).toEqual([['0'], ['1'], ['2']])
  })

  it('is refused for the order of nulls and the collation changed since, and for integer division a later statement turned on', async () => {
    const nulls = sourcesOf(await run('select * from (values (1), (null), (2)) v(x) order by x'))[0]
    const words = sourcesOf(await run("select * from (values ('b'), ('A'), ('a')) v(s) order by s"))[0]
    expect(end(await run("set default_null_order = 'nulls_first'; set default_collation = 'nocase'", 'other')).status).toBe('ok')
    await expect(save(nulls, 'nulls.parquet')).rejects.toThrow(/default_(null_order|collation) set to/)
    await expect(save(words, 'words.parquet')).rejects.toThrow(/default_(null_order|collation) set to/)
    expect(end(await run("set default_null_order = 'nulls_last'; set default_collation = ''", 'other')).status).toBe('ok')
    expect(await save(nulls, 'nulls.parquet')).toEqual({ rows: 3, cancelled: false })

    const divided = await run('select 7 / 2 as q; set integer_division = true')
    expect(rowsOf(divided)).toEqual([[3.5]])
    await expect(save(sourcesOf(divided)[0], 'q.parquet')).rejects.toThrow(/integer_division set to 'false'.*SET integer_division = 'false'/)
    expect(parquets()).toEqual(['nulls.parquet'])
  })

  it('is refused for a database file detached and another attached under its name, whether the window is in it or names it', async () => {
    const made = await run(`
      attach '${path('b.duckdb')}' as b; create table b.main.t as select 'from b' as s; detach b;
      attach '${path('a.duckdb')}' as x; create table x.main.t as select 'from a' as s`)
    expect(end(made).status).toBe('ok')
    const named = sourcesOf(await run('select s from x.main.t'))[0]
    const inside = await run('use x; select s from t; use memory')
    expect(rowsOf(inside)).toEqual([['from a']])
    const [within] = sourcesOf(inside)
    expect(within.context).toBe('x.main')

    expect(end(await run(`detach x; attach '${path('b.duckdb')}' as X`, 'other')).status).toBe('ok')
    await expect(save(named, 'named.parquet')).rejects.toThrow(/the database x has been detached and another attached under its name/)
    expect(end(await run('use X', 'tab')).status).toBe('ok')
    await expect(save(within, 'within.parquet')).rejects.toThrow(/the database x has been detached/)
    expect(parquets()).toEqual([])
  })

  it('is refused for a database in memory attached again under its name, but not for a file reopened read-only', async () => {
    const made = await run(`
      attach ':memory:' as m; create table m.main.t as select 1 as n;
      attach '${path('f.duckdb')}' as f; create table f.main.t as select 2 as n`)
    expect(end(made).status).toBe('ok')
    const file = sourcesOf(await run('select n from f.main.t'))[0]
    // Reopening detaches the file and attaches it again from the same path, under the same name.
    await session.setReadOnly('f', true)
    expect(await save(file, 'file.parquet')).toEqual({ rows: 1, cancelled: false })
    expect(await rowsIn('file.parquet')).toEqual([[2]])

    const memory = sourcesOf(await run('select n from m.main.t'))[0]
    expect(end(await run("detach m; attach ':memory:' as m; create table m.main.t as select 9 as n", 'other')).status).toBe('ok')
    await expect(save(memory, 'memory.parquet')).rejects.toThrow(/the database m has been detached/)
    expect(parquets()).toEqual(['file.parquet'])
  })

  it('is told what changed by DuckDB, not by macros of the database the window is in', async () => {
    // Each gives another answer each time it is asked, which would refuse every save if it were asked.
    const made = await run(`
      create macro duckdb_settings() as table select 'default_order' as name, random()::varchar as value;
      create macro duckdb_variables() as table select random()::varchar as name, 1 as value, 'INTEGER' as type;
      create macro duckdb_databases() as table select 'memory' as database_name, random() as database_oid, null as path, 'duckdb' as type;
      create table sales as select range as id from range(3)`)
    expect(end(made).status).toBe('ok')
    const [source] = sourcesOf(await run('select * from sales'))
    expect(await save(source, 'sales.parquet')).toEqual({ rows: 3, cancelled: false })
    expect(end(await run('set variable v = 1')).status).toBe('ok')
    await expect(save(source, 'again.parquet')).rejects.toThrow(/SET VARIABLE/)
  })

  it('is not refused for databases attached or detached that are not under a name the query could have read', async () => {
    const made = await run(`attach ':memory:' as gone; create table sales as select range as id from range(3)`)
    expect(end(made).status).toBe('ok')
    const [source] = sourcesOf(await run('select * from sales'))
    expect(end(await run(`detach gone; attach ':memory:' as fresh`, 'other')).status).toBe('ok')
    expect(await save(source, 'sales.parquet')).toEqual({ rows: 3, cancelled: false })
  })
})

describe('actual plans when the profile cannot be written', () => {
  /** Takes away the folders the profiles of actual plans are written in, as something cleaning the temporary folder would. */
  const removeProfileFolders = (): void => {
    for (const name of readdirSync(tmpdir())) {
      if (name.startsWith(`queryworkshop-profiles-${process.pid}-`)) rmSync(join(tmpdir(), name), { recursive: true, force: true })
    }
  }
  const runWith = async (sql: string, onEvent: (event: RunEvent) => void, tabId = 'tab'): Promise<RunEvent[]> => {
    const events: RunEvent[] = []
    const emit = (event: RunEvent): void => {
      events.push(event)
      onEvent(event)
    }
    await session.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql, plan: 'actual' }, emit)
    return events
  }
  const plansOf = (events: RunEvent[]): string[] => events.flatMap((event) => (event.type === 'plan' ? [event.plan.sql] : []))

  it('writes the next profile in a folder made again, when the folder was taken away between statements', async () => {
    expect(end(await run('create table q(i bigint)')).status).toBe('ok')
    let removed = false
    const events = await runWith('select 1 as a; insert into q select 42 returning i; select 2 as b', (event) => {
      if (event.type === 'resultEnd' && !removed) {
        removed = true
        removeProfileFolders()
      }
    })
    expect(removed).toBe(true)
    expect(end(events).status).toBe('ok')
    expect(errors(events)).toEqual([])
    expect(rowsOf(events)).toEqual([[1], ['42'], [2]])
    expect(plansOf(events).some((sql) => /insert into q/.test(sql))).toBe(true)
    expect(await count('q')).toBe(1)
  })

  it('reports a change DuckDB failed for want of writing its profile as made, inside a transaction too, and runs on', async () => {
    expect(end(await run('create table q(i bigint)')).status).toBe('ok')
    // Taken away again and again while the script runs, as a long INSERT does its work.
    const timer = setInterval(removeProfileFolders, 5)
    let events: RunEvent[]
    try {
      const script = 'begin; insert into q select count(*) from range(300000000) t(i) where i % 7 = 3; select 2 as after'
      events = await runWith(script, () => undefined)
    } finally {
      clearInterval(timer)
    }
    expect(end(events).status).toBe('ok')
    expect(errors(events)).toEqual([])
    expect(texts(events)).toContainEqual(
      expect.stringMatching(/could not write its actual plan.*What it changes was changed, and it is part of the transaction.*Actual plans are off/s)
    )
    // The script went on after it.
    expect(rowsOf(events).at(-1)).toEqual([2])
    expect(await session.openTransaction('tab')).toBe(true)
    expect(end(await run('commit')).status).toBe('ok')
    expect(await count('q')).toBe(1)
  })

  it('keeps the rows of a query that had arrived when its profile could not be written, and says so', async () => {
    let removed = false
    const events = await runWith('select * from range(100000) t(i); select 3 as after', (event) => {
      if (event.type === 'rows' && !removed) {
        removed = true
        removeProfileFolders()
      }
    })
    expect(end(events).status).toBe('ok')
    expect(errors(events)).toEqual([])
    expect(texts(events)).toContainEqual(expect.stringMatching(/could not write its actual plan.*The grid has only the rows that had arrived/s))
    expect(rowsOf(events).at(-1)).toEqual([3])
    expect(plansOf(events)).toEqual([])
  })
})

describe("profiling_coverage = 'all'", () => {
  const sql = (path: string): string => path.replaceAll('\\', '/').replaceAll("'", "''")
  /** The statement DuckDB last wrote a profile for, in the file the user named. */
  const profiled = (path: string): string => (JSON.parse(readFileSync(path, 'utf8')) as { query: { sql: string } }).query.sql
  const plansOf = (events: RunEvent[]): string[] => events.flatMap((event) => (event.type === 'plan' ? [event.plan.sql] : []))

  it("shows no lookup of Query Workshop's own as a statement's actual plan, and leaves the user's coverage as it was", async () => {
    expect(end(await run("set profiling_coverage = 'all'")).status).toBe('ok')
    const events = await run("create table w(i int); attach ':memory:' as d9 (recovery_mode 'no_wal_writes'); select 7 as seven", 'tab', {
      plan: 'actual'
    })
    expect(end(events).status).toBe('ok')
    const plans = plansOf(events)
    expect(plans.filter((text) => /current_setting|profiling_|duckdb_databases|txid_current/i.test(text))).toEqual([])
    expect(plans.at(-1)).toBe('select 7 as seven')
    // A statement that changes the coverage itself has no plan of the settings made after it.
    const setting = await run("set profiling_coverage = 'all'; select 8 as eight", 'tab', { plan: 'actual' })
    expect(end(setting).status).toBe('ok')
    expect(plansOf(setting)).toEqual(['select 8 as eight'])
    expect(rowsOf(await run("select current_setting('profiling_coverage')"))).toEqual([['ALL']])
  })

  it("leaves the user's own profile file to what they ran, with actual plans taken meanwhile too", async () => {
    const mine = join(dir, 'mine.json')
    const set = await run(`set enable_profiling = 'json'; set profiling_output = '${sql(mine)}'; set profiling_coverage = 'all'`)
    expect(end(set).status).toBe('ok')
    expect(end(await run('select 42 as marker')).status).toBe('ok')
    expect(profiled(mine)).toBe('select 42 as marker')
    // Actual plans are written to a file of Query Workshop's, and the user's settings are put back after.
    const actual = await run('select 43 as marker', 'tab', { plan: 'actual' })
    expect(plansOf(actual)).toEqual(['select 43 as marker'])
    expect(profiled(mine)).toBe('select 42 as marker')
    expect(end(await run('select 44 as marker')).status).toBe('ok')
    expect(profiled(mine)).toBe('select 44 as marker')
    expect(rowsOf(await run("select current_setting('profiling_coverage')"))).toEqual([['ALL']])
    expect(profiled(mine)).toBe("select current_setting('profiling_coverage')")
  })

  it("leaves the user's own profile file alone as the window is asked about, moved and has plans estimated", async () => {
    const mine = join(dir, 'mine.json')
    const set = await run(`set enable_profiling = 'json'; set profiling_output = '${sql(mine)}'; set profiling_coverage = 'all'`)
    expect(end(set).status).toBe('ok')
    expect(end(await run("attach ':memory:' as d2", 'other')).status).toBe('ok')
    expect(end(await run('select 42 as marker')).status).toBe('ok')
    expect(await session.openTransaction('tab')).toBe(false)
    expect(profiled(mine)).toBe('select 42 as marker')
    expect(await session.useDatabase('tab', 'd2')).toBe('d2')
    expect(profiled(mine)).toBe('select 42 as marker')
    const estimated = await run('select 43 as marker', 'tab', { plan: 'estimated', database: 'd2' })
    expect(plansOf(estimated)).toEqual(['select 43 as marker'])
    expect(profiled(mine)).toBe('select 42 as marker')
  })

  it("leaves the user's own profile file alone as a database another window names, or is in, is detached", async () => {
    const mine = join(dir, 'mine.json')
    const set = await run(`set enable_profiling = 'json'; set profiling_output = '${sql(mine)}'; set profiling_coverage = 'all'`)
    expect(end(set).status).toBe('ok')
    expect(end(await run("attach ':memory:' as d2; attach ':memory:' as d3", 'other')).status).toBe('ok')
    // The window names d2 in its search path, which the detach takes out of it.
    expect(end(await run("set search_path = 'memory.main,d2.main'")).status).toBe('ok')
    expect(end(await run('select 42 as marker')).status).toBe('ok')
    expect(profiled(mine)).toBe('select 42 as marker')
    await session.detach('d2')
    expect(profiled(mine)).toBe('select 42 as marker')
    expect(rowsOf(await run("select current_setting('search_path')"))).toEqual([['memory.main']])

    // The window is in d3, which the detach moves it out of.
    expect(end(await run('use d3')).status).toBe('ok')
    expect(end(await run('select 43 as marker')).status).toBe('ok')
    expect(profiled(mine)).toBe('select 43 as marker')
    await session.detach('d3')
    expect(profiled(mine)).toBe('select 43 as marker')

    // And reopening a database read-only moves the window off it and back, with its search path.
    const path = join(dir, 'file.duckdb')
    await session.attach({ path, readOnly: false, create: true, alias: 'f' })
    expect(end(await run("use f; set search_path = 'f.main,memory.main'")).status).toBe('ok')
    expect(end(await run('select 44 as marker')).status).toBe('ok')
    expect(profiled(mine)).toBe('select 44 as marker')
    await session.setReadOnly('f', true)
    expect(profiled(mine)).toBe('select 44 as marker')
    expect(rowsOf(await run('select current_database()'))).toEqual([['f']])
  })
})

describe("saving as Parquet with the user's own profiling on", () => {
  const sql = (path: string): string => path.replaceAll('\\', '/').replaceAll("'", "''")
  const profiled = (path: string): string => (JSON.parse(readFileSync(path, 'utf8')) as { query: { sql: string } }).query.sql
  const save = (source: ResultSource, name: string): ReturnType<EngineSession['exportParquet']> =>
    session.exportParquet({
      tabId: 'tab',
      runId: `export-${++runCounter}`,
      source,
      path: join(dir, name),
      part: join(dir, `${name}.part`),
      database: 'memory'
    })
  const sourceOf = (events: RunEvent[]): ResultSource =>
    events.flatMap((event) => (event.type === 'resultStart' && event.source ? [event.source] : []))[0]

  it("leaves the user's profile file to the query they ran, whatever the coverage", async () => {
    const mine = join(dir, 'mine.json')
    expect(end(await run(`set enable_profiling = 'json'; set profiling_output = '${sql(mine)}'`)).status).toBe('ok')
    const first = await run('select 42 as marker')
    expect(profiled(mine)).toBe('select 42 as marker')
    expect(await save(sourceOf(first), 'first.parquet')).toEqual({ rows: 1, cancelled: false })
    expect(profiled(mine)).toBe('select 42 as marker')

    expect(end(await run("set profiling_coverage = 'all'")).status).toBe('ok')
    const second = await run('select 43 as marker')
    expect(profiled(mine)).toBe('select 43 as marker')
    expect(await save(sourceOf(second), 'second.parquet')).toEqual({ rows: 1, cancelled: false })
    expect(profiled(mine)).toBe('select 43 as marker')
    // And the user's profiling is still on.
    expect(end(await run('select 44 as marker')).status).toBe('ok')
    expect(profiled(mine)).toBe('select 44 as marker')
  })
})

describe('shutting down while a database is being opened', () => {
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  /** Reads a database file on its own, as the next start of the app would. */
  async function rowsIn(path: string, query: string): Promise<number> {
    const instance = await DuckDBInstance.create(path, { access_mode: 'READ_ONLY' })
    const connection = await instance.connect()
    try {
      return Number((await connection.runAndReadAll(query)).getRows()[0][0])
    } finally {
      connection.closeSync()
      instance.closeSync()
    }
  }

  it('writes the databases already open out of their .wal files before it waits for the one being opened', async () => {
    const path = join(dir, 'small.duckdb')
    await session.attach({ path, readOnly: false, create: true })
    expect(end(await run('create table small.t (i int); insert into small.t values (1), (2), (3)')).status).toBe('ok')
    expect(existsSync(`${path}.wal`)).toBe(true)

    // An attach of a database whose .wal is large, which DuckDB cannot be stopped in, is still under way.
    let opened = (): void => undefined
    const opening = new Promise<void>((resolve) => (opened = resolve))
    const pending = new Set<Promise<unknown>>([opening])
    void opening.then(() => pending.delete(opening))
    let shut = false
    const shutting = shutDown(session, pending).then(() => (shut = true))

    for (let tries = 0; tries < 250 && existsSync(`${path}.wal`); tries++) await sleep(20)
    // It used to wait for the attach first, and was killed meanwhile with the rows only in the .wal.
    expect(existsSync(`${path}.wal`)).toBe(false)
    expect(shut).toBe(false)
    opened()
    await shutting
    session = await EngineSession.open(':memory:')
    expect(await rowsIn(path, 'select count(*) from t')).toBe(3)
  })

  it('says it is still at work before and after each step and while it waits, so that it is not killed meanwhile', async () => {
    const path = join(dir, 'busy.duckdb')
    await session.attach({ path, readOnly: false, create: true })
    expect(end(await run('create table busy.t as select range as i from range(1000)')).status).toBe('ok')
    let opened = (): void => undefined
    const opening = new Promise<void>((resolve) => (opened = resolve))
    const pending = new Set<Promise<unknown>>([opening])
    void opening.then(() => pending.delete(opening))
    let isOpening = true
    void opening.then(() => (isOpening = false))
    const progress = vi.fn()
    const shutting = shutDown(session, pending, progress, () => isOpening)
    await sleep(100)
    // Once as it starts, and before and after writing the one database out.
    expect(progress.mock.calls.length).toBeGreaterThanOrEqual(3)
    const before = progress.mock.calls.length
    await sleep(2200)
    // And every second while it waits for the database being opened.
    expect(progress.mock.calls.length - before).toBeGreaterThanOrEqual(2)
    opened()
    await shutting
    session = await EngineSession.open(':memory:')
  })

  it('does not say it is at work while it waits only for a cancelled query to let go, so that one that never does is killed', async () => {
    // A cancelled run that does not unwind, and no database being opened or closed.
    let unwound = (): void => undefined
    const stuck = new Promise<void>((resolve) => (unwound = resolve))
    const pending = new Set<Promise<unknown>>([stuck])
    void stuck.then(() => pending.delete(stuck))
    const progress = vi.fn()
    const shutting = shutDown(session, pending, progress, () => false)
    await sleep(100)
    const before = progress.mock.calls.length
    await sleep(2200)
    expect(progress.mock.calls.length).toBe(before)
    unwound()
    await shutting
    session = await EngineSession.open(':memory:')
  })

  it('rolls back what a query window left open, and leaves what was committed in the file and not in a .wal', async () => {
    const path = join(dir, 'open.duckdb')
    await session.attach({ path, readOnly: false, create: true })
    expect(end(await run('create table open.t (i int); insert into open.t values (1)')).status).toBe('ok')
    expect(end(await run('begin; insert into open.t values (2)', 'left-open')).status).toBe('ok')
    expect(end(await run('insert into open.t values (3)', 'other')).status).toBe('ok')
    await shutDown(session, new Set())
    session = await EngineSession.open(':memory:')
    expect(existsSync(`${path}.wal`)).toBe(false)
    expect(await rowsIn(path, 'select count(*) from t')).toBe(2)
    expect(await rowsIn(path, 'select count(*) from t where i = 2')).toBe(0)
  })

  it('writes out a database that was being opened as it began, once it is open', async () => {
    const path = join(dir, 'late.duckdb')
    // Made and left with a .wal, as a database the app was ended with is.
    const maker = await EngineSession.open(':memory:')
    const instance = await DuckDBInstance.create(':memory:')
    const connection = await instance.connect()
    await connection.run(`attach '${path.replaceAll("'", "''")}' as late`)
    await connection.run('create table late.t as select range as i from range(10)')
    await connection.run('insert into late.t values (-1)')
    connection.closeSync()
    instance.closeSync()
    maker.close()

    // The attach is under way when the shutdown begins, and is waited for.
    let shutStarted = (): void => undefined
    const started = new Promise<void>((resolve) => (shutStarted = resolve))
    const attaching = started.then(() => session.attach({ path, readOnly: false, create: false }))
    const pending = new Set<Promise<unknown>>([attaching])
    void attaching.finally(() => pending.delete(attaching))
    const shutting = shutDown(session, pending)
    shutStarted()
    await shutting
    session = await EngineSession.open(':memory:')
    expect(existsSync(`${path}.wal`)).toBe(false)
    expect(await rowsIn(path, 'select count(*) from t')).toBe(11)
  })
})

describe("the engine's entry point while a database is being opened", () => {
  class FakePort {
    readonly posted: EngineEvent[] = []
    listener: (event: { data: unknown }) => void = () => undefined
    postMessage(event: EngineEvent): void {
      this.posted.push(event)
    }
    on(_event: 'message', listener: (event: { data: unknown }) => void): void {
      this.listener = listener
    }
    start(): void {}
    close(): void {}
  }

  const parent = process as unknown as { parentPort?: unknown }
  afterEach(() => {
    delete parent.parentPort
    vi.doUnmock('../src/engine/session')
    vi.resetModules()
    vi.restoreAllMocks()
  })

  /** Starts the entry point over a session whose attach waits until it is let go. */
  async function startEngine(): Promise<{
    send: (data: unknown) => void
    port: FakePort
    toMain: unknown[]
    attached: () => void
    calls: string[]
  }> {
    let onMessage: (message: { data: unknown; ports: FakePort[] }) => void = () => undefined
    const toMain: unknown[] = []
    parent.parentPort = {
      on: (_event: 'message', listener: typeof onMessage) => (onMessage = listener),
      postMessage: (message: unknown) => toMain.push(message)
    }
    let attached = (): void => undefined
    const calls: string[] = []
    const stub = {
      duckdbVersion: 'v1',
      database: 'memory',
      cancelAll: () => calls.push('cancelAll'),
      catalog: async () => [],
      vocabulary: async () => ({ keywords: [], functions: [] }),
      tabsInTransaction: async () => [],
      askedSoFar: () => 0,
      tabDatabaseList: () => [],
      attach: () => new Promise((resolve) => (attached = () => resolve({ name: 'big', path: 'big.duckdb', readOnly: false, alreadyAttached: false }))),
      checkpointAll: async (progress: () => void) => {
        calls.push('checkpointAll')
        progress()
        progress()
      },
      closeTabs: () => calls.push('closeTabs'),
      close: () => calls.push('close')
    }
    vi.resetModules()
    vi.doMock('../src/engine/session', () => ({ EngineSession: { open: async () => stub } }))
    await import('../src/engine/index')
    const port = new FakePort()
    onMessage({ data: null, ports: [port] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // A page that connects has the runs of the page before it cancelled; that is not part of what is tested.
    calls.length = 0
    return { send: (data) => onMessage({ data, ports: [] }), port, toMain, attached: () => attached(), calls }
  }

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

  it('counts a database being opened in what closing would lose, when asked the quick question', async () => {
    const engine = await startEngine()
    engine.port.listener({ data: { type: 'attach', requestId: 'r1', path: 'big.duckdb', readOnly: false, create: false } })
    await settle()
    engine.send({ type: ENGINE_CLOSE_RISKS, id: 1, quick: true })
    // Answered at once, before anything else is done.
    expect(engine.toMain).toContainEqual(expect.objectContaining({ type: ENGINE_CLOSE_RISKS_ANSWER, id: 1, databases: 1 }))

    engine.attached()
    await settle()
    engine.send({ type: ENGINE_CLOSE_RISKS, id: 3, quick: true })
    await settle()
    expect(engine.toMain).toContainEqual(expect.objectContaining({ type: ENGINE_CLOSE_RISKS_ANSWER, id: 3, databases: 0 }))
  })

  it('tells the main process it is still at work while it shuts down, and writes the open databases out first', async () => {
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const engine = await startEngine()
    engine.port.listener({ data: { type: 'attach', requestId: 'r1', path: 'big.duckdb', readOnly: false, create: false } })
    await settle()
    engine.send({ type: ENGINE_SHUTDOWN })
    await settle()
    const types = (): unknown[] => engine.toMain.map((message) => (message as { type: unknown }).type)
    expect(types()).toContain(ENGINE_SHUTDOWN_PROGRESS)
    expect(types()).not.toContain(ENGINE_SHUTDOWN_DONE)
    // Written out while the attach is still under way, and once more after it.
    expect(engine.calls).toEqual(['cancelAll', 'checkpointAll'])
    // And says so every second while the attach goes on.
    const progressed = (): number => types().filter((type) => type === ENGINE_SHUTDOWN_PROGRESS).length
    const before = progressed()
    await new Promise((resolve) => setTimeout(resolve, 1100))
    expect(progressed()).toBeGreaterThan(before)
    engine.attached()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(engine.calls).toEqual(['cancelAll', 'checkpointAll', 'closeTabs', 'checkpointAll', 'close'])
    expect(types().at(-1)).toBe(ENGINE_SHUTDOWN_DONE)
    expect(types().filter((type) => type === ENGINE_SHUTDOWN_PROGRESS).length).toBeGreaterThanOrEqual(6)
  })
})
