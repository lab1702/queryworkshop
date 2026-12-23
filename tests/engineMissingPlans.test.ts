/** Actual plans as DuckDB really gives them: which statement each is of, what is said of one without, and what they count. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MissingPlans } from '../src/engine/missingPlans'
import { EngineSession } from '../src/engine/session'
import { operatorSubject, operatorTitle } from '../src/shared/plans'
import type { PlanNode, RunEvent, ScriptPlace } from '../src/shared/protocol'
import { end, inSession, texts } from './helpers/engineSession'

const all = (node: PlanNode): PlanNode[] => [node, ...node.children.flatMap(all)]

let session: EngineSession
const helpers = inSession(() => session)
const actual = (sql: string): Promise<RunEvent[]> => helpers.run(sql, 'tab', { plan: 'actual' })
const numbers = (events: RunEvent[]): number[] => events.flatMap((event) => (event.type === 'plan' ? [event.number] : []))
/** The places of the statements that have none, which the message names by their lines. */
const placesSaid = (events: RunEvent[]): ScriptPlace[] => events.flatMap((event) => (event.type === 'message' ? (event.places ?? []) : []))
const said = (events: RunEvent[]): string[] => texts(events).filter((text) => text.includes('no actual plan'))

beforeEach(async () => {
  session = await EngineSession.open(':memory:', { rowLimit: 100 })
  await helpers.run('create table t as select range::int as i, (range % 10)::int as g from range(50)')
})
afterEach(() => session.close())

describe('a statement without an actual plan', () => {
  it('is said to have none, with the reason', async () => {
    for (const sql of ['select count(*) from t', 'insert into t values (1, 1)', 'describe t', 'create view v as select 1']) {
      const events = await actual(sql)
      expect(numbers(events), sql).toEqual([])
      expect(said(events), sql).toEqual(['(no actual plan: DuckDB ran it without one)'])
      expect(end(events).status).toBe('ok')
    }
    expect(said(await actual('explain select 1'))).toEqual(['(no actual plan: an EXPLAIN gives a plan as its result)'])
  })

  it('is counted, so that the others keep their numbers, over the batches of a script too', async () => {
    const events = await actual('select count(*) from t; select sum(i) from t;\nGO\nset threads = 2; -- one more\nselect max(i) from t; select * from range(500)')
    expect(numbers(events)).toEqual([2, 4])
    expect(said(events)).toEqual([
      '(no actual plan for queries 1 (line 1) and 3 (line 3): DuckDB ran them without one)',
      `(no actual plan for query 5 (line 4): the result was cut off at the row limit. For a plan, add a LIMIT, or press ${process.platform === 'darwin' ? 'Cmd' : 'Ctrl'}+L for the estimated one)`
    ])
    expect(placesSaid(events)).toEqual([{ line: 1, column: 1 }, { line: 3, column: 1 }, { line: 4, column: 23 }])
  })

  it('is counted once where DuckDB runs it as several', async () => {
    const events = await actual('pivot t on g using sum(i); select sum(i) from t')
    expect(end(events).status).toBe('ok')
    expect(new Set(numbers(events))).toEqual(new Set([1, 2]))
    expect(said(events)).toEqual([])
  })

  it('is said also of a script that failed after it, and nothing of the statement that failed', async () => {
    const events = await actual('select count(*) from t; select sum(i) from t; select * from nope')
    expect(end(events).status).toBe('error')
    expect(said(events)).toEqual(['(no actual plan for query 1 (line 1): DuckDB ran it without one)'])
  })

  it('is not spoken of where there was no statement to run, which is said by itself', async () => {
    const events = await actual('-- just a comment')
    expect(texts(events)).toEqual(['Nothing was run: there are only comments here.'])
    expect(end(events).status).toBe('ok')
  })

  it('is not spoken of in a run that did not ask for plans', async () => {
    expect(said(await helpers.run('select count(*) from t; explain select 1'))).toEqual([])
  })

  it('is counted in the numbers of estimated plans as well', async () => {
    expect(numbers(await helpers.run('pragma database_list; select 1;\nGO\nselect 2', 'tab', { plan: 'estimated' }))).toEqual([2, 3])
  })
})

describe('the line about the statements without a plan', () => {
  const lineFor = (...positions: number[]): string => {
    const missing = new MissingPlans()
    for (const position of positions) missing.add(position, 'none')
    return missing.lines(false).map(({ text }) => text).join('\n')
  }

  it('names runs of statements as one, and only counts the rest of very many', () => {
    expect(lineFor(3, 1, 4, 5, 9)).toBe('(no actual plan for queries 1, 3 to 5 and 9: DuckDB ran them without one)')
    expect(lineFor(1, 2)).toContain('queries 1 and 2:')
    expect(lineFor(...Array.from({ length: 300 }, (_each, n) => n + 1))).toContain('queries 1 to 300:')
    expect(lineFor(...Array.from({ length: 300 }, (_each, n) => 2 * n + 1))).toContain('queries 1, 3, 5, 7, 9, 11 and 294 more:')
  })

  it('has the line of each it names, and of a run of them that of the first', () => {
    const missing = new MissingPlans()
    const at = (position: number): ScriptPlace => ({ line: position * 10, column: 3 })
    for (const position of [2, 4, 5, 8, 9, 10]) missing.add(position, 'none', at(position))
    expect(missing.lines(false)).toEqual([
      {
        text: '(no actual plan for queries 2 (line 20), 4 (line 40), 5 (line 50) and 8 to 10 (from line 80): DuckDB ran them without one)',
        places: [at(2), at(4), at(5), at(8)]
      }
    ])
    for (let position = 12; position <= 300; position += 2) missing.add(position, 'none', at(position))
    const [{ text, places }] = missing.lines(false)
    expect(text).toContain('12 (line 120), 14 (line 140), 16 (line 160) and 142 more:')
    expect(places).toHaveLength(7)
  })
})

it('takes no longer for each statement of a very long script, which would keep the engine from everything else', () => {
  const missing = new MissingPlans()
  // Copied anew for each, this many take minutes, and the test runs out of time.
  for (let position = 1; position <= 200_000; position++) missing.add(position, 'none')
  expect(missing.lines(false)[0].text).toBe('(no actual plan for queries 1 to 200000: DuckDB ran them without one)')
})

describe('the rows in an actual plan', () => {
  const operators = async (sql: string): Promise<PlanNode[]> => {
    const [plan] = (await actual(sql)).flatMap((event) => (event.type === 'plan' ? [event.plan] : []))
    return all(plan.root)
  }
  const rowsOf = (nodes: PlanNode[], name: string): (number | null)[] => nodes.filter((node) => node.name === name).map((node) => node.rows)

  it('are those that came out of a UNION and of a CTE', async () => {
    const nodes = await operators('with c as materialized (select i, g from t) select i from c where i < 20 union all select g from c where i < 5')
    expect(nodes[0]).toMatchObject({ name: 'CTE', rows: 25 })
    expect(rowsOf(nodes, 'UNION')).toEqual([25])
    expect(rowsOf(await operators('select i from t union select g from t'), 'UNION')).toEqual([100])
  })

  it('are those of the query of a correlated subquery, which DuckDB runs as a CTE', async () => {
    const [root] = await operators('select i, (select max(b.i) from t b where b.g = a.g) from t a where i < 7')
    expect(root).toMatchObject({ name: 'CTE', rows: 7 })
  })

  it('are left out where DuckDB does not count them', async () => {
    const nodes = await operators('select * from t a positional join t b')
    expect(rowsOf(nodes, 'POSITIONAL_SCAN')).toEqual([50])
    expect(rowsOf(nodes, 'SEQ_SCAN')).toEqual([null, null])
    const merge = 'merge into t using (select 3 as i) s on t.i = s.i when matched then update set g = 1'
    expect(rowsOf(await operators(merge), 'UPDATE')).toEqual([null])
    expect(rowsOf(await operators(`${merge} returning g`), 'MERGE_INTO')).toEqual([1])
  })

  it('are, of what changes or writes data, those it changed', async () => {
    for (const [sql, name, rows] of [
      ['create table u as select i as id, g from t', 'BATCH_CREATE_TABLE_AS', 50],
      ['create table p as pivot t on g using count(*)', 'CREATE_TABLE_AS', 50],
      ['insert into u select i + 100, g from t where i < 7', 'BATCH_INSERT', 7],
      ['update u set g = 5 where id < 12', 'UPDATE', 12],
      ['with old as materialized (select i from t where i < 4) update u set g = 6 where id in (select i from old)', 'UPDATE', 4],
      ['delete from u where id < 3', 'DELETE', 3],
      ['delete from u where id < 5 returning id', 'DELETE', 2],
      ['delete from u where id = 12345', 'DELETE', 0],
      ['insert into u select i, g from t where i = 1', 'BATCH_INSERT', 1]
    ] as const) {
      expect(rowsOf(await operators(sql), name), sql).toEqual([rows])
    }
  })

  it('are left out where it was given others than it changed, or DuckDB does not say how many', async () => {
    // One row, found twice.
    expect(rowsOf(await operators('delete from t using (select 7 as i union all select 7) d where t.i = d.i'), 'DELETE')).toEqual([null])
    await helpers.run('create table k(i int primary key); insert into k values (1), (2)')
    expect(rowsOf(await operators('insert into k select i from t where i < 6 on conflict do nothing'), 'MERGE_INTO')).toEqual([null])
    const [root, gone] = await operators('with gone as (delete from t where i < 5) select 1')
    expect([root.name, gone]).toMatchObject(['CTE', { name: 'DELETE', rows: null }])
    expect(rowsOf(await operators('create index ix on t(i)'), 'CREATE_INDEX')).toEqual([null])
  })

  it('are 0 where none came', async () => {
    const nodes = await operators('with c as materialized (select i + 1 as i from t) select * from c where i < 0')
    expect(nodes[0].rows).toBe(0)
  })
})

describe('an actual plan', () => {
  const plans = (events: RunEvent[]) => events.flatMap((event) => (event.type === 'plan' ? [event] : []))

  it('has the statement as the script has it, also a PIVOT that DuckDB makes another of', async () => {
    const pivot = 'pivot t on g using count(*)'
    for (const events of [await actual(pivot), await actual(`select sum(i) from t;\n${pivot};`)]) {
      expect(plans(events).at(-1)!.plan.sql).toBe(pivot)
    }
  })

  it('has the place of its statement in a script of several, and none in a script of one', async () => {
    const script = 'select sum(i) from t;\n\n-- the second\n  select max(i) from t;\nGO\npivot t on g using count(*); select min(g) from t'
    const placed = plans(await actual(script)).map(({ number, place }) => [number, place?.line, place?.column])
    expect(placed).toEqual([
      [1, 1, 1],
      [2, 4, 3],
      [3, 6, 1],
      [4, 6, 30]
    ])
    expect(plans(await actual('\nselect max(i) from t'))[0].place).toBeUndefined()
    expect(plans(await actual('pivot t on g using count(*)'))[0].place).toBeUndefined()
    const selected = await helpers.run('select 1;\nselect 2', 'tab', { plan: 'estimated', pieces: [{ line: 1, script: 20 }] })
    expect(plans(selected).map(({ place }) => place?.line)).toEqual([20, 21])
  })

  it('says that a scan went by an index, and which CTE is read where', async () => {
    await helpers.run('create table big(i int primary key, g int); insert into big select range, range % 10 from range(100000)')
    const titles = async (sql: string): Promise<string[]> => plans(await actual(sql)).flatMap(({ plan }) => all(plan.root)).map(operatorTitle)
    expect(await titles('select * from big where i = 7')).toEqual(['Index Scan'])
    expect(await titles('select * from big where g = 7 limit 5')).toContain('Seq Scan')
    const query = 'with a as materialized (select * from t where i > 2), b as materialized (select * from t where g = 1) select a.i from a join b using (i) join a a2 using (i) join b b2 using (i)'
    for (const plan of ['actual', 'estimated'] as const) {
      const [{ plan: given }] = plans(await helpers.run(query, 'tab', { plan }))
      const scans = all(given.root).filter(({ name }) => name === 'CTE_SCAN')
      expect(scans.map(operatorSubject).toSorted(), plan).toEqual(['a', 'a', 'b', 'b'])
    }
  })

  it('says what its operators group, sort and filter by the names of the columns', async () => {
    const subjects = async (sql: string): Promise<Record<string, string>> =>
      Object.fromEntries(plans(await actual(sql)).flatMap(({ plan }) => all(plan.root)).map((node) => [node.name, operatorSubject(node)]))
    const grouped = await subjects('select g, i, count(*) as n from t where i % 3 = 1 group by g, i order by lower(g::varchar), i')
    expect(grouped).toMatchObject({ ORDER_BY: expect.stringMatching(/^lower\(.*g.*\) ASC, …$/), PERFECT_HASH_GROUP_BY: 'g, …' })
    expect(await subjects("select i from t where g::varchar = '1' or i % 7 = 3")).toMatchObject({ FILTER: expect.stringContaining('((i % 7) = 3)') })
    expect(await subjects('select a.i from t a join t b on a.i + b.i > 90')).toMatchObject({ BLOCKWISE_NL_JOIN: 'INNER on ((i + i) > 90)' })
    expect(await subjects('select sum(i) from t')).toMatchObject({ UNGROUPED_AGGREGATE: expect.stringMatching(/^sum\w*\(i\)$/) })
    expect(await subjects('select a.i from t a left join t b on a.i = b.g')).toMatchObject({ HASH_JOIN: expect.stringMatching(/^(?:LEFT|RIGHT) on /) })
    expect(await subjects('select i, row_number() over (partition by g order by i) from t')).toMatchObject({ WINDOW: expect.stringContaining('row_number() OVER (PARTITION BY g') })
  })
})
