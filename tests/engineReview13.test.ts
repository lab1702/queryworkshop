import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shutDown } from '../src/engine/closing'
import { EngineSession } from '../src/engine/session'
import type { CellValue, ExportResult, ResultSource, RunEvent, RunRequest } from '../src/shared/protocol'

// What finishing a saved file waits for, where a test has something happen meanwhile; it is finished as usual otherwise.
const finishing = vi.hoisted(() => ({ before: undefined as (() => Promise<void>) | undefined }))
vi.mock('../src/main/finishFile', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/finishFile')>()
  return {
    ...real,
    finishFile: async (part: string, path: string, moved?: () => void): Promise<void> => {
      await finishing.before?.()
      return real.finishFile(part, path, moved)
    }
  }
})

let dir: string
let session: EngineSession
let runCounter = 0

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

async function run(sql: string, tabId = 'tab', more: Partial<RunRequest> = {}, onEvent?: (event: RunEvent, runId: string) => void): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  const runId = `run-${++runCounter}`
  await session.run({ type: 'run', tabId, runId, sql, ...more }, (event) => {
    events.push(event)
    onEvent?.(event, runId)
  })
  return events
}

const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd
const rowsOf = (events: RunEvent[]): CellValue[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
const messages = (events: RunEvent[], severity?: 'info' | 'error'): string[] =>
  events.flatMap((event) => (event.type === 'message' && (severity === undefined || event.severity === severity) ? [event.text] : []))
const sourceOf = (events: RunEvent[]): ResultSource =>
  events.flatMap((event) => (event.type === 'resultStart' && event.source ? [event.source] : []))[0]
/** A path as a SQL string literal, with forward slashes, which DuckDB takes on Windows too. */
const quoted = (path: string): string => `'${path.replaceAll('\\', '/').replaceAll("'", "''")}'`

async function open(rowLimit?: number): Promise<void> {
  session = await EngineSession.open(':memory:', { rowLimit })
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review13-'))
  await open()
})

afterEach(() => {
  finishing.before = undefined
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

/** Runs `sql` in `tab` and saves its first result as Parquet to `path`. */
async function save(sql: string, path: string, more: { file?: string | null; tabId?: string } = {}): Promise<ExportResult> {
  const tabId = more.tabId ?? 'tab'
  const source = sourceOf(await run(sql, tabId))
  return session.exportParquet({ tabId, runId: `save-${++runCounter}`, source, path, part: `${path}.0123456789ab.part`, ...more })
}

describe('a result cut off at the row limit', () => {
  /** Work for many seconds, on every processor there is, of which none of the first rows needs any. */
  const HEAVY = 'select (sum(range % 7) % 1000)::int from range(20000000000)'

  beforeEach(async () => {
    session.close()
    await open(10_000)
    expect(end(await run('create table sales as select range::int x from range(3000000); create table t(x int)')).status).toBe('ok')
  })

  it('does not hold the engine up with the rest of a query, whose rows nobody will see', async () => {
    let last = performance.now()
    let gap = 0
    const beat = setInterval(() => {
      gap = Math.max(gap, performance.now() - last)
      last = performance.now()
    }, 10)
    const events = await run(`select x from sales union all ${HEAVY}`)
    gap = Math.max(gap, performance.now() - last)
    clearInterval(beat)
    expect(end(events).status).toBe('ok')
    expect(messages(events)).toEqual(['(first 10,000 rows shown; the result was cut off at the row limit)'])
    // Run to its end, the query takes many times this long.
    expect(gap).toBeLessThan(3000)
    expect(end(events).elapsedMs).toBeLessThan(3000)
    // The same in a transaction, which is as it was.
    expect(end(await run(`begin; insert into t values (1); select x from sales union all ${HEAVY}; insert into t values (2)`)).status).toBe('ok')
    expect(end(await run('commit')).status).toBe('ok')
    expect(rowsOf(await run('select x from t order by x'))).toEqual([[1], [2]])
  }, 120_000)

  it('keeps what a query changes that hands back more rows than are shown', async () => {
    const changing = 'with added as (insert into t select x from sales returning x) select x from added'
    expect(messages(await run(changing))).toEqual(['(first 10,000 rows shown; the result was cut off at the row limit)'])
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[3000000]])
    // In a transaction DuckDB would take back all of it, and a COMMIT would not say so.
    expect(end(await run(`begin; insert into t values (-1); ${changing}; commit`)).status).toBe('ok')
    expect(rowsOf(await run('select count(*)::int, min(x) from t'))).toEqual([[6000001, -1]])
    // So is a TRUNCATE that comes after something with a result of its own.
    const copied = quoted(join(dir, 'copied.csv'))
    expect(end(await run(`with c as (copy (select 1) to ${copied} (return_files true)), d as (truncate t) select x from sales`)).status).toBe('ok')
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[0]])
    expect(end(await run('insert into t values (1)')).status).toBe('ok')
    // So it is for the statements that say what they changed.
    expect(end(await run('delete from t returning x')).status).toBe('ok')
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[0]])
  }, 60_000)

  it('reads on for no query that only has such a word as a name', async () => {
    const events = await run("begin; insert into t values (1); select case when x = 2900000 then error('x') else x end as update from sales; commit")
    expect(end(events).status).toBe('ok')
    expect(rowsOf(await run('select x from t'))).toEqual([[1]])
    // One with a WITH of its own is still seen to change something.
    await run('with added as (with source as (select x from sales) insert into t select x from source returning x) select x from added')
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[3000001]])
  }, 60_000)

  it('lets a cancel stop what such a query still has to do, and the engine answer other windows meanwhile', async () => {
    let other: Promise<RunEvent[]> | undefined
    let finished = false
    let answeredFirst = false
    const events = await run(
      `with added as (insert into t select x from sales limit 5 returning x) select x from sales union all select x from added union all ${HEAVY}`,
      'tab',
      {},
      (event, runId) => {
        if (event.type !== 'resultEnd') return
        other = run('select 7', 'other').then((answer) => {
          answeredFirst = !finished
          session.cancel('tab', runId)
          return answer
        })
      }
    )
    finished = true
    expect(rowsOf(await other!)).toEqual([[7]])
    expect(answeredFirst).toBe(true)
    expect(end(events).status).toBe('cancelled')
    expect(messages(events).at(-1)).toBe('Query was cancelled by user.')
    expect(end(events).elapsedMs).toBeLessThan(10_000)
    // Stopped, it has changed nothing.
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[0]])
  }, 120_000)

  it('says what a cancel that comes once the grid is full leaves of a change', async () => {
    const cancel = (event: RunEvent, runId: string): void => {
      if (event.type === 'resultEnd') session.cancel('tab', runId)
    }
    // Made as a whole before its first row comes, the change of a statement that is not a query cannot be stopped.
    const inserted = await run('insert into t select x from sales returning x; delete from t', 'tab', {}, cancel)
    expect(messages(inserted)).toContainEqual(expect.stringMatching(/^Cancelled while the rows .* and it is committed: the cancel undid none of it\./))
    expect(end(inserted).status).toBe('cancelled')
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[3000000]])
    const query = await run('with gone as (delete from t returning x) select x from gone', 'tab', {}, cancel)
    expect(end(query).status).toBe('cancelled')
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[3000000]])
  }, 60_000)
})

describe('a query that also changes data, without RETURNING', () => {
  const rows = async (): Promise<CellValue[][]> => rowsOf(await run('select a from t order by a', 'other'))
  const info = (events: RunEvent[]): string[] => messages(events, 'info')

  beforeEach(async () => {
    expect(end(await run('create table t as select unnest([1, 2, 3])::int as a; create table s as select unnest([7, 8])::int as x')).status).toBe('ok')
  })

  it.each([
    ['delete from t', []],
    ['truncate t', []],
    ['insert into t select 5', [[1], [2], [3], [5]]],
    ['update t set a = a + 10', [[11], [12], [13]]]
  ])('shows its rows, and not a count of none affected: %s', async (change, left) => {
    const events = await run(`with changed as (${change}) select x from s order by x`)
    expect(rowsOf(events)).toEqual([[7], [8]])
    expect(info(events)).toEqual(['(2 rows)'])
    expect(await rows()).toEqual(left)
  })

  it('shows them for an EXECUTE of one too, and the count for an EXECUTE of a statement that has no rows', async () => {
    await run('prepare gone as with g as (delete from t where a = 1) select x from s order by x; prepare plain as delete from t')
    const gone = await run('execute gone')
    expect(rowsOf(gone)).toEqual([[7], [8]])
    expect(info(gone)).toEqual(['(2 rows)'])
    const plain = await run('execute plain')
    expect(plain.some((event) => event.type === 'resultStart')).toBe(false)
    expect(info(plain)).toEqual(['(2 rows affected)'])
  })

  it('shows its columns where it finds no rows, and each result of a script in its own grid', async () => {
    const events = await run('with g as (delete from t) select x from s where false; select 1 as one; delete from s')
    expect(events.flatMap((event) => (event.type === 'resultStart' ? [[event.resultId, event.columns[0].name]] : []))).toEqual([
      [0, 'x'],
      [1, 'one']
    ])
    expect(info(events)).toEqual(['(0 rows)', '(1 row)', '(2 rows affected)'])
  })

  it('keeps the change where its rows are cut off, also in a transaction', async () => {
    session.close()
    await open(2)
    await run('create table t as select 1 as a')
    const events = await run('begin; with g as (delete from t) select x from range(100000) r(x); commit')
    expect(rowsOf(events)).toEqual([['0'], ['1']])
    expect(info(events)).toContain('(first 2 rows shown; the result was cut off at the row limit)')
    expect(await rows()).toEqual([])
  })

  it('says that the change stands when it is cancelled while its rows come', async () => {
    const events = await run('with g as (delete from t) select x from range(100000) r(x)', 'tab', {}, (event, runId) => {
      if (event.type === 'rows') session.cancel('tab', runId)
    })
    expect(info(events)).toContainEqual(expect.stringMatching(/^Cancelled while the rows .* had already been made, and it is committed: the cancel undid none of it\./))
    expect(await rows()).toEqual([])
  })

  it('is not run a second time to save it as Parquet', async () => {
    const path = join(dir, 'gone.parquet')
    const source = sourceOf(await run('with g as (insert into t select 5) select x from s'))
    await expect(
      session.exportParquet({ tabId: 'tab', runId: 'save', source, path, part: `${path}.0123456789ab.part` })
    ).rejects.toThrow('This query changes something when it runs, so it cannot be run again to save as Parquet.')
    expect(await rows()).toEqual([[1], [2], [3], [5]])
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('an INTERVAL saved as Parquet', () => {
  const back = async (path: string): Promise<CellValue[][]> => rowsOf(await run(`select * from read_parquet(${quoted(path)})`, 'reader'))

  it('keeps every digit, as text, and is said to be saved so', async () => {
    const path = join(dir, 'took.parquet')
    const sql =
      "select 1 id, timestamp '2024-05-01 10:00:00.250731' - timestamp '2024-04-30 09:59:58.000019' took, interval '1 microsecond' tiny, " +
      "-interval '3 days' back, interval '1 year 2 months' long"
    const shown = rowsOf(await run(sql))
    expect(await save(sql, path)).toEqual({
      rows: 1,
      cancelled: false,
      retyped: ['took', 'tiny', 'back', 'long'].map((column) => ({ column, from: 'INTERVAL', to: 'VARCHAR' }))
    })
    expect(await back(path)).toEqual(shown)
    expect(shown[0].slice(1, 3)).toEqual(['1 day 00:00:02.250712', '00:00:00.000001'])
    // And it is the same INTERVAL again once cast back.
    expect(rowsOf(await run(`select took::interval = (${sql.replace(/^select 1 id, (.*) took,.*$/, 'select $1')}) from read_parquet(${quoted(path)})`))).toEqual([[true]])
  })

  it('also inside a list, an array, a struct, a map or a union, and one of a type of its own', async () => {
    expect(end(await run('create type wait as interval')).status).toBe('ok')
    const one = "interval '1 microsecond'"
    const sql =
      `select [${one}] l, array_value(${one}, ${one}) a, {'i': ${one}, 'n': 5} s, map([${one}], [[${one}]]) m, ` +
      `union_value(u := ${one}) u, row(${one}, 1) r, (${one})::wait w`
    const shown = rowsOf(await run(sql))
    const path = join(dir, 'nested.parquet')
    const saved = await save(sql, path)
    expect(saved.retyped?.map(({ column }) => column)).toEqual(expect.arrayContaining(['l', 'a', 's', 'm', 'r', 'w']))
    const [l, , s, m, , r, w] = (await back(path))[0]
    const [L, , S, M, , , W] = shown[0]
    expect([l, s, m, w]).toEqual([L, S, M, W])
    expect(JSON.stringify(r)).toContain('00:00:00.000001')
    expect(JSON.stringify(await back(path)).match(/00:00:00\.000001/g)).toHaveLength(9)
  })
})

describe('an estimated plan', () => {
  const estimated = (sql: string): Promise<RunEvent[]> => run(sql, 'tab', { plan: 'estimated' })
  const plans = (events: RunEvent[]): number => events.filter((event) => event.type === 'plan').length

  it('runs no part of a PIVOT without an IN list, wherever it is, and says why it has no plan', async () => {
    expect(end(await run('create sequence sq; create table t(k int, v int)')).status).toBe('ok')
    const pivot = "pivot (select nextval('sq') k, 1 v) on k using sum(v)"
    for (const sql of [pivot, `select * from (${pivot})`, `with p as (${pivot}) select * from p`, `create table made as ${pivot}`, `explain analyze ${pivot}`]) {
      const events = await estimated(`${sql}; select 1`)
      expect(end(events).status).toBe('ok')
      expect(plans(events)).toBe(1)
      expect(messages(events, 'error')).toEqual([])
      expect(messages(events)).toEqual([
        expect.stringMatching(/^No plan for: .*\nIt has a PIVOT that does not list its values in IN \(\.\.\.\)\. .* an estimated plan runs nothing\.$/),
        '(1 estimated plan; no statement was executed)'
      ])
    }
    expect(rowsOf(await run("select count(*)::int from duckdb_types() where type_name like '%pivot%'"))).toEqual([[0]])
    expect(rowsOf(await run("select nextval('sq')::int"))).toEqual([[1]])
    // With the values listed there is nothing to be run first.
    expect(plans(await estimated('pivot t on k in (1, 2) using sum(v); select * from t pivot (sum(v) for k in (1, 2))'))).toBe(2)
  })

  it('passes over a COMMENT ON and a COPY FROM DATABASE, which have none, as over an ATTACH', async () => {
    expect(end(await run("create table t(a int); attach ':memory:' as d2")).status).toBe('ok')
    const events = await estimated("comment on table t is 'x'; comment on column t.a is 'y'; copy from database memory to d2; copy t to 'x.csv'; select a from t")
    expect(end(events).status).toBe('ok')
    expect(plans(events)).toBe(2)
    expect(messages(events)).toEqual([
      "No plan for: comment on table t is 'x'\nCOMMENT statements have no plan to estimate.",
      "No plan for: comment on column t.a is 'y'\nCOMMENT statements have no plan to estimate.",
      'No plan for: copy from database memory to d2\nCOPY FROM DATABASE statements have no plan to estimate.',
      '(2 estimated plans; no statement was executed)'
    ])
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

it("lists databases, tables and columns, and scripts them, the same whatever another window's default_order", async () => {
  const setup =
    "attach ':memory:' as b; attach ':memory:' as a; create table people(id int, first_name text, last_name text, age int); create table animals(z int, a int); " +
    'create index by_name on people(first_name); create index by_age on people(age); create macro m(x) as x, (x, y) as x + y; create macro d(x) as x'
  expect(end(await run(setup)).status).toBe('ok')
  const everything = async (): Promise<unknown> => {
    const of = { database: 'memory', schema: 'main', name: 'people' }
    const scripts: string[] = []
    for (const action of ['select', 'insert', 'summarize', 'create'] as const) scripts.push(await session.script({ ...of, action }))
    return { catalog: await session.catalog(), vocabulary: await session.vocabulary(), scripts }
  }
  const before = await everything()
  expect(end(await run("set default_order = 'DESC'", 'other')).status).toBe('ok')
  expect(rowsOf(await run('select x from (values (1), (2)) v(x) order by x', 'other'))).toEqual([[2], [1]])
  expect(await everything()).toEqual(before)
})

describe('the line of an error, where only what was selected is run or formatted', () => {
  // Lines 5 to 7 of the script, and after them lines 20 to 22.
  const sql = 'select 1\nGO\nselect from from\nGO\nselect 2\nGO\nselect from from'
  const pieces = [
    { line: 1, script: 5 },
    { line: 5, script: 20 }
  ]

  it("is the script's in the error of a run", async () => {
    expect(messages(await run(sql, 'tab', { pieces }), 'error')).toEqual([expect.stringMatching(/\nLINE 7: select from from\n/)])
    const second = sql.replace('select from from', 'select 3')
    expect(messages(await run(second, 'tab', { pieces }), 'error')).toEqual([expect.stringMatching(/\nLINE 22: select from from\n/)])
    expect(messages(await run(sql), 'error')).toEqual([expect.stringMatching(/\nLINE 3: select from from\n/)])
  })

  it('is that of its batch where the error names no line', async () => {
    const failing = sql.replace('select from from', "select error('no')")
    expect(messages(await run(failing, 'tab', { pieces }), 'error')).toEqual([expect.stringMatching(/^Batch starting at line 7:\n/)])
  })

  it("is the script's line in what could not be formatted", async () => {
    const { problems } = await session.format(sql, pieces)
    expect(problems).toEqual([expect.stringMatching(/^Batch starting at line 7: /), expect.stringMatching(/^Batch starting at line 22: /)])
    expect(problems[1]).toContain('\nLINE 22: select from from\n')
    expect((await session.format(sql)).problems[0]).toMatch(/^Batch starting at line 3: /)
  })
})

describe('a Parquet file saved over one that is there', () => {
  it('is refused before any work is done when that one cannot be written, and leaves nothing behind', async () => {
    const path = join(dir, 'out.parquet')
    writeFileSync(path, 'old')
    chmodSync(path, 0o444)
    try {
      // The query would fail if it were run again: what is said is about the file.
      const source = { ...sourceOf(await run('select 1 a')), sql: "select error('it was run')" }
      const saving = session.exportParquet({ tabId: 'tab', runId: 'save', source, path, part: `${path}.0123456789ab.part` })
      const said = await saving.then(
        () => 'saved',
        (error: Error) => error.message
      )
      // Whoever may write any file, as root may, is not refused by its mode.
      if (process.getuid?.() !== 0) {
        expect(said).toMatch(/read-only/)
        expect(said).not.toMatch(/EPERM|EACCES|\.part/)
      }
      expect(readFileSync(path, 'utf8')).toBe('old')
      expect(readdirSync(dir)).toEqual(['out.parquet'])
    } finally {
      chmodSync(path, 0o666)
    }
  })

  it('stays the same file on Windows, and keeps its permissions elsewhere', async () => {
    const path = join(dir, 'out.parquet')
    writeFileSync(path, 'old')
    if (process.platform !== 'win32') chmodSync(path, 0o600)
    const before = statSync(path)
    expect(await save('select 1 a', path)).toEqual({ rows: 1, cancelled: false })
    const now = statSync(path)
    if (process.platform === 'win32') expect(now.ino).toBe(before.ino)
    else expect(now.mode & 0o777).toBe(0o600)
    expect(rowsOf(await run(`select a from read_parquet(${quoted(path)})`))).toEqual([[1]])
    expect(readdirSync(dir)).toEqual(['out.parquet'])
  })

  it('keeps an engine that is shutting down alive while it is put in place, so that it is not left half-written', async () => {
    const path = join(dir, 'out.parquet')
    writeFileSync(path, 'old')
    let go = (): void => undefined
    let placing = (): void => undefined
    const began = new Promise<void>((resolve) => (placing = resolve))
    finishing.before = () => {
      placing()
      return new Promise((resolve) => (go = resolve))
    }
    const saving = save('select 1 a', path)
    await began
    const pending = new Set<Promise<unknown>>([saving])
    void saving.then(() => pending.delete(saving))
    const progress = vi.fn()
    const shutting = shutDown(session, pending, progress)
    await expect.poll(() => progress.mock.calls.length, { timeout: 5000 }).toBeGreaterThanOrEqual(1)
    await new Promise((resolve) => setTimeout(resolve, 200))
    const before = progress.mock.calls.length
    await expect.poll(() => progress.mock.calls.length - before, { timeout: 10_000 }).toBeGreaterThanOrEqual(2)
    go()
    expect(await saving).toEqual({ rows: 1, cancelled: false })
    await shutting
    await open()
    expect(rowsOf(await run(`select a from read_parquet(${quoted(path)})`))).toEqual([[1]])
  })

  it('is saved, and said to be, when the cancel comes as it is given its name', async () => {
    const path = join(dir, 'out.parquet')
    const source = sourceOf(await run('select 1 a'))
    const request = { tabId: 'tab', source, path, part: `${path}.0123456789ab.part` }
    finishing.before = async () => session.cancel('tab', 'late')
    expect(await session.exportParquet({ ...request, runId: 'late' })).toEqual({ rows: 1, cancelled: false })
    expect(existsSync(path)).toBe(true)
    // And where that fails, the cancel is not said to have stopped it either.
    finishing.before = async () => {
      session.cancel('tab', 'later')
      throw new Error('no such luck')
    }
    await expect(session.exportParquet({ ...request, runId: 'later' })).rejects.toThrow('no such luck')
    expect(readdirSync(dir)).toEqual(['out.parquet'])
    expect(end(await run('select 1')).status).toBe('ok')
  })
})
