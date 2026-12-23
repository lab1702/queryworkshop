import { describe, expect, it } from 'vitest'
import {
  formatSeconds,
  layoutPlan,
  operatorSeconds,
  operatorSubject,
  operatorTitle,
  estimateOf,
  planFromExplain,
  planFromProfile,
  splitStatements
} from '../src/shared/plans'
import type { PlanNode } from '../src/shared/protocol'

const node = (name: string, children: PlanNode[] = [], extra: Partial<PlanNode> = {}): PlanNode => ({
  name,
  details: [],
  estimatedRows: null,
  rows: null,
  seconds: null,
  children,
  ...extra
})

describe('splitStatements', () => {
  it('splits at semicolons and drops empty pieces', () => {
    expect(splitStatements('select 1; select 2;;\n ; select 3')).toEqual(['select 1', 'select 2', 'select 3'])
    expect(splitStatements('  ')).toEqual([])
  })

  it('leaves semicolons in strings, quoted names and comments alone', () => {
    expect(splitStatements(`select 'a;b', "c;d" from t; select 2`)).toEqual([`select 'a;b', "c;d" from t`, 'select 2'])
    expect(splitStatements(`select 'it''s;' ; select 2`)).toEqual([`select 'it''s;'`, 'select 2'])
    expect(splitStatements('select 1 -- one; two\n; select /* a; /* b; */ c; */ 2')).toEqual([
      'select 1 -- one; two',
      'select /* a; /* b; */ c; */ 2'
    ])
    expect(splitStatements('select $$a;b$$; select $tag$ x; $$ y $tag$')).toEqual(['select $$a;b$$', 'select $tag$ x; $$ y $tag$'])
    expect(splitStatements(`select e'a\\';b'; select 2`)).toEqual([`select e'a\\';b'`, 'select 2'])
  })

  it('reads dollar tags and line ends as DuckDB does', () => {
    expect(splitStatements("select $é$ it's $é$; select 2")).toEqual(["select $é$ it's $é$", 'select 2'])
    expect(splitStatements('select 1 -- c\r; select 2')).toEqual(['select 1 -- c', 'select 2'])
    expect(splitStatements('select 1 as é$$; select 2')).toEqual(['select 1 as é$$', 'select 2'])
    // Spaces DuckDB skips are not a statement.
    expect(splitStatements('select 1;\u200b\u00a0; select 2')).toEqual(['select 1', 'select 2'])
  })

  it('drops pieces that are only comments, and keeps comments that go with a statement', () => {
    expect(splitStatements('-- nothing here\n; /* nor here */ ; select 1')).toEqual(['select 1'])
    expect(splitStatements('-- why\nselect 1;')).toEqual(['-- why\nselect 1'])
  })
})

describe('estimateOf', () => {
  it('plans what an EXPLAIN explains', () => {
    expect(estimateOf('select 1')).toEqual({ kind: 'plan', sql: 'select 1' })
    expect(estimateOf('-- why\n/* and */ explain select 1')).toEqual({ kind: 'plan', sql: 'select 1' })
    expect(estimateOf('EXPLAIN ANALYZE select 1')).toEqual({ kind: 'plan', sql: 'select 1' })
    expect(estimateOf('explain (analyze, format json) select 1')).toEqual({ kind: 'plan', sql: 'select 1' })
    expect(estimateOf('explain (select 1) union all select 2')).toEqual({ kind: 'plan', sql: '(select 1) union all select 2' })
  })

  it('reads an EXPLAIN with comments between its words and values in quotes', () => {
    const plan = { kind: 'plan', sql: 'insert into t values (3)' }
    expect(estimateOf('EXPLAIN /* c */ ANALYZE insert into t values (3)')).toEqual(plan)
    expect(estimateOf('explain -- c\n analyze /* d */ (format json) -- e\n insert into t values (3)')).toEqual(plan)
    expect(estimateOf("EXPLAIN (FORMAT 'json', ANALYZE) insert into t values (3)")).toEqual(plan)
    expect(estimateOf('explain (analyze /*x*/) insert into t values (3)')).toEqual(plan)
    expect(estimateOf('explain ( /* a */ format /* b */ json , analyze ) insert into t values (3)')).toEqual(plan)
    // A bracket that holds no options is the start of the query.
    expect(estimateOf('explain (/* c */ select 1)')).toEqual({ kind: 'plan', sql: '(/* c */ select 1)' })
    expect(estimateOf("explain (format 'json' select 1)")).toEqual({ kind: 'plan', sql: "(format 'json' select 1)" })
    expect(estimateOf('explain (format json')).toEqual({ kind: 'plan', sql: '(format json' })
  })

  it('reads the other spelling of ANALYZE, and an option value in double quotes', () => {
    const plan = { kind: 'plan', sql: 'insert into t values (3)' }
    expect(estimateOf('EXPLAIN ANALYSE insert into t values (3)')).toEqual(plan)
    expect(estimateOf('explain /* c */ analyse (format json) insert into t values (3)')).toEqual(plan)
    expect(estimateOf('explain (format "json") insert into t values (3)')).toEqual(plan)
    expect(estimateOf('explain (analyse, format "json") insert into t values (3)')).toEqual(plan)
    // A word that only starts like it is the statement's own.
    expect(estimateOf('explain analysed')).toEqual({ kind: 'plan', sql: 'analysed' })
  })

  it('takes a bracket that opens with a word DuckDB has no option for as the start of the statement', () => {
    expect(estimateOf('explain (describe t)')).toEqual({ kind: 'plan', sql: '(describe t)' })
    expect(estimateOf('EXPLAIN (SUMMARIZE t)')).toEqual({ kind: 'plan', sql: '(SUMMARIZE t)' })
    expect(estimateOf('explain /* c */ (show tables)')).toEqual({ kind: 'plan', sql: '(show tables)' })
    expect(estimateOf('explain (pivot t on k)')).toEqual({ kind: 'plan', sql: '(pivot t on k)' })
    // An option after the first is held to the same list.
    expect(estimateOf('explain (analyze, describe t)')).toEqual({ kind: 'plan', sql: '(analyze, describe t)' })
    // The options it does take, in either case, are still read past.
    expect(estimateOf('explain (ANALYZE) describe t')).toEqual({ kind: 'plan', sql: 'describe t' })
    expect(estimateOf('explain (Format json, Analyse) summarize t')).toEqual({ kind: 'plan', sql: 'summarize t' })
  })

  it('knows the statements that have no plan, and USE', () => {
    expect(estimateOf('use other')).toEqual({ kind: 'use' })
    expect(estimateOf("ATTACH 'x.duckdb'")).toEqual({ kind: 'skip', word: 'ATTACH' })
    expect(estimateOf('pragma database_list')).toEqual({ kind: 'skip', word: 'PRAGMA' })
    expect(estimateOf('explain use other')).toEqual({ kind: 'use' })
    expect(estimateOf('update t set a = 1')).toMatchObject({ kind: 'plan' })
  })

  it('stops at a change of schema as at USE', () => {
    for (const sql of [
      "SET schema = 'b'",
      "set search_path = 'b,main'",
      'set session schema to b',
      "SET GLOBAL search_path = 'b'",
      "set local /* c */ schema = 'b'",
      'reset schema',
      'RESET SESSION search_path',
      "explain set schema = 'b'"
    ]) {
      expect(estimateOf(sql), sql).toEqual({ kind: 'use' })
    }
    expect(estimateOf('set threads = 3')).toMatchObject({ kind: 'plan' })
    expect(estimateOf('set variable schema = 1')).toMatchObject({ kind: 'plan' })
    expect(estimateOf('set schema_x = 1')).toMatchObject({ kind: 'plan' })
    expect(estimateOf('reset threads')).toMatchObject({ kind: 'plan' })
  })
})

describe('planFromExplain', () => {
  const json = JSON.stringify([
    {
      name: 'HASH_JOIN',
      extra_info: { 'Join Type': 'INNER', Conditions: ['a = b', 'c = d'], 'Estimated Cardinality': '1200' },
      children: [
        { name: 'SEQ_SCAN ', extra_info: { Table: 'memory.main.t', 'Estimated Cardinality': '100000' }, children: [] },
        { name: 'SEQ_SCAN ', extra_info: { Table: 'memory.main.u' }, children: [] }
      ]
    }
  ])

  it('reads operators, their estimates and what DuckDB says about them', () => {
    const plan = planFromExplain(json, 'select 1')
    expect(plan).toMatchObject({ actual: false, sql: 'select 1', seconds: null })
    expect(plan.root.name).toBe('HASH_JOIN')
    expect(plan.root.estimatedRows).toBe(1200)
    expect(plan.root.rows).toBeNull()
    expect(plan.root.details).toEqual([
      { key: 'Join Type', value: 'INNER' },
      { key: 'Conditions', value: 'a = b\nc = d' }
    ])
    expect(plan.root.children.map((child) => [child.name, child.estimatedRows])).toEqual([
      ['SEQ_SCAN', 100000],
      ['SEQ_SCAN', null]
    ])
  })

  it('rejects a plan with nothing in it', () => {
    expect(() => planFromExplain('[]', 'select 1')).toThrow(/nothing in it/)
  })
})

describe('planFromProfile', () => {
  const profile = JSON.stringify({
    query: { sql: ' select count(*) from t ', total_time: 0.25 },
    operator: [
      {
        name: 'RESULT_COLLECTOR',
        timing: 0.001,
        intermediate_rows: 0,
        extra_info: {},
        children: [
          {
            name: 'EXECUTE',
            timing: 0,
            intermediate_rows: 0,
            extra_info: {},
            children: [
              {
                name: 'UNGROUPED_AGGREGATE',
                timing: 0.01,
                intermediate_rows: 1,
                extra_info: { Aggregates: 'count_star()', 'Estimated Cardinality': '1' },
                children: [{ name: 'SEQ_SCAN', timing: 0.03, intermediate_rows: 100000, extra_info: { Table: 'memory.main.t' }, children: [] }]
              }
            ]
          }
        ]
      }
    ]
  })

  it('reads what each operator did, without the operators DuckDB wraps every plan in', () => {
    const plan = planFromProfile(profile, 'as it was written')
    expect(plan).toMatchObject({ actual: true, sql: 'as it was written', seconds: 0.25 })
    expect(plan.root).toMatchObject({ name: 'UNGROUPED_AGGREGATE', rows: 1, estimatedRows: 1, seconds: 0.01 })
    expect(plan.root.children[0]).toMatchObject({ name: 'SEQ_SCAN', rows: 100000, seconds: 0.03 })
    expect(operatorSeconds(plan.root)).toBeCloseTo(0.04)
  })

  /** A profile as DuckDB writes it, of operators given as a name, a count and their inputs. */
  type Counted = [name: string, rows: number, ...inputs: Counted[]]
  const profileOf = (root: Counted): string => {
    const raw = ([name, rows, ...inputs]: Counted): object => ({
      name,
      timing: name === 'UNION' ? 0 : 0.01,
      intermediate_rows: rows,
      extra_info: { 'Estimated Cardinality': '7' },
      children: inputs.map(raw)
    })
    return JSON.stringify({ query: { sql: 'select 1', total_time: 1 }, operator: [{ name: 'RESULT_COLLECTOR', timing: 0, intermediate_rows: 0, children: [raw(root)] }] })
  }
  const rootRows = (root: Counted): number | null => planFromProfile(profileOf(root), '').root.rows
  const rowsIn = (root: Counted): unknown => {
    const counts = ({ name, rows, children }: PlanNode): unknown[] => [name, rows, ...children.map(counts)]
    return counts(planFromProfile(profileOf(root), '').root)
  }

  it('counts for a UNION all that goes in, and for a CTE what its query gives, which DuckDB counts as 0', () => {
    expect(rowsIn(['CTE', 0, ['SEQ_SCAN', 500], ['UNION', 0, ['CTE_SCAN', 100], ['FILTER', 30, ['CTE_SCAN', 500]], ['EMPTY_RESULT', 0]]])).toEqual(
      ['CTE', 130, ['SEQ_SCAN', 500], ['UNION', 130, ['CTE_SCAN', 100], ['FILTER', 30, ['CTE_SCAN', 500]], ['EMPTY_RESULT', 0]]]
    )
    // One within the other, as the subqueries of a query are.
    expect(rootRows(['CTE', 0, ['SEQ_SCAN', 5], ['CTE', 0, ['CTE_SCAN', 5], ['HASH_JOIN', 9, ['CTE_SCAN', 5], ['CTE_SCAN', 5]]]])).toBe(9)
    // No time either, where there is nothing that ran.
    expect(planFromProfile(profileOf(['UNION', 0, ['SEQ_SCAN', 1], ['SEQ_SCAN', 2]]), '').root.seconds).toBeNull()
  })

  it('leaves a count that DuckDB did take as it is, also a 0', () => {
    const real: Counted[] = [
      ['FILTER', 0, ['SEQ_SCAN', 100]],
      ['HASH_JOIN', 0, ['SEQ_SCAN', 0], ['SEQ_SCAN', 94]],
      ['UNION', 0, ['EMPTY_RESULT', 0], ['EMPTY_RESULT', 0]],
      ['CTE', 0, ['SEQ_SCAN', 100], ['FILTER', 0, ['CTE_SCAN', 100]]],
      ['REC_CTE', 50, ['PROJECTION', 1], ['PROJECTION', 49, ['REC_CTE_SCAN', 50]]],
      // Should DuckDB count them one day.
      ['UNION', 3, ['SEQ_SCAN', 1], ['SEQ_SCAN', 1]]
    ]
    for (const root of real) expect(rowsIn(root)).toEqual(root)
  })

  it('gives no count for the inputs of a positional join, which DuckDB does not run', () => {
    const { root } = planFromProfile(profileOf(['POSITIONAL_SCAN', 100, ['SEQ_SCAN', 0], ['SEQ_SCAN', 0]]), '')
    expect(root.rows).toBe(100)
    for (const child of root.children) expect(child).toMatchObject({ rows: null, seconds: null, estimatedRows: null })
  })

  it('gives no count for what a MERGE does that says 0 of the rows it was given', () => {
    const given = (rows: number): Counted => ['MERGE_ACTION_SOURCE', rows]
    expect(rowsIn(['MERGE_INTO', 1, ['HASH_JOIN', 2], ['UPDATE', 0, given(2)], ['DELETE', 0, given(0)]])).toEqual(
      ['MERGE_INTO', null, ['HASH_JOIN', 2], ['UPDATE', null, given(2)], ['DELETE', 0, given(0)]]
    )
    // With a RETURNING its actions are counted, and it is not.
    expect(rootRows(['MERGE_INTO', 0, ['HASH_JOIN', 3], ['PROJECTION', 2, ['UPDATE', 2, given(2)]], ['PROJECTION', 1, ['INSERT', 1, given(1)]]])).toBe(3)
  })

  it('has the text DuckDB gives where it is not known which statement of the script it is', () => {
    expect(planFromProfile(profile, undefined).sql).toBe('select count(*) from t')

    const bare = JSON.stringify({ operator: [{ name: 'DUMMY_SCAN', children: [] }] })
    expect(planFromProfile(bare, 'select 1')).toMatchObject({ sql: 'select 1', seconds: null })
  })
})

describe('layoutPlan', () => {
  it('puts the result on the left, first inputs on the same row and the others below', () => {
    const root = node('TOP', [node('JOIN', [node('A', [node('A1')]), node('B'), node('C', [node('C1'), node('C2')])])])
    const layout = layoutPlan(root)
    const at = Object.fromEntries(layout.nodes.map((placed) => [placed.node.name, [placed.column, placed.row]]))
    expect(at).toEqual({ TOP: [0, 0], JOIN: [1, 0], A: [2, 0], A1: [3, 0], B: [2, 1], C: [2, 2], C1: [3, 2], C2: [3, 3] })
    expect([layout.columns, layout.rows]).toEqual([4, 4])
    const parentOf = (name: string): string | null => {
      const placed = layout.nodes.find((candidate) => candidate.node.name === name)!
      return placed.parent === null ? null : layout.nodes[placed.parent].node.name
    }
    expect([parentOf('TOP'), parentOf('B'), parentOf('C2')]).toEqual([null, 'JOIN', 'C'])
    // No two operators in one place.
    expect(new Set(layout.nodes.map((placed) => `${placed.column},${placed.row}`)).size).toBe(layout.nodes.length)
  })

  it('handles a plan of one operator', () => {
    expect(layoutPlan(node('ONLY'))).toMatchObject({ columns: 1, rows: 1 })
  })
})

describe('labels', () => {
  it('writes operator names as titles', () => {
    expect(operatorTitle(node('HASH_JOIN'))).toBe('Hash Join')
    expect(operatorTitle(node('SEQ_SCAN'))).toBe('Seq Scan')
    expect(operatorTitle(node('PERFECT_HASH_GROUP_BY'))).toBe('Perfect Hash Group By')
  })

  it('says what an operator works on when the plan does', () => {
    const scan = node('SEQ_SCAN', [], { details: [{ key: 'Projections', value: 'a' }, { key: 'Table', value: 'memory.main.t' }] })
    expect(operatorSubject(scan)).toBe('memory.main.t')
    expect(operatorSubject(node('PROJECTION'))).toBe('')
  })

  const about = (name: string, details: Record<string, string>, ...children: PlanNode[]): PlanNode =>
    node(name, children, { details: Object.entries(details).map(([key, value]) => ({ key, value })) })

  it('tells a scan that went by an index from one of all rows', () => {
    expect(operatorTitle(about('SEQ_SCAN', { Table: 't', Type: 'Index Scan' }))).toBe('Index Scan')
    expect(operatorTitle(about('SEQ_SCAN', { Table: 't', Type: 'Sequential Scan' }))).toBe('Seq Scan')
  })

  it('says which files are read, without their folders, and not what the operator is called already', () => {
    const read = (files: string, count: string): string =>
      operatorSubject(about('READ_CSV', { Function: 'READ_CSV', 'Total Files Read': count, 'Filename(s)': files }))
    expect(read('C:\\data\\some, thing.csv', '1')).toBe('some, thing.csv')
    expect(read('/data/a.csv, /data/b.csv', '2')).toBe('a.csv, …')
    expect(read('/data/*.csv', '4')).toBe('*.csv')
    expect(read('https://host/a.csv?key=x/y', '1')).toBe('a.csv')
    // An estimated plan does not say which.
    expect(operatorSubject(about('READ_CSV', { Function: 'READ_CSV' }))).toBe('')
    expect(operatorSubject(about('TABLE_SCAN', { Function: 'READ_CSV' }))).toBe('READ_CSV')
  })

  it('has the conditions of a join beside its kind', () => {
    expect(operatorSubject(about('HASH_JOIN', { 'Join Type': 'INNER', Conditions: 'id = id' }))).toBe('INNER on id = id')
    expect(operatorSubject(about('HASH_JOIN', { 'Join Type': 'LEFT', Conditions: 'a = b\nc = d' }))).toBe('LEFT on a = b, …')
    expect(operatorSubject(about('BLOCKWISE_NL_JOIN', { 'Join Type': 'INNER' }))).toBe('INNER')
  })

  it('has names in the conditions of a join for the columns DuckDB gives by number, each from the input on its side', () => {
    const inputs = [about('PROJECTION', { Projections: 'city\nlower(name)' }), about('PROJECTION', { Projections: 'max(id)\n#0' }, about('SEQ_SCAN', { Table: 't' }))]
    const joined = (conditions: string, key = 'Conditions'): string => operatorSubject(about('HASH_JOIN', { 'Join Type': 'SEMI', [key]: conditions }, ...inputs))
    expect(joined('id = #0')).toBe('SEMI on id = max(id)')
    expect(joined('#0 IS NOT DISTINCT FROM #0')).toBe('SEMI on city IS NOT DISTINCT FROM max(id)')
    expect(joined('(#1 = #0) != (#0 > 3)')).toBe('SEMI on (lower(name) = city) != (max(id) > 3)')
    expect(joined("(#0 || ' = #1') >= #0")).toBe("SEMI on (city || ' = #1') >= max(id)")
    // Only the kind where a column is not known, or it is not known which input it is of.
    expect(joined('#0 = #1')).toBe('SEMI')
    expect(joined('id = #[0.1]')).toBe('SEMI')
    expect(joined('a = b = #0')).toBe('SEMI')
    expect(joined('(#0 < #1)', 'Condition')).toBe('SEMI')
    expect(joined('a = b = c')).toBe('SEMI on a = b = c')
    // One that is known is said, with the sign that there are more.
    expect(joined('#0 = #1\nid = #0')).toBe('SEMI on id = max(id), …')
  })

  it('has the names of columns that DuckDB gives by number, through what it does to them on the way', () => {
    const scan = about('SEQ_SCAN', { Table: 't' })
    const input = about('PROJECTION', { Projections: "#0\nlower(city)\n('#1' || #1)\n__internal_compress_string_uinteger(#2)" }, about('PROJECTION', { Projections: 'amount\ncity\nCAST(#0 AS SMALLINT)' }, scan))
    const grouped = (groups: string): string => operatorSubject(about('HASH_GROUP_BY', { Groups: groups }, input))
    expect(grouped('#0')).toBe('amount')
    expect(grouped('#1\n#0')).toBe('lower(city), …')
    expect(grouped('#2')).toBe("('#1' || city)")
    // Where it does not say what the column is, nor does the box.
    expect(grouped('#3')).toBe('')
    expect(grouped('#9')).toBe('')
    expect(grouped('#[1.0]')).toBe('')
    expect(operatorSubject(about('HASH_GROUP_BY', { Groups: '#0' }, scan))).toBe('')
    expect(operatorSubject(about('UNGROUPED_AGGREGATE', { Aggregates: 'sum(#0)' }, input))).toBe('sum(amount)')
    expect(operatorSubject(about('UNGROUPED_AGGREGATE', { Aggregates: 'count_star() FILTER (WHERE #0) Filter: #0' }, input))).toBe('')
  })

  it('formats times in a unit that suits them', () => {
    expect(formatSeconds(0)).toBe('0 ms')
    expect(formatSeconds(0.0000004)).toBe('1 µs')
    expect(formatSeconds(0.00025)).toBe('250 µs')
    expect(formatSeconds(0.0123)).toBe('12.3 ms')
    expect(formatSeconds(0.25)).toBe('250 ms')
    expect(formatSeconds(2.345)).toBe('2.35 s')
    expect(formatSeconds(125)).toBe('2 min 5 s')
  })

  it('rounds a time before it picks the unit', () => {
    expect(formatSeconds(0.00099996)).toBe('1.0 ms')
    expect(formatSeconds(0.09996)).toBe('100 ms')
    expect(formatSeconds(0.9994)).toBe('999 ms')
    expect(formatSeconds(0.9996)).toBe('1.00 s')
    expect(formatSeconds(59.99)).toBe('59.99 s')
    expect(formatSeconds(59.999)).toBe('1 min 0 s')
    expect(formatSeconds(119.7)).toBe('2 min 0 s')
    expect(formatSeconds(3599.9)).toBe('60 min 0 s')
  })

  it('shows nothing for a time that is no number', () => {
    expect(formatSeconds(Infinity)).toBe('')
    expect(formatSeconds(NaN)).toBe('')
    expect(formatSeconds(-1)).toBe('0 ms')
  })
})
