// Which query windows are said to be in the way of closing a database file.
/// <reference path="../src/renderer/src/env.d.ts" />
import { describe, expect, it } from 'vitest'
import { EngineError } from '../src/renderer/src/engineErrors'
import { whyNotClosed } from '../src/renderer/src/openTransactions'
import { blankTab } from '../src/renderer/src/state/model'

const tabs = Array.from({ length: 8 }, (_, index) => blankTab(`t${index + 1}`, index + 1))
const why = (...ids: string[]): string => whyNotClosed(new EngineError('As the engine has it.', false, ids), tabs, 'detaching', 'small')

describe('a database file that cannot be closed for open transactions', () => {
  it('has the query windows named, in the order of their tabs', () => {
    expect(why('t2')).toBe('SQLQuery2.sql has an open transaction. Commit it or roll it back before detaching "small".')
    expect(why('t3', 't1', 't2')).toMatch(/^SQLQuery1\.sql, SQLQuery2\.sql and SQLQuery3\.sql have open transactions\. Commit them or roll them back/)
  })

  it('has no more named than there is room for', () => {
    expect(why('t1', 't2', 't3', 't4', 't5')).toMatch(/^SQLQuery1\.sql, .* and SQLQuery5\.sql have open/)
    expect(why(...tabs.map(({ id }) => id))).toMatch(/^SQLQuery1\.sql, SQLQuery2\.sql, SQLQuery3\.sql, SQLQuery4\.sql and 4 others have open/)
  })

  it('has a window the page does not know counted', () => {
    expect(why('gone')).toMatch(/^A query window has an open transaction\./)
    expect(why('gone', 'away')).toMatch(/^2 query windows have open transactions\./)
    expect(why('gone', 't1')).toMatch(/^SQLQuery1\.sql and another query window have open transactions\./)
  })

  it('has any other reason as the engine gave it', () => {
    expect(why()).toBe('As the engine has it.')
    expect(whyNotClosed(new Error('x'), tabs, 'detaching', 'small')).toBe('x')
  })
})
