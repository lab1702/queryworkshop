/** Actual plans as DuckDB really gives them: which statement each is of, what is said of one without, and what they count. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MissingPlans } from '../src/engine/missingPlans'
import { EngineSession } from '../src/engine/session'
import type { PlanNode, RunEvent } from '../src/shared/protocol'
import { end, inSession, texts } from './helpers/engineSession'

let session: EngineSession
const helpers = inSession(() => session)
const actual = (sql: string): Promise<RunEvent[]> => helpers.run(sql, 'tab', { plan: 'actual' })
const numbers = (events: RunEvent[]): number[] => events.flatMap((event) => (event.type === 'plan' ? [event.number] : []))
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
      '(no actual plan for queries 1 and 3: DuckDB ran them without one)',
      `(no actual plan for query 5: the result was cut off at the row limit. For a plan, add a LIMIT, or press ${process.platform === 'darwin' ? 'Cmd' : 'Ctrl'}+L for the estimated one)`
    ])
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
    expect(said(events)).toEqual(['(no actual plan for query 1: DuckDB ran it without one)'])
  })

  it('is said of a script with no statement in it, where the status bar sends the user', async () => {
    const events = await actual('-- just a comment')
    expect(said(events)).toEqual(['(no actual plan: there was no statement to run)'])
    expect(end(events).status).toBe('ok')
    expect(said(await helpers.run('-- just a comment'))).toEqual([])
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
    return missing.lines(false).join('\n')
  }

  it('names runs of statements as one, and only counts the rest of very many', () => {
    expect(lineFor(3, 1, 4, 5, 9)).toBe('(no actual plan for queries 1, 3 to 5 and 9: DuckDB ran them without one)')
    expect(lineFor(1, 2)).toContain('queries 1 and 2:')
    expect(lineFor(...Array.from({ length: 300 }, (_each, n) => n + 1))).toContain('queries 1 to 300:')
    expect(lineFor(...Array.from({ length: 300 }, (_each, n) => 2 * n + 1))).toContain('queries 1, 3, 5, 7, 9, 11 and 294 more:')
  })
})

it('takes no longer for each statement of a very long script, which would keep the engine from everything else', () => {
  const missing = new MissingPlans()
  // Copied anew for each, this many take minutes, and the test runs out of time.
  for (let position = 1; position <= 200_000; position++) missing.add(position, 'none')
  expect(missing.lines(false)).toEqual(['(no actual plan for queries 1 to 200000: DuckDB ran them without one)'])
})

describe('the rows in an actual plan', () => {
  const all = (node: PlanNode): PlanNode[] => [node, ...node.children.flatMap(all)]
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

  it('are 0 where none came', async () => {
    const nodes = await operators('with c as materialized (select i + 1 as i from t) select * from c where i < 0')
    expect(nodes[0].rows).toBe(0)
  })
})
