// The search behind Find in Results: what it finds, in what order, and that it holds the page up for a moment only.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { searchResult } from '../src/renderer/src/resultSearch'
import type { FoundPlace, ResultSearch } from '../src/renderer/src/resultSearch'
import { foundText } from '../src/renderer/src/components/FindBar'
import type { CellValue, ColumnInfo } from '../src/shared/protocol'

const columns: ColumnInfo[] = [
  { name: 'id', type: 'BIGINT', align: 'right' },
  { name: 'Customer', type: 'VARCHAR', align: 'left' }
]
const rows: CellValue[][] = [
  [1, 'Ann'],
  [21, 'bob'],
  [3, null],
  [4, 'ANNA 1']
]

/** Each reading of the time is a millisecond later, so a piece of the search is a few rows, however quick the machine is. */
let now = 0
beforeEach(() => {
  vi.useFakeTimers()
  now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now++)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** A search that is over. */
const searched = (text: string, of: CellValue[][] = rows, narrows?: ResultSearch): ResultSearch => {
  const search = searchResult(columns, of, text, 0, () => undefined, narrows)
  search.start()
  vi.runAllTimers()
  expect(search.done()).toBe(true)
  return search
}
/** All the matches from the first on, as going from one to the next gives them. */
const all = (search: ResultSearch, way: 1 | -1 = 1): string[] => {
  const found: string[] = []
  let place: FoundPlace = { row: -1, column: way === 1 ? -1 : 0 }
  for (let count = 0; count < search.total(); count++) {
    place = search.nextFrom(place, way) as FoundPlace
    found.push(`${place.row}:${place.column}`)
  }
  return found
}

describe('what is found', () => {
  it('is in the names of the columns and in the cells as they are shown, whatever the case', () => {
    expect(all(searched('ann'))).toEqual(['0:1', '3:1'])
    expect(all(searched('1'))).toEqual(['0:0', '1:0', '3:1'])
    expect(all(searched('null'))).toEqual(['2:1'])
    expect(all(searched('CUST'))).toEqual(['-1:1'])
    expect(all(searched('i'))).toEqual(['-1:0'])
    expect(all(searched('.*'))).toEqual([])
    // A nested value as JSON, and a line break as the mark that stands for it.
    expect(all(searched('"k":1', [[1, { k: 1 }]]))).toEqual(['0:1'])
    expect(all(searched('a↵b', [[1, 'a\nb']]))).toEqual(['0:1'])
    // Far into a long value too, where the grid has long stopped showing it.
    expect(all(searched('error 4711', [[1, `${'lorem ipsum '.repeat(200)}error 4711`], [2, { log: `${'x'.repeat(2000)}Error 4711` }]]))).toEqual(['0:1', '1:1'])
  })

  it('is gone through both ways, and round', () => {
    const search = searched('1')
    expect(search.nextFrom({ row: 3, column: 1 }, 1)).toEqual({ row: 0, column: 0 })
    expect(all(search, -1)).toEqual(['3:1', '1:0', '0:0'])
    // The only match is come back to.
    expect(searched('bob').nextFrom({ row: 1, column: 1 }, 1)).toEqual({ row: 1, column: 1 })
    expect(searched('bob').nextFrom({ row: 1, column: 1 }, -1)).toEqual({ row: 1, column: 1 })
    expect(searched('nothing').nextFrom({ row: 1, column: 1 }, 1)).toBeNull()
  })

  it('is where the active cell is already when that matches, as more is typed', () => {
    const search = searched('ann')
    expect(search.nextFrom({ row: 3, column: 1 }, 1, true)).toEqual({ row: 3, column: 1 })
    expect(search.nextFrom({ row: 3, column: 0 }, 1, true)).toEqual({ row: 3, column: 1 })
    expect(search.nextFrom({ row: 1, column: 0 }, 1, true)).toEqual({ row: 3, column: 1 })
  })

  it('is counted from the first column name', () => {
    const search = searched('e', [[1, 'one'], [2, 'two'], [3, 'three']])
    expect(search.total()).toBe(3)
    expect([{ row: -1, column: 1 }, { row: 0, column: 1 }, { row: 2, column: 1 }].map(search.placeOf)).toEqual([1, 2, 3])
  })

  it('is the same when the search goes on from one for less of the text', () => {
    const before = searched('an')
    expect(all(searched('anna', rows, before))).toEqual(all(searched('anna')))
  })
})

describe('a search of many rows', () => {
  const many: CellValue[][] = Array.from({ length: 5000 }, (_, at) => [at, `name ${at}`])

  it('is done in pieces, and tells of a match as soon as it has got there', () => {
    let pieces = 0
    const search = searchResult(columns, many, 'name', 4000, () => pieces++)
    search.start()
    expect(pieces).toBe(1)
    expect(search.done()).toBe(false)
    // What is nearest is known at once, either way, and what is far off once the search has gone there.
    expect(search.nextFrom({ row: 4000, column: 0 }, 1)).toEqual({ row: 4000, column: 1 })
    expect(search.nextFrom({ row: 4000, column: 0 }, -1)).toBeUndefined()
    vi.advanceTimersToNextTimer()
    expect(search.nextFrom({ row: 4000, column: 0 }, -1)).toEqual({ row: 3999, column: 1 })
    vi.runAllTimers()
    expect(pieces).toBeGreaterThan(100)
    expect(search.total()).toBe(5000)
  })

  it('takes in the rows that have come since', () => {
    const growing = many.slice(0, 3)
    const search = searched('name', growing)
    growing.push([3, 'name 3'])
    expect(search.done()).toBe(false)
    search.start()
    vi.runAllTimers()
    expect(search.total()).toBe(4)
  })

  it('does nothing more once it is stopped', () => {
    let pieces = 0
    const search = searchResult(columns, many, 'name', 0, () => pieces++)
    search.start()
    search.stop()
    vi.runAllTimers()
    expect(pieces).toBe(1)
  })
})

describe('what is said of a search', () => {
  const whole = { done: true, rowCount: 1000, truncated: false }

  it('is which match of how many', () => {
    expect(foundText({ done: false, total: 5, place: 1 }, whole)).toBe('Searching…')
    expect(foundText({ done: true, total: 1234, place: 2 }, whole)).toBe('2 of 1,234')
    expect(foundText({ done: true, total: 1, place: 0 }, whole)).toBe('1 match')
    expect(foundText({ done: true, total: 5, place: 0 }, whole)).toBe('5 matches')
    expect(foundText({ done: true, total: 0, place: 0 }, whole)).toBe('No matches')
  })

  it('names the rows that were searched when the result has more', () => {
    const cut = { done: true, rowCount: 200_000, truncated: true }
    expect(foundText({ done: true, total: 0, place: 0 }, cut)).toBe('No matches in the first 200,000 rows')
    expect(foundText({ done: true, total: 3, place: 1 }, { ...whole, partial: true })).toBe('1 of 3 in the first 1,000 rows')
    expect(foundText({ done: true, total: 3, place: 1 }, { ...whole, done: false })).toBe('1 of 3 so far')
  })
})
