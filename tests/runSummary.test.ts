// How long a run took, and what a screen reader is told once it is over.
import { describe, expect, it } from 'vitest'
import { resultName } from '../src/renderer/src/components/ResultsPane'
import { runSummary, timeTaken } from '../src/renderer/src/runSummary'
import type { ResultSet, TabStatus } from '../src/renderer/src/state/model'

describe('the time a run took', () => {
  it.each([
    [0, '0 ms'],
    [28, '28 ms'],
    [999, '999 ms'],
    [1000, '1.00 s'],
    [1968, '1.96 s'],
    [59_999, '59.99 s'],
    [60_000, '00:01:00'],
    [3_725_400, '01:02:05']
  ])('of %i ms is said as %s', (ms, said) => {
    expect(timeTaken(ms)).toBe(said)
  })
})

describe('what is announced of a run', () => {
  const result = (rowCount: number, truncated = false): ResultSet =>
    ({ key: 'k', resultId: 0, columns: [], rowCount, truncated, done: true })
  const summary = (status: TabStatus, results: ResultSet[], ...errors: string[]): string =>
    runSummary({ status, results, messages: [{ severity: 'info', text: 'Before.' }, ...errors.map((text) => ({ severity: 'error' as const, text }))] }, 'Over.')

  it('has the rows it gave, and that there are more', () => {
    expect(summary('ok', [result(1)])).toBe('Over. 1 row.')
    expect(summary('ok', [result(200_000, true), result(5)])).toBe('Over. 200,005 rows, cut off.')
    expect(summary('cancelled', [result(3)])).toBe('Over. 3 rows.')
    expect(summary('ok', [])).toBe('Over.')
  })

  it('has the line of its first error that says what it is, and not all of a long one', () => {
    expect(summary('error', [result(1)], 'Catalog Error: no x\nDid you mean y?\n\nLINE 1: x', 'Another')).toBe('Over. Catalog Error: no x')
    expect(summary('error', [], 'Statement starting at line 3:\nConstraint Error: twice')).toBe('Over. Constraint Error: twice')
    expect(summary('error', [], 'No plan for: select x\nBinder Error: x')).toBe('Over. Binder Error: x')
    expect(summary('error', [], 'x'.repeat(5000)).length).toBeLessThan(250)
  })

  it('is only the state while there is nothing to add', () => {
    expect(summary('idle', [])).toBe('Over.')
    expect(summary('running', [result(4)])).toBe('Over.')
  })
})

describe('the names of the grids', () => {
  it('say which of several each is, and of how many once that is known', () => {
    expect(resultName(0, 1, false)).toBe('Query result')
    expect(resultName(1, 3, true)).toBe('Result 2')
    expect(resultName(1, 3, false)).toBe('Result 2 of 3')
  })
})
