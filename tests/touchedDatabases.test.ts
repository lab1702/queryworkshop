import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { heldByLock, touchedBy } from '../src/engine/touched'
import type { RunTrace } from '../src/engine/touched'
import { splitBatches } from '../src/shared/batches'
import { scanSql } from '../src/shared/tokens'
import type { RunRequest } from '../src/shared/protocol'

let session: EngineSession
let runs = 0
/** How the last run of `shownBy` ended. */
let ended: string | undefined

const DATABASES = ['lite', 'my db', 'other', 'memory']

/**
 * Runs `sql` in a query window, and says which of DATABASES the run showed can be read. `cancelReading` cancels it
 * a moment after its first result has begun, when DuckDB is at work on the rows of it. The window is `tabId`, which
 * goes into `database` at its first run, and is in memory where not told.
 */
async function shownBy(
  sql: string,
  { cancelReading, plan, tabId = 'tab', database }: { cancelReading?: boolean; plan?: RunRequest['plan']; tabId?: string; database?: string } = {}
): Promise<string[]> {
  const runId = String(++runs)
  const running = session.run({ type: 'run', tabId, runId, sql, ...(plan ? { plan } : {}), ...(database ? { database } : {}) }, (event) => {
    if (event.type === 'runEnd') ended = event.status
    if (cancelReading && event.type === 'resultStart') setTimeout(() => session.cancel(tabId, runId), 50)
  })
  const touched = touchedBy(await running)
  return DATABASES.filter((name) => touched({ name, options: [] }))
}

beforeEach(async () => {
  session = await EngineSession.open(':memory:')
  await shownBy(
    "attach ':memory:' as lite; attach ':memory:' as \"my db\"; attach ':memory:' as other; " +
      'create table lite.one (a int); create table other.big (a int); insert into other.big values (1)'
  )
})

afterEach(() => session.close())

describe('the databases a run shows can be read', () => {
  it('are those its statements name, in any letter case or quoted', async () => {
    expect(await shownBy('select * from Lite.main.one; select * from "Other".main.big where false')).toEqual(['lite', 'other'])
    expect(await shownBy('create table "my db".t (a int); insert into "My DB".main.t values (1)')).toEqual(['my db'])
  })

  it('are those it checkpoints or copies, but not one it only goes into, which DuckDB does without reading it', async () => {
    expect(await shownBy('use lite; use memory')).toEqual([])
    expect(await shownBy('checkpoint other')).toEqual(['other'])
    expect(await shownBy('copy from database lite to "my db"')).toEqual(['lite', 'my db'])
  })

  it('are those SHOW TABLES FROM and DESCRIBE read, and all of them after SHOW ALL TABLES', async () => {
    expect(await shownBy('show tables from lite')).toEqual(['lite'])
    expect(await shownBy('show tables from "My DB"')).toEqual(['my db'])
    expect(await shownBy('describe lite.one')).toEqual(['lite'])
    expect(await shownBy('show all tables')).toEqual(DATABASES)
  })

  it('are told for each statement by itself, also where a GO line ends one', async () => {
    expect(await shownBy("attach ':memory:' as m1\nGO\nselect 0 as lite")).toEqual([])
    expect(await shownBy("attach ':memory:' as m2\ngo -- next\nselect 1 as lite;\nselect 2 as other")).toEqual([])
    expect(await shownBy("attach ':memory:' as m3\nGO\nshow tables from other")).toEqual(['other'])
  })

  it('are not those named only as a column, an alias, a schema, part of another name, or in a comment or a string', async () => {
    expect(await shownBy('select 0 as lite')).toEqual([])
    expect(await shownBy('select lite from (select 1 as lite) as other')).toEqual([])
    expect(await shownBy("select 'lite.one' as name, $$other.big$$ -- from lite.one\n/* lite.one */")).toEqual([])
    expect(await shownBy('create schema memory.lite; create table memory.lite.t (a int); select * from memory.lite.t')).toEqual(['memory'])
    expect(await shownBy("attach ':memory:' as elite; create table elite.lite (a int); select * from elite.lite")).toEqual([])
  })

  it('are not those of a table of the same name, which a database stands for only with a default table', async () => {
    // Only the window's own, which the table is made in.
    expect(await shownBy('create table lite (a int); insert into lite values (1); select * from lite join lite as x on true')).toEqual(['memory'])
  })

  it('are those of the statements that ran before one that failed, and those its error shows DuckDB read', async () => {
    // The error has the word lock in it, but says nothing of one; DuckDB read lite.four to know it has no such column.
    expect(await shownBy('create table lite.four (a int); select lock from lite.four')).toEqual(['lite'])
    // DuckDB read other to know that it has no such table, or that it has one already.
    expect(await shownBy('create table lite.five (a int); select * from other.missing')).toEqual(['lite', 'other'])
    expect(await shownBy('create table other.big (a int)')).toEqual(['other'])
    // And lite to know the columns of one.
    expect(await shownBy('select nope from lite.one')).toEqual(['lite'])
    expect(await shownBy('select one.nope from lite.one')).toEqual(['lite'])
  })

  it('are not those a failed statement names where its error came before DuckDB read them', async () => {
    // The name is taken, by the database that may be locked: the ATTACH never opened a file.
    expect(await shownBy("attach ':memory:' as lite")).toEqual([])
    // The column is missing from the table the rows were to go to, which DuckDB looked at before their source.
    expect(await shownBy('insert into other.big (nope) select a from lite.one')).toEqual(['other'])
    // The first query of a UNION failed before the second was bound.
    expect(await shownBy('select nope from other.big union all select a from lite.one')).toEqual(['other'])
    // Or the table it names is one of two of that name, and which it is is not known.
    await shownBy('create table other.one (a int)')
    expect(await shownBy('insert into other.one (nope) select a from lite.one')).toEqual([])
    expect(await shownBy('select * from lite.one where')).toEqual([])
    // A function, a type or a referenced table that is missing is looked for without reading the file.
    expect(await shownBy('select lite.one.a from other.big')).toEqual([])
    expect(await shownBy('select lite.nope()')).toEqual([])
    expect(await shownBy('create table other.t7 (a lite.mytype)')).toEqual([])
  })

  it('are those of the statements that ran before a cancel, but not of the one it stopped', async () => {
    const slow = 'select count(*) from other.big, range(10000000000) t(i) where i % 7 = 3'
    expect(await shownBy(`create table lite.six (a int); ${slow}`, { cancelReading: true })).toEqual(['lite'])
    expect(ended).toBe('cancelled')
    expect(await shownBy(slow, { cancelReading: true })).toEqual([])
    expect(ended).toBe('cancelled')
  })

  it('are all that a run names that ended without error, also one whose plans were only estimated', async () => {
    expect(await shownBy('select * from lite.one, other.big', { plan: 'estimated' })).toEqual(['lite', 'other'])
  })

  it('are found in a script of tens of megabytes only once one is asked about', () => {
    const sql = 'insert into lite.one values ' + Array.from({ length: 1_000_000 }, (_, i) => `(${i})`).join(', ') + '; select 1 as other'
    const made = performance.now()
    const touched = touchedBy({ done: [sql] })
    // Reading it takes about half a second; it would be done after every run, where nothing is left alone nearly always.
    expect(performance.now() - made).toBeLessThan(50)
    expect(touched({ name: 'lite', options: [] })).toBe(true)
    expect(touched({ name: 'other', options: [] })).toBe(false)
  })

  // The scripts are some hundred thousand words: reading them all takes about two seconds here and so ten on a
  // machine five times slower, and four times as many words take sixteen times as long where the work grows with
  // the square of the script, which is far beyond what noise does to a time of tens of milliseconds.
  it('are found in a time that grows as the script does, and not much beyond what splitting it into words takes', () => {
    /** The fastest of three times `work` takes. */
    const fastest = (work: () => unknown): number =>
      Math.min(
        ...[0, 1, 2].map(() => {
          const began = performance.now()
          work()
          return performance.now() - began
        })
      )
    /** How long a run of `trace` takes to say whether it read lite, and its script to be split into words, and batches where it has a GO line. */
    const timed = (trace: RunTrace): { reading: number; splitting: number } => {
      const sql = trace.done[0] ?? trace.failed?.sql ?? ''
      return {
        reading: fastest(() => touchedBy(trace)({ name: 'lite', options: [] })),
        splitting: fastest(() => (/^GO$/m.test(sql) ? splitBatches(sql).map((batch) => scanSql(batch.sql)) : scanSql(sql)))
      }
    }
    const rows = (count: number): string =>
      'insert into memory.big values ' + Array.from({ length: count }, (_, i) => `(${i}, 'name ${i}', ${i * 1.5})`).join(',\n')
    const calls = (count: number): string => 'select ' + Array.from({ length: count }, (_, i) => `coalesce(a${i}, b(${i}))`).join(', ') + ' from t'
    const goods = (count: number): string => 'select\n' + Array.from({ length: count }, (_, i) => `goods_${i},`).join('\n') + '\n1 from t'
    const nested = (depth: number): string => 'select ' + 'f(1, '.repeat(depth) + '1' + ')'.repeat(depth)
    const inLite = (sql: string): RunTrace => ({ done: [sql], database: 'lite' })
    const scripts: [string, (size: number) => RunTrace, number][] = [
      ['rows', (size) => inLite(rows(size)), 100_000],
      ['rows after a GO line', (size) => inLite('select 1\nGO\n' + rows(size)), 100_000],
      ['calls', (size) => inLite(calls(size)), 75_000],
      ['lines that start with a word such as goods_, which is no GO', (size) => inLite(goods(size)), 250_000],
      ['nested calls', (size) => inLite(nested(size)), 20_000],
      ['rows that failed', (size) => ({ done: [], failed: { sql: rows(size), error: 'Binder Error: Table "big" does not have a column with name "nope"' } }), 100_000]
    ]
    for (const [name, trace, size] of scripts) {
      const small = timed(trace(size / 4))
      const large = timed(trace(size))
      // Four times the script, and so some four times as long, with room for a busy machine; never sixteen. Below
      // 25 ms a slow runner's pauses outweigh the work, which a quadratic reading of these sizes takes seconds over.
      expect([name, large.reading < Math.max(25, small.reading) * 8]).toEqual([name, true])
      // Splitting into words, and into batches where there are some, is most of the work: the rest takes about as
      // long again at most. A second pass over the whole script, as parting one without a GO line into lines would
      // be, takes it to four times as long.
      expect([name, large.reading < Math.max(10, large.splitting) * 3]).toEqual([name, true])
    }
  }, 60_000)
})

describe('a window whose database is one of them', () => {
  const inLite = { tabId: 'lite window', database: 'lite' }

  it('shows it can be read by a statement whose first words read or write a table in it without naming the database', async () => {
    const statements = [
      'create table four (a int)',
      'insert into four values (1)',
      'update four set a = 2',
      'select * from four',
      'from four',
      'select * from lite.one, four',
      'create or replace view v as select 1 as a',
      'drop view if exists v',
      'delete from four',
      'show tables',
      'drop table four'
    ]
    for (const sql of statements) expect([sql, await shownBy(sql, inLite)]).toEqual([sql, ['lite']])
  })

  it('shows nothing of it by a statement after one that moves the window elsewhere with its search path', async () => {
    const moved = { tabId: 'moved window', database: 'lite' }
    expect(await shownBy("set search_path = 'other.main'; select * from big", moved)).toEqual([])
    expect(await shownBy("set schema = 'other.main'; select * from big", { tabId: 'moved again', database: 'lite' })).toEqual([])
  })

  it('shows nothing of it by one that reads no table there', async () => {
    const statements = [
      'select 0',
      'select 1 + 2 as lite',
      'select * from range(3)',
      'with one as (select 1 as a) select * from one',
      'select extract(year from d) from (select current_date as d)',
      'create temp table t (a int); insert into t values (1); select * from t',
      'select * from other.big'
    ]
    for (const sql of statements) expect([sql, await shownBy(sql, inLite)]).toEqual([sql, sql.includes('other') ? ['other'] : []])
  })

  it('shows nothing of it by one that works on a table elsewhere, whatever words come after its first ones', async () => {
    await shownBy('create table memory.base (id int, type varchar); create table memory.pk (a int primary key)')
    const statements = [
      'create table memory.t5 (id int, type varchar)',
      'alter table memory.base alter column id type bigint',
      'alter table memory.base rename column type to kind',
      'unpivot memory.pk on a into name k value v',
      'merge into memory.pk t using (select 5 as a) s on t.a = s.a when matched then update when not matched then insert',
      'with recursive t(n) using key (n) as (select 1 union select n + 1 from t where n < 3) select * from t'
    ]
    for (const sql of statements) {
      const shown = await shownBy(sql, inLite)
      // Each runs to its end, so it is what it read that counts, and not a failure.
      expect([sql, ended]).toEqual([sql, 'ok'])
      expect([sql, shown]).toEqual([sql, sql.includes('memory') ? ['memory'] : []])
    }
  })

  it('shows nothing of it by a statement that failed there, and of the one it went into by those after a USE', async () => {
    expect(await shownBy('select nope from one', inLite)).toEqual([])
    expect(await shownBy('use other; create table five (a int)', inLite)).toEqual(['other'])
  })
})

describe('a run that stopped on a lock', () => {
  const lockedOn = (held: string) => touchedBy({ done: ['create table lite.t (a int)', 'select * from other.big'], held })

  it('shows nothing of the databases the statement it stopped on names, and what it showed of the others', () => {
    const touched = lockedOn('select * from other.big')
    expect(touched({ name: 'lite', options: [] })).toBe(true)
    expect(touched({ name: 'other', options: [] })).toBe(false)
  })

  it('is told by the error of SQLite, DuckDB, Postgres or MySQL that says so, and not by the word lock', () => {
    const locks = [
      'Invalid Error: Failed to prepare query "SELECT 1": database is locked',
      'Invalid Error: database table is locked: one',
      'IO Error: Could not set lock on file "C:\\data\\sales.duckdb": Conflicting lock is held',
      'Invalid Error: Failed to execute query: ERROR:  could not obtain lock on relation "orders"',
      'Invalid Error: ERROR:  canceling statement due to lock timeout',
      'Invalid Error: ERROR:  deadlock detected',
      'Invalid Error: Failed to run query: Lock wait timeout exceeded; try restarting transaction',
      'Invalid Error: Deadlock found when trying to get lock; try restarting transaction'
    ]
    for (const error of locks) expect([error, heldByLock(error)]).toEqual([error, true])
    const others = [
      'Binder Error: Referenced column "lock" not found in FROM clause!',
      'Catalog Error: Table with name locks does not exist!',
      'Binder Error: Referenced column "deadlock" not found in FROM clause!',
      'Catalog Error: Schema with name locked does not exist!'
    ]
    for (const error of others) expect([error, heldByLock(error)]).toEqual([error, false])
  })
})
