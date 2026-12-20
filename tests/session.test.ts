import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EngineSession } from '../src/engine/session'
import type { CellValue, PlanNode, RunEvent } from '../src/shared/protocol'
import { exportRows } from '../src/shared/results'

let session: EngineSession | undefined
let runCounter = 0

async function open(rowLimit?: number): Promise<EngineSession> {
  session = await EngineSession.open(':memory:', { rowLimit })
  return session
}

async function run(target: EngineSession, sql: string, tabId = 'tab'): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await target.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql }, (event) => events.push(event))
  return events
}

const ofType = <T extends RunEvent['type']>(events: RunEvent[], type: T): Extract<RunEvent, { type: T }>[] =>
  events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type)

const messages = (events: RunEvent[]): string[] => ofType(events, 'message').map((event) => event.text)
const rowsOf = (events: RunEvent[], resultId: number): CellValue[][] =>
  ofType(events, 'rows')
    .filter((event) => event.resultId === resultId)
    .flatMap((event) => event.rows)
const end = (events: RunEvent[]): Extract<RunEvent, { type: 'runEnd' }> => {
  expect(events.at(-1)?.type).toBe('runEnd')
  return events.at(-1) as Extract<RunEvent, { type: 'runEnd' }>
}

afterEach(() => {
  session?.close()
  session = undefined
})

describe('EngineSession.run', () => {
  it('returns columns and rows for a query', async () => {
    const events = await run(await open(), "select 42 as answer, 'duck' as name")
    expect(ofType(events, 'resultStart')[0].columns).toEqual([
      { name: 'answer', type: 'INTEGER', align: 'right', numbers: 'number' },
      { name: 'name', type: 'VARCHAR', align: 'left' }
    ])
    expect(rowsOf(events, 0)).toEqual([[42, 'duck']])
    expect(ofType(events, 'resultEnd')[0]).toMatchObject({ rowCount: 1, truncated: false })
    expect(messages(events)).toEqual(['(1 row)'])
    expect(end(events).status).toBe('ok')
  })

  it('says where a column has numbers, however deep, and names a JSON column JSON', async () => {
    const events = await run(
      await open(),
      "select [1::bigint] as l, {'n': 1.5::decimal(5,2), 't': 'x', 'deep': [{'d': 1}]} as s, " +
        "map {'k': 2::hugeint} as m, ['a'] as words, {'t': 'x'} as plain, '{}'::json as doc, [1, 2]::bigint[2] as arr"
    )
    const columns = ofType(events, 'resultStart')[0].columns
    expect(columns.map((column) => column.numbers)).toEqual([
      { list: 'number' },
      { struct: { n: 'number', deep: { list: { struct: { d: 'number' } } } } },
      { map: { value: 'number' } },
      undefined,
      undefined,
      undefined,
      { list: 'number' }
    ])
    const unions = await run(
      await open(),
      'select union_value(n := 5::bigint)::union(n bigint, t varchar, l decimal(4,1)[]) as u, union_value(t := 1)::union(t varchar, b boolean) as plain'
    )
    expect(ofType(unions, 'resultStart')[0].columns.map((column) => column.numbers)).toEqual([
      { union: { n: 'number', l: { list: 'number' } } },
      undefined
    ])
    expect(rowsOf(unions, 0)[0][0]).toEqual({ tag: 'n', value: '5' })
    expect(columns[5].type).toBe('JSON')
    expect(columns.every((column) => column.align === 'left')).toBe(true)
  })

  it('runs a multi-statement script in order, one result set per query', async () => {
    const events = await run(
      await open(),
      'create table t(a int); insert into t values (1),(2),(3); select * from t order by a; select count(*) as n from t'
    )
    expect(ofType(events, 'resultStart').map((event) => event.resultId)).toEqual([0, 1])
    expect(rowsOf(events, 0)).toEqual([[1], [2], [3]])
    expect(rowsOf(events, 1)).toEqual([['3']])
    expect(messages(events)).toEqual(['(3 rows affected)', '(3 rows)', '(1 row)'])
    expect(end(events).status).toBe('ok')
  })

  it('reports success for a script that returns nothing', async () => {
    const events = await run(await open(), 'create table t(a int)')
    expect(messages(events)).toEqual(['Commands completed successfully.'])
    expect(end(events).status).toBe('ok')
  })

  it('sends values that survive structured cloning', async () => {
    const events = await run(
      await open(),
      "select 170141183460469231731687303715884105727::hugeint h, date '2026-01-02' d, {a: 1, b: [1, 2]} s, null n, 1.50::decimal(10,2) m"
    )
    const [row] = rowsOf(events, 0)
    expect(row).toEqual(['170141183460469231731687303715884105727', '2026-01-02', { a: 1, b: [1, 2] }, null, '1.50'])
    expect(() => structuredClone(events)).not.toThrow()
  })

  it('sends a DATE without end or beginning as DuckDB writes it, not as a date of a far-off year', async () => {
    const events = await run(
      await open(),
      "select 'infinity'::date a, '-infinity'::date b, [date 'infinity', date '2026-01-02'] l, {'d': '-infinity'::date} s, " +
        "'infinity'::timestamp t, date '9999-12-31' last"
    )
    expect(rowsOf(events, 0)).toEqual([
      ['infinity', '-infinity', ['infinity', '2026-01-02'], { d: '-infinity' }, 'infinity', '9999-12-31']
    ])
  })

  it('does the same for a TIMESTAMP_S and a TIMESTAMP_MS without end or beginning', async () => {
    const target = await open()
    const sql =
      "select 'infinity'::timestamp_s a, '-infinity'::timestamp_s b, 'infinity'::timestamp_ms c, '-infinity'::timestamp_ms d, " +
      "['infinity'::timestamp_ms, '2026-01-02 03:04:05.678'::timestamp_ms] l, {'t': '-infinity'::timestamp_s} s, " +
      "'2026-01-02 03:04:05'::timestamp_s last, 'infinity'::timestamp_ns n, 'infinity'::timestamptz z"
    const [row] = rowsOf(await run(target, sql), 0)
    expect(row).toEqual([
      'infinity',
      '-infinity',
      'infinity',
      '-infinity',
      ['infinity', '2026-01-02 03:04:05.678'],
      { t: '-infinity' },
      '2026-01-02 03:04:05',
      'infinity',
      'infinity'
    ])
    // The same text DuckDB gives when asked for it.
    const cast = await run(target, `select a::varchar, b::varchar, c::varchar, d::varchar from (${sql})`)
    expect(rowsOf(cast, 0)).toEqual([row.slice(0, 4)])
  })

  it('keeps a struct field called __proto__, whatever it holds and however deep the struct is', async () => {
    const events = await run(
      await open(),
      "select {'__proto__': 1::bigint, 'k': 2} p, {'__proto__': {'x': 1}, 'b': [1]} n, [{'__proto__': 'v'}] l, " +
        "map {1: {'__proto__': null, 'z': true}} m, [{'__proto__': [1.5::float]}]::struct(\"__proto__\" float[])[1] a, " +
        'null::struct("__proto__" integer) e'
    )
    expect(end(events).status).toBe('ok')
    const shown =
      '[{"__proto__":"1","k":2},{"__proto__":{"x":1},"b":[1]},[{"__proto__":"v"}],' +
      '[{"key":1,"value":{"__proto__":null,"z":true}}],[{"__proto__":[1.5]}],null]'
    expect(JSON.stringify(rowsOf(events, 0)[0])).toBe(shown)
    // The field is one of the value's own, so it is still there on the other side of the message port.
    const [row] = rowsOf(structuredClone(events), 0)
    expect(JSON.stringify(row)).toBe(shown)
    expect(Object.entries(row[0] as object)).toEqual([
      ['__proto__', '1'],
      ['k', 2]
    ])
    // And in a file the result is saved to.
    const { columns } = ofType(events, 'resultStart')[0]
    expect(exportRows('ndjson', columns.slice(0, 2), [row], 0, 1)).toBe('{"p":{"__proto__":1,"k":2},"n":{"__proto__":{"x":1},"b":[1]}}\n')
    expect(exportRows('tsv', columns.slice(0, 1), [row], 0, 1)).toBe('"{""__proto__"":""1"",""k"":2}"\n')
  })

  it('sends an INTERVAL as DuckDB writes it, also inside a list or struct', async () => {
    const target = await open()
    const sql =
      "select interval '-1 month 3 hours' a, interval '14 months 3 days 1.5 seconds' b, interval '0 seconds' z, " +
      "[interval '2 days'] l, {'i': interval '-1.5 seconds'} s, null::interval n"
    const events = await run(target, sql)
    const [row] = rowsOf(events, 0)
    expect(row).toEqual(['-1 month 03:00:00', '1 year 2 months 3 days 00:00:01.5', '00:00:00', ['2 days'], { i: '-00:00:01.5' }, null])
    // The same text DuckDB gives when asked for it.
    const cast = await run(target, `select a::varchar, b::varchar, z::varchar, l[1]::varchar, s.i::varchar from (${sql})`)
    expect(rowsOf(cast, 0)).toEqual([[row[0], row[1], row[2], '2 days', '-00:00:01.5']])
    expect(ofType(events, 'resultStart')[0].columns[0]).toEqual({ name: 'a', type: 'INTERVAL', align: 'left' })
    expect(() => structuredClone(events)).not.toThrow()
  })

  it('runs a script with Windows line endings as it was written', async () => {
    const events = await run(await open(), "select length('a\r\nb') as n;\r\nGO\r\nselect 2 -- two\r\n")
    expect(end(events).status).toBe('ok')
    expect([rowsOf(events, 0), rowsOf(events, 1)]).toEqual([[['4']], [[2]]])
  })

  it('sends a FLOAT as the number its own digits say, not the double it widens to', async () => {
    const events = await run(
      await open(),
      `select 0.1::float a, 123456789.123::float b, 3.4e38::float c, 1e-45::float d, (-0.1)::float e,
              16777216::float f, 1.17549435e-38::float g, 0::float h`
    )
    expect(rowsOf(events, 0)).toEqual([[0.1, 123456790, 3.4e38, 1e-45, -0.1, 16777216, 1.1754944e-38, 0]])
    // Every one of them is still the same FLOAT.
    const exact = await run(session!, 'select 0.1::float::double, 123456789.123::float::double, 1e-45::float::double')
    expect(rowsOf(events, 0)[0].slice(0, 4).map((value) => Math.fround(value as number))).toEqual([
      rowsOf(exact, 0)[0][0],
      rowsOf(exact, 0)[0][1],
      Math.fround(3.4e38),
      rowsOf(exact, 0)[0][2]
    ])
  })

  it('sends a FLOAT of few digits, and one that needs them all, as the shortest number that is it', async () => {
    const events = await run(
      await open(),
      `select 1.5::float, 0.3::float, 123456::float / 1000, 1234567::float / 1000, 33554432::float, 16777217::float,
              1.00000012::float, 0.99999994::float, 9.999999e9::float, 1e10::float, 1e-38::float, 3e-45::float, (-2.5e-5)::float`
    )
    expect(rowsOf(events, 0)).toEqual([
      [1.5, 0.3, 123.456, 1234.567, 33554432, 16777216, 1.0000001, 0.99999994, 9999999000, 1e10, 1e-38, 3e-45, -0.000025]
    ])
  })

  it('sends every FLOAT as the same FLOAT, in no more digits than DuckDB itself writes', async () => {
    // Powers of two, where a FLOAT's neighbours are unevenly spaced, down through the denormals; and a spread of others.
    const events = await run(
      await open(),
      `select f, f::double, f::varchar from (
         select pow(2, i)::float f from range(-149, 128) t(i)
         union all select (pow(2, i) * (1 + 1 / 8388608))::float from range(-126, 127) t(i)
         union all select (pow(2, i) * (2 - 1 / 8388608))::float from range(-126, 127) t(i)
         union all select ((random() - 0.5) * pow(10, i % 77 - 38))::float from range(20000) t(i))`
    )
    const rows = rowsOf(events, 0) as [number, number, string][]
    expect(rows.length).toBe(277 + 253 + 253 + 20000)
    const digits = (value: number): number => value.toExponential().split('e')[0].replace(/[-.]/g, '').length
    expect(rows.filter(([shown, exact]) => Math.fround(shown) !== exact)).toEqual([])
    // DuckDB's own text is mostly the shortest there is, and now and then longer.
    expect(rows.filter(([shown, , text]) => digits(shown) > digits(Number(text)))).toEqual([])
    expect(rows.filter(([shown, , text]) => shown === Number(text)).length).toBeGreaterThan(20000)
  })

  it('does the same for a FLOAT inside a list, struct, map, array or union', async () => {
    const events = await run(
      await open(),
      `select [0.1::float, null] l, {'a': 0.1::float, 'b': [0.2::float]} s, map {0.5::float: 0.3::float} m,
              [0.1::float, 0.7::float]::float[2] a, union_value(f := 0.1::float) u`
    )
    expect(rowsOf(events, 0)).toEqual([
      [[0.1, null], { a: 0.1, b: [0.2] }, [{ key: 0.5, value: 0.3 }], [0.1, 0.7], { tag: 'f', value: 0.1 }]
    ])
  })

  it('leaves a DOUBLE, and a FLOAT that is not a finite number, as they were', async () => {
    const events = await run(
      await open(),
      `select 0.1::float::double d, [0.1::float::double] l, 'nan'::float n, 'inf'::float i, '-inf'::float j,
              '-0'::float z, 'nan'::double dn`
    )
    const [row] = rowsOf(events, 0)
    expect(row).toEqual([0.10000000149011612, [0.10000000149011612], 'NaN', 'Infinity', '-Infinity', -0, 'NaN'])
    expect(Object.is(row[5], -0)).toBe(true)
    expect(() => structuredClone(events)).not.toThrow()
  })

  it('stops at the first error and keeps what ran before it', async () => {
    const target = await open()
    const events = await run(target, 'create table t(a int); select * from missing_table; create table never(a int)')
    expect(end(events).status).toBe('error')
    const errors = ofType(events, 'message').filter((event) => event.severity === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0].text).toContain('missing_table')
    const tables = (await target.catalog())[0].objects.map((object) => object.name)
    expect(tables).toEqual(['t'])
  })

  it('runs nothing in a batch that has a syntax error', async () => {
    const target = await open()
    const events = await run(target, 'create table t(a int); selec 1')
    expect(end(events).status).toBe('error')
    expect((await target.catalog())[0].objects).toEqual([])
  })

  it('runs GO batches separately and says which batch failed', async () => {
    const target = await open()
    const events = await run(target, 'create table t(a int)\nGO\nselec 1\nGO\ncreate table u(a int)')
    expect(end(events).status).toBe('error')
    expect(messages(events)[0]).toMatch(/^Batch starting at line 3:/)
    expect((await target.catalog())[0].objects.map((object) => object.name)).toEqual(['t'])
  })

  it('cuts a result off at the row limit and says so', async () => {
    const target = await open(2500)
    const events = await run(target, 'select * from range(10000)')
    expect(rowsOf(events, 0)).toHaveLength(2500)
    expect(ofType(events, 'resultEnd')[0]).toMatchObject({ rowCount: 2500, truncated: true })
    expect(messages(events)[0]).toContain('first 2,500 rows shown')
    // The connection is free again afterwards.
    expect(end(await run(target, 'select 1')).status).toBe('ok')
  })

  it('does not flag a result that exactly fits the row limit', async () => {
    const events = await run(await open(2048), 'select * from range(2048)')
    expect(ofType(events, 'resultEnd')[0]).toMatchObject({ rowCount: 2048, truncated: false })
  })

  it('cancels a running query and leaves the tab usable', async () => {
    const target = await open()
    const events: RunEvent[] = []
    const running = target.run(
      { type: 'run', tabId: 'tab', runId: 'slow', sql: 'select count(*) from range(100000000000) t(i) where i % 7 = 3' },
      (event) => events.push(event)
    )
    await new Promise((resolve) => setTimeout(resolve, 150))
    target.cancel('tab', 'slow')
    await running
    expect(end(events).status).toBe('cancelled')
    expect(messages(events)).toEqual(['Query was cancelled by user.'])
    expect(end(await run(target, 'select 1')).status).toBe('ok')
  })

  it('skips comment-only batches instead of failing on them', async () => {
    const events = await run(await open(), '-- header comment\nGO\nselect 2 as two\nGO\n-- the end')
    expect(end(events).status).toBe('ok')
    expect(rowsOf(events, 0)).toEqual([[2]])
    expect(end(await run(await open(), '-- only a comment')).status).toBe('ok')
  })

  it('cancelAll frees a busy tab for the next run without refusing it', async () => {
    const target = await open()
    await run(target, 'create temp table keep_me(a int)')
    const events: RunEvent[] = []
    const running = target.run(
      { type: 'run', tabId: 'tab', runId: 'slow', sql: 'select count(*) from range(100000000000) t(i) where i % 7 = 3' },
      (event) => events.push(event)
    )
    await new Promise((resolve) => setTimeout(resolve, 150))
    target.cancelAll()
    // Sent before the cancelled run has unwound: it must wait, not be refused.
    const next = await run(target, 'select count(*) from keep_me')
    await running
    expect(end(events).status).toBe('cancelled')
    expect(end(next).status).toBe('ok')
  })

  it('ignores a cancel meant for another run', async () => {
    const target = await open()
    target.cancel('tab', 'nothing-running')
    expect(end(await run(target, 'select 1')).status).toBe('ok')
  })

  it('refuses a second run in a tab that is busy', async () => {
    const target = await open()
    const first = run(target, 'select count(*) from range(200000000) t(i) where i % 7 = 3')
    const second = await run(target, 'select 1')
    expect(end(second).status).toBe('error')
    expect(end(await first).status).toBe('ok')
  })

  it('gives each tab its own connection', async () => {
    const target = await open()
    await run(target, 'create temp table only_here(a int)', 'tab-1')
    expect(end(await run(target, 'select * from only_here', 'tab-1')).status).toBe('ok')
    expect(end(await run(target, 'select * from only_here', 'tab-2')).status).toBe('error')
  })

  it('drops a tab connection on close, even mid-run', async () => {
    const target = await open()
    const events: RunEvent[] = []
    const running = target.run(
      { type: 'run', tabId: 'tab', runId: 'slow', sql: 'select count(*) from range(100000000000) t(i) where i % 7 = 3' },
      (event) => events.push(event)
    )
    await new Promise((resolve) => setTimeout(resolve, 150))
    target.closeTab('tab')
    await running
    expect(end(events).status).toBe('cancelled')
    // A new run in the same tab id gets a fresh connection.
    expect(end(await run(target, 'select 1')).status).toBe('ok')
  })
})

describe('EngineSession plans', () => {
  async function planned(target: EngineSession, sql: string, plan: 'estimated' | 'actual', tabId = 'tab'): Promise<RunEvent[]> {
    const events: RunEvent[] = []
    await target.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql, plan }, (event) => events.push(event))
    return events
  }
  const names = (node: PlanNode): string[] => [node.name, ...node.children.flatMap(names)]

  it('gives an estimated plan for each statement and runs none of them', async () => {
    const target = await open()
    await run(target, 'create table t as select range as id from range(1000)')
    const events = await planned(target, 'delete from t; select count(*) from t where id > 5;\nGO\nselect 1', 'estimated')
    const plans = ofType(events, 'plan')
    expect(plans.map((event) => event.planId)).toEqual([0, 1, 2])
    expect(plans.map((event) => event.plan.sql)).toEqual(['delete from t', 'select count(*) from t where id > 5', 'select 1'])
    expect(plans.every((event) => !event.plan.actual && event.plan.seconds === null)).toBe(true)
    expect(names(plans[1].plan.root).some((name) => name.includes('SCAN'))).toBe(true)
    expect(ofType(events, 'resultStart')).toEqual([])
    expect(end(events).status).toBe('ok')
    // It does not say that nothing was run: to plan a statement DuckDB opens the files it names.
    expect(messages(events)).toEqual(['(3 estimated plans; no statement was executed)'])
    // Nothing was deleted.
    expect(rowsOf(await run(target, 'select count(*) from t'), 0)).toEqual([['1000']])
  })

  it('reports a statement that cannot be planned and still plans the others', async () => {
    const events = await planned(await open(), 'select * from nope; select 1', 'estimated')
    expect(ofType(events, 'plan').map((event) => event.plan.sql)).toEqual(['select 1'])
    expect(messages(events).join('\n')).toMatch(/No plan for: select \* from nope\n.*nope/)
    expect(end(events).status).toBe('error')
  })

  it('runs a script as usual and adds what every operator really did', async () => {
    const target = await open()
    await run(target, 'create table t as select range as id from range(1000)')
    const events = await planned(target, 'select count(*) as n from t where id >= 10; select id from t limit 3', 'actual')
    expect(rowsOf(events, 0)).toEqual([['990']])
    expect(rowsOf(events, 1)).toHaveLength(3)
    const plans = ofType(events, 'plan')
    expect(plans).toHaveLength(2)
    expect(plans[0].plan.actual).toBe(true)
    expect(plans[0].plan.sql).toBe('select count(*) as n from t where id >= 10')
    expect(plans[0].plan.seconds).toBeGreaterThan(0)
    const all = (node: PlanNode): PlanNode[] => [node, ...node.children.flatMap(all)]
    const operators = all(plans[0].plan.root)
    expect(operators.map((node) => node.name)).not.toContain('RESULT_COLLECTOR')
    expect(operators.find((node) => node.name.includes('SCAN'))?.rows).toBe(990)
    expect(operators.every((node) => node.seconds !== null)).toBe(true)
    expect(end(events).status).toBe('ok')
  })

  it('does not show one statement the plan of the one before it', async () => {
    const target = await open()
    await run(target, 'create table t (id integer)')
    // DuckDB writes no profile for a plain insert.
    const events = await planned(target, 'select 41 as a; insert into t values (1)', 'actual')
    expect(ofType(events, 'plan').map((event) => event.plan.sql)).toEqual(['select 41 as a'])
  })

  it('leaves no profiling behind for the next run', async () => {
    const target = await open()
    await planned(target, 'select 1', 'actual')
    const events = await run(target, "select current_setting('enable_profiling') as p, current_setting('profiling_output') as o")
    expect(ofType(events, 'plan')).toEqual([])
    expect(rowsOf(events, 0)).toEqual([[null, '']])
  })

  it("shows the user's own EXPLAIN ANALYZE as DuckDB writes it, and runs it once", async () => {
    const target = await open()
    await run(target, 'create table t (id integer)')
    const sql = 'explain analyze select 42; explain analyze insert into t values (7); select id from t'
    const plain = await run(target, sql, 'plain')
    await run(target, 'delete from t')
    const events = await planned(target, sql, 'actual')
    expect(end(events).status).toBe('ok')
    for (const resultId of [0, 1]) {
      const [[key, text]] = rowsOf(events, resultId)
      expect(key).toBe('analyzed_plan')
      // Not the profile as JSON, which is what DuckDB answers with while profiling is on.
      expect(String(text).trimStart()).not.toMatch(/^[{[]/)
      // Timings differ from run to run; the first line of the plan does not.
      expect(String(text).split('\n')[0]).toBe(String(rowsOf(plain, resultId)[0][1]).split('\n')[0])
    }
    // One row, so the INSERT that was explained ran once.
    expect(rowsOf(events, 2)).toEqual([[7]])
    // The statement after them still gets its plan, and they have none but the one in the grid.
    expect(ofType(events, 'plan').map((event) => event.plan.sql)).toEqual(['select id from t'])
    expect(ofType(events, 'plan')[0].plan.actual).toBe(true)
    // Profiling is put back as it was, as after any run, and with it the way an EXPLAIN ANALYZE answers.
    expect(rowsOf(await run(target, "select current_setting('enable_profiling'), current_setting('profiling_output')"), 0)).toEqual([[null, '']])
    const later = rowsOf(await run(target, 'explain analyze select 42'), 0)[0][1]
    expect(String(later).split('\n')[0]).toBe(String(rowsOf(plain, 0)[0][1]).split('\n')[0])
  })

  it('never runs what follows a statement it took for one', async () => {
    const target = await open()
    await run(target, 'create table t as select range as id from range(10)')
    // DuckDB reads `#` differently from the splitter here or not; either way nothing may be deleted.
    for (const sql of ["select $é$ it's $é$; delete from t; select 'x'", 'select 1 -- c\r; delete from t']) {
      await planned(target, sql, 'estimated')
      expect(rowsOf(await run(target, 'select count(*) from t'), 0)).toEqual([['10']])
    }
  })

  it('plans what an EXPLAIN explains, skips what has no plan and stops at USE', async () => {
    const target = await open()
    await run(target, "attach ':memory:' as other; create table other.o (a integer)")
    const events = await planned(target, 'explain analyze select 1; pragma database_list; select 2; use other; select * from o', 'estimated')
    expect(ofType(events, 'plan').map((event) => event.plan.sql)).toEqual(['explain analyze select 1', 'select 2'])
    const text = messages(events).join('\n')
    expect(text).toContain('PRAGMA statements have no plan to estimate')
    expect(text).toContain('Stopped at: use other')
    expect(end(events)).toMatchObject({ status: 'ok', database: 'memory' })
  })

  it('still gives a plan when explain_output asks for the optimized plan only', async () => {
    const target = await open()
    await run(target, "set explain_output = 'optimized_only'")
    const events = await planned(target, 'select 1', 'estimated')
    expect(ofType(events, 'plan')).toHaveLength(1)
    expect(end(events).status).toBe('ok')
  })

  it('gives no actual plan for a result cut off at the row limit, and says so', async () => {
    const events = await planned(await open(5), 'select * from range(100000)', 'actual')
    expect(ofType(events, 'plan')).toEqual([])
    expect(messages(events).join('\n')).toContain('no actual plan: the result was cut off')
  })

  it('turns profiling off once a failed transaction is rolled back', async () => {
    const target = await open()
    const failed = await planned(target, 'begin; select * from nope', 'actual')
    expect(end(failed).status).toBe('error')
    await run(target, 'rollback')
    const events = await run(target, "select current_setting('enable_profiling') as p, current_setting('profiling_output') as o")
    expect(rowsOf(events, 0)).toEqual([[null, '']])
  })

  it('answers an EXPLAIN ANALYZE as text in the run that rolls a failed transaction back, and plans what follows', async () => {
    const target = await open()
    await run(target, 'create table t (id integer primary key)')
    const fail = 'begin; insert into t values (1); insert into t values (1)'
    const answer = (events: RunEvent[]): string => String(rowsOf(events, 0)[0][1]).trimStart()
    // Profiling cannot be turned off in the failed transaction, and is still on when the next run starts.
    expect(end(await planned(target, fail, 'actual')).status).toBe('error')
    const plain = await run(target, 'rollback; explain analyze select 1')
    expect(end(plain).status).toBe('ok')
    // Not the profile as JSON, which is what DuckDB answers with while profiling is on.
    expect(answer(plain)).not.toMatch(/^[{[]/)

    expect(end(await planned(target, fail, 'actual')).status).toBe('error')
    const events = await planned(target, 'rollback; explain analyze select 1; select 2 as two', 'actual')
    expect(end(events).status).toBe('ok')
    expect(answer(events)).not.toMatch(/^[{[]/)
    // From the ROLLBACK on the settings can be changed again, so what follows it has its plan.
    expect(ofType(events, 'plan').map((event) => event.plan.sql)).toEqual(['select 2 as two'])
    expect(rowsOf(await run(target, "select current_setting('enable_profiling'), current_setting('profiling_output')"), 0)).toEqual([[null, '']])
  })

  it("leaves the profile of the user's own query in the file they named for it", async () => {
    const target = await open()
    const dir = mkdtempSync(join(tmpdir(), 'querywright-profile-test-'))
    try {
      const mine = join(dir, 'mine.json').replaceAll('\\', '/')
      await run(target, `set enable_profiling = 'json'; set profiling_output = '${mine}'`)
      await run(target, 'select 42 as user_query_marker from range(10)')
      // What is asked of the connection after a run, and around it, writes no profile over that one.
      expect(await target.openTransaction('tab')).toBe(false)
      expect(await target.useDatabase('tab', 'memory')).toBe('memory')
      expect(await target.tabsInTransaction()).toEqual([])
      expect(readFileSync(mine, 'utf8')).toContain('user_query_marker')
      // Nor over the one before a run that asks for actual plans, which are written elsewhere.
      expect(ofType(await planned(target, 'select 1', 'actual'), 'plan')).toHaveLength(1)
      expect(readFileSync(mine, 'utf8')).toContain('user_query_marker')
      const events = await run(target, "select current_setting('enable_profiling') as p, current_setting('profiling_output') as o")
      expect(rowsOf(events, 0)).toEqual([['json', mine]])
    } finally {
      target.close()
      session = undefined
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    }
  })

  it('puts back profiling settings the user had made', async () => {
    const target = await open()
    const dir = mkdtempSync(join(tmpdir(), 'querywright-profile-test-'))
    try {
      const mine = join(dir, 'mine.txt').replaceAll('\\', '/')
      await run(target, `set enable_profiling = 'query_tree'; set profiling_output = '${mine}'`)
      expect(ofType(await planned(target, 'select 1', 'actual'), 'plan')).toHaveLength(1)
      const events = await run(target, "select current_setting('enable_profiling') as p, current_setting('profiling_output') as o")
      expect(rowsOf(events, 0)).toEqual([['query_tree', mine]])
    } finally {
      target.close()
      session = undefined
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    }
  })

  it('shows no plan for USE or SET, whose own bookkeeping is not the user\'s query', async () => {
    const events = await planned(await open(), 'use memory; set threads = 2; select 1', 'actual')
    expect(ofType(events, 'plan').map((event) => event.plan.sql)).toEqual(['select 1'])
    expect(end(events).status).toBe('ok')
    const alone = await planned(await open(), 'use memory', 'actual')
    expect(ofType(alone, 'plan')).toEqual([])
    expect(messages(alone)).toEqual(['Commands completed successfully.'])
  })

  it('says why the estimate stops at a SET of the schema or the search path', async () => {
    const events = await planned(await open(), "set search_path = 'main'; select 1", 'estimated')
    expect(ofType(events, 'plan')).toEqual([])
    expect(messages(events)[0]).toBe(
      "Stopped at: set search_path = 'main'\n" +
        'The statements after a USE, or a SET of the schema or the search path, cannot be estimated without running it.'
    )
  })

  it('still runs a script that fails, with the plans of what ran', async () => {
    const events = await planned(await open(), 'select 1; select * from nope', 'actual')
    expect(ofType(events, 'plan')).toHaveLength(1)
    expect(end(events).status).toBe('error')
  })
})

describe('EngineSession.exportParquet', () => {
  let dir: string
  const out = (name: string): string => join(dir, name)
  const HOME = 'memory.main'
  const save = (target: EngineSession, sql: string, name: string, tabId = 'tab', context = HOME) =>
    target.exportParquet({ tabId, runId: `export-${++runCounter}`, source: { sql, context }, path: out(name), part: out(`${name}.part`) })
  const read = async (target: EngineSession, sql: string): Promise<CellValue[][]> => rowsOf(await run(target, sql, 'reader'), 0)
  const quoted = (name: string): string => `'${out(name).replaceAll('\\', '/')}'`

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'querywright-parquet-test-'))
  })
  afterEach(() => {
    session?.close()
    session = undefined
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  it('says which results are of a query that can be run again', async () => {
    const target = await open()
    await run(target, 'create table t (a integer)')
    const events = await run(target, '-- one\nselect 1 as a; insert into t values (1) returning a; from t;\nGO\nexplain select 1')
    expect(ofType(events, 'resultStart').map((event) => event.source?.sql)).toEqual(['-- one\nselect 1 as a', undefined, 'from t', undefined])
    expect(ofType(events, 'resultStart')[0].source?.context).toBe(HOME)
    // DuckDB runs these as queries, but they cannot be wrapped in a COPY.
    const pragmas = await run(target, "pragma table_info('t'); pragma database_list; show tables")
    expect(ofType(pragmas, 'resultStart').map((event) => event.source?.sql)).toEqual([undefined, undefined, 'show tables'])
  })

  it('writes every row with its type, also past the row limit', async () => {
    const target = await open(5)
    const sql = "select x, x::decimal(10,2) as d, [x] as l, {'k': x} as s, map {x: 'v'} as m, interval (x) day as i from range(1000) t(x) -- all"
    const events = await run(target, sql)
    expect(ofType(events, 'resultEnd')[0]).toMatchObject({ rowCount: 5, truncated: true })
    const source = ofType(events, 'resultStart')[0].source!
    expect(await save(target, source.sql, 'all.parquet', 'tab', source.context)).toEqual({ rows: 1000, cancelled: false })
    expect(readdirSync(dir)).toEqual(['all.parquet'])
    expect(await read(target, `select count(*), sum(d)::varchar from ${quoted('all.parquet')}`)).toEqual([['1000', '499500.00']])
    expect(await read(target, `select typeof(x), typeof(d), typeof(l), typeof(s), typeof(m), typeof(i) from ${quoted('all.parquet')} limit 1`)).toEqual([
      ['BIGINT', 'DECIMAL(10,2)', 'BIGINT[]', 'STRUCT(k BIGINT)', 'MAP(BIGINT, VARCHAR)', 'INTERVAL']
    ])
  })

  it('runs on the connection of the query window, where its temporary tables are', async () => {
    const target = await open()
    await run(target, 'create temp table mine as select 7 as seven')
    expect(await save(target, 'select * from mine', 'mine.parquet')).toMatchObject({ rows: 1 })
    await expect(save(target, 'select * from mine', 'other.parquet', 'another-tab')).rejects.toThrow(/mine/)
    expect(readdirSync(dir)).toEqual(['mine.parquet'])
  })

  it('gives columns of the same name names of their own', async () => {
    const target = await open()
    await save(target, 'select 1 as a, 2 as a', 'dup.parquet')
    expect(await read(target, `select column_name from (describe select * from ${quoted('dup.parquet')})`)).toEqual([['a'], ['a_1']])
  })

  it('replaces a file that is there, and leaves it alone when the query fails', async () => {
    const target = await open()
    await save(target, 'select 1 as a', 'again.parquet')
    await save(target, 'select 2 as a', 'again.parquet')
    expect(await read(target, `select a from ${quoted('again.parquet')}`)).toEqual([[2]])
    await expect(save(target, 'select * from nope', 'again.parquet')).rejects.toThrow(/nope/)
    expect(await read(target, `select a from ${quoted('again.parquet')}`)).toEqual([[2]])
    expect(readdirSync(dir)).toEqual(['again.parquet'])
  })

  it('writes nothing but the one query', async () => {
    const target = await open()
    await run(target, 'create table t as select 1 as a')
    await expect(save(target, "select 1) to 'x.csv'; delete from t; copy (select 2", 'two.parquet')).rejects.toThrow(/one statement/)
    expect(await read(target, 'select count(*) from t')).toEqual([['1']])
    expect(readdirSync(dir)).toEqual([])
  })

  it('refuses when the query window has moved to another database or schema since', async () => {
    const target = await open()
    await run(target, "attach ':memory:' as o; create table t as select 'home' as v; create table o.t as select 'other' as v")
    const events = await run(target, 'select * from t; use o; select * from t')
    const [first, second] = ofType(events, 'resultStart').map((event) => event.source!)
    expect([first.context, second.context]).toEqual([HOME, 'o.main'])
    await expect(save(target, first.sql, 'moved.parquet', 'tab', first.context)).rejects.toThrow(/from memory\.main.*now in o\.main/)
    expect(await save(target, second.sql, 'there.parquet', 'tab', second.context)).toMatchObject({ rows: 1 })
    expect(await read(target, `select v from ${quoted('there.parquet')}`)).toEqual([['other']])
    expect(readdirSync(dir)).toEqual(['there.parquet'])
  })

  it('refuses when the search path has changed since, though its first schema has not', async () => {
    const target = await open()
    await run(target, "create schema a; create schema b; create schema c; create table b.x as select 'from b' as v; create table c.x as select 'from c' as v")
    const events = await run(target, "set search_path = 'a,b'; select * from x")
    const source = ofType(events, 'resultStart')[0].source!
    expect(rowsOf(events, 0)).toEqual([['from b']])
    expect(source.context).toBe('memory.a (search path a,b)')
    // Still the path it was run with: saved.
    expect(await save(target, source.sql, 'same.parquet', 'tab', source.context)).toMatchObject({ rows: 1 })
    expect(await read(target, `select v from ${quoted('same.parquet')}`)).toEqual([['from b']])
    // The first schema is still a, but x is now another table.
    await run(target, "set search_path = 'a,c'")
    await expect(save(target, source.sql, 'moved.parquet', 'tab', source.context)).rejects.toThrow(
      /from memory\.a \(search path a,b\).*now in memory\.a \(search path a,c\)/
    )
    expect(readdirSync(dir)).toEqual(['same.parquet'])
  })

  it('does not keep a file whose query took from a temporary sequence again', async () => {
    const target = await open()
    await run(target, 'create temp sequence tseq; create temp sequence other')
    expect(rowsOf(await run(target, "select nextval('tseq') as v"), 0)).toEqual([['1']])
    // DuckDB lets a read-only transaction do this, so it is caught after the fact.
    await expect(save(target, "select nextval('tseq') as v", 'seq.parquet')).rejects.toThrow(/temporary sequence.*Nothing was saved/)
    expect(readdirSync(dir)).toEqual([])
    // A query that leaves the sequences alone is saved as ever.
    expect(await save(target, 'select 5 as v', 'five.parquet')).toEqual({ rows: 1, cancelled: false })
    expect(readdirSync(dir)).toEqual(['five.parquet'])
  })

  it('does not run a query again that changes something', async () => {
    const target = await open()
    await run(target, 'create sequence sq')
    expect(rowsOf(await run(target, "select nextval('sq') as v"), 0)).toEqual([['1']])
    await expect(save(target, "select nextval('sq') as v", 'seq.parquet')).rejects.toThrow(/changes something/)
    expect(rowsOf(await run(target, "select nextval('sq') as v"), 0)).toEqual([['2']])
    expect(readdirSync(dir)).toEqual([])
  })

  it('refuses inside an open transaction and leaves it open', async () => {
    const target = await open()
    await run(target, 'create table t as select 1 as a; begin; insert into t values (2)')
    await expect(save(target, 'select * from t', 'tx.parquet')).rejects.toThrow(/open transaction/)
    expect(rowsOf(await run(target, 'rollback; select count(*) from t'), 0)).toEqual([['1']])
  })

  it('can be cancelled, leaving no file and a usable query window', async () => {
    const target = await open()
    const sql = 'select a.range, b.range from range(100000000) a, range(100) b'
    const saving = target.exportParquet({ tabId: 'tab', runId: 'slow', source: { sql, context: HOME }, path: out('slow.parquet'), part: out('slow.part') })
    await new Promise((resolve) => setTimeout(resolve, 200))
    target.cancel('tab', 'slow')
    expect(await saving).toEqual({ rows: 0, cancelled: true })
    expect(readdirSync(dir)).toEqual([])
    expect(rowsOf(await run(target, 'select 1'), 0)).toEqual([[1]])
  })

  it('keeps the query window busy while it runs, and refuses one that is busy', async () => {
    const target = await open()
    const saving = save(target, 'select count(*) from range(30000000) a, range(20) b', 'busy.parquet')
    expect(messages(await run(target, 'select 1')).join('\n')).toContain('already running')
    await saving
    const running = run(target, 'select count(*) from range(30000000) a, range(20) b')
    await expect(save(target, 'select 1', 'refused.parquet')).rejects.toThrow(/running in this query window/)
    await running
  })
})

describe('EngineSession.tabsInTransaction', () => {
  it('names the query windows that are inside a transaction, a failed one included', async () => {
    const target = await open()
    expect(await target.tabsInTransaction()).toEqual([])
    await run(target, 'select 1', 'idle')
    await run(target, 'begin', 'open')
    await run(target, 'begin; select * from nope', 'failed')
    expect((await target.tabsInTransaction()).sort()).toEqual(['failed', 'open'])
    await run(target, 'rollback', 'failed')
    expect(await target.tabsInTransaction()).toEqual(['open'])
    // Asking leaves the windows free, and gives none a connection it did not have.
    expect(end(await run(target, 'commit', 'open')).status).toBe('ok')
    expect(await target.tabsInTransaction()).toEqual([])
  })

  it('asks a window that is running something once that has finished', async () => {
    const target = await open()
    await run(target, 'select 1', 'busy')
    const running = run(target, 'begin; select count(*) from range(200000000) t(i) where i % 7 = 3', 'busy')
    const asked = target.tabsInTransaction()
    expect(end(await running).status).toBe('ok')
    expect(await asked).toEqual(['busy'])
  })
})

describe('EngineSession.catalog', () => {
  it('lists databases, tables, views and columns', async () => {
    const target = await open()
    await run(target, 'create schema s; create table s.people(id int not null, name varchar); create view v as select 1 as one')
    expect(await target.catalog()).toEqual([
      {
        name: 'memory',
        path: null,
        readOnly: false,
        objects: [
          { kind: 'view', schema: 'main', name: 'v', columns: [{ name: 'one', type: 'INTEGER', nullable: true }] },
          {
            kind: 'table',
            schema: 's',
            name: 'people',
            columns: [
              { name: 'id', type: 'INTEGER', nullable: false },
              { name: 'name', type: 'VARCHAR', nullable: true }
            ]
          }
        ]
      }
    ])
  })
})
