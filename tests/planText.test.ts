// A query plan as plain text, as Copy Plan as Text and Copy Operator Details put it on the clipboard.
import { expect, it } from 'vitest'
import { operatorAsText, planAsText } from '../src/shared/planText'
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

it('has what the panel beside the plan says of one operator', () => {
  expect(operatorAsText(root.children[0], root, true)).toBe(
    'Hash Join\nActual rows: 4,000\nEstimated rows: 5,000\nTime, all threads together: 30.0 ms (75% of the time in operators)\nJoin Type: INNER'
  )
})
