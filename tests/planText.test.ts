// A query plan as plain text, as Copy Plan as Text and Copy Operator Details put it on the clipboard.
import { expect, it } from 'vitest'
import { operatorAsText, operatorFacts, operatorTip, planAsText } from '../src/shared/planText'
import type { PlanNode } from '../src/shared/protocol'

const node = (name: string, given: Partial<PlanNode>, ...children: PlanNode[]): PlanNode => ({
  name,
  details: [],
  estimatedRows: null,
  rows: null,
  seconds: null,
  ...given,
  children
})
const root = node(
  'PROJECTION',
  { rows: 1, seconds: 0, details: [{ key: 'Projections', value: 'g\nn' }] },
  node(
    'HASH_JOIN',
    { rows: 4000, estimatedRows: 5000, seconds: 0.03, details: [{ key: 'Join Type', value: 'INNER' }, { key: 'Note', value: ' \n' }] },
    node('SEQ_SCAN', { rows: 4000, seconds: 0.01, details: [{ key: 'Table', value: 'memory.main.orders' }] }),
    node('EMPTY_RESULT', {})
  )
)

it('is an indented tree with the rows, the times and the details of each operator, under its query', () => {
  expect(planAsText({ actual: true, number: 2, sql: 'select g, n\r\nfrom orders', seconds: 0.0123, root })).toBe(`Query 2: actual plan, 12.3 ms elapsed
select g, n
from orders

Times are added up over all threads.

Projection: 1 row, 0 ms (0%)
      Projections: g, n
-> Hash Join: 4,000 rows (5,000 estimated), 30.0 ms (75%)
         Join Type: INNER
   -> Seq Scan: 4,000 rows, 10.0 ms (25%)
            Table: memory.main.orders
   -> Empty Result
`)
})

it('gives an estimated plan the rows that are expected, and no times', () => {
  const plan = { actual: false, number: 1, sql: 'select 1', seconds: null, root: node('SEQ_SCAN', { estimatedRows: 10 }) }
  expect(planAsText(plan, '\r\n')).toBe('Query 1: estimated plan\r\nselect 1\r\n\r\nSeq Scan: 10 rows estimated\r\n')
})

it('keeps a line break inside a text of the query, and has commas only between the entries of a list', () => {
  const said = (value: string, eol?: string): string => {
    const scan = node('SEQ_SCAN', { details: [{ key: 'Filters', value }] })
    return operatorAsText(scan, scan, true, eol).replace(/^.*?Filters: /s, '')
  }
  // As DuckDB gives them: broken at every line break, whatever it is in.
  expect(said("optional: ((t = 'a\nb') OR (t = 'c, d'))")).toBe("optional: ((t = 'a\nb') OR (t = 'c, d'))")
  expect(said("(t = 'x \n  y')\n(id > 3)", '\r\n')).toBe("(t = 'x \r\n  y'), (id > 3)")
  expect(said("(t != 'it''s\n''z')\nb")).toBe("(t != 'it''s\n''z'), b")
  expect(said('memory.main."we\nird"')).toBe('memory.main."we\nird"')
  // Not a quote, as it is never closed.
  expect(said("it's\nb\n\nc")).toBe("it's, b, c")
  // Nor are these, in the names of columns, which DuckDB gives as they are.
  expect(said("don't\nx\ncan't")).toBe("don't, x, can't")
  expect(said('5" pipe\nx\n7" pipe')).toBe('5" pipe, x, 7" pipe')
  expect(said("don't\n(t || 'a\nb')\ncan't")).toBe("don't, (t || 'a\nb'), can't")
})

it('has what the panel beside the plan says of one operator', () => {
  expect(operatorAsText(root.children[0], root, true)).toBe(
    'Hash Join\nActual rows: 4,000\nEstimated rows: 5,000\nTime, all threads together: 30.0 ms (75% of the time in operators)\nJoin Type: INNER'
  )
})

it('leaves out what DuckDB names and leaves empty, in the panel and in what is copied', () => {
  expect(operatorFacts(root.children[0], 1, true).map(({ key }) => key)).not.toContain('Note')
})

it('names the line of the statement in a script of several', () => {
  const plan = { actual: false, number: 7, place: { line: 12, column: 3 }, sql: 'select 1', seconds: null, root: node('SEQ_SCAN', {}) }
  expect(planAsText(plan)).toMatch(/^Query 7 \(line 12\): estimated plan\n/)
})

it('says in a tooltip what an operator is, all of what it works on and what is known of it, within bounds', () => {
  expect(operatorTip(root.children[0].children[0], 0.04, true)).toBe('Seq Scan\nmemory.main.orders\nActual rows: 4,000\nTime, all threads together: 10.0 ms (25% of the time in operators)')
  const many = node('HASH_GROUP_BY', { details: [{ key: 'Groups', value: 'a\nb' }, { key: 'Aggregates', value: 'x'.repeat(500) }, ...Array.from({ length: 30 }, (_each, n) => ({ key: `K${n}`, value: 'v' }))] })
  const lines = operatorTip(many, 0, false).split('\n')
  expect(lines.slice(0, 2)).toEqual(['Hash Group By', 'a, b'])
  expect(lines).toHaveLength(13)
  expect(lines.at(-1)).toBe('…')
  expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(210)
})
