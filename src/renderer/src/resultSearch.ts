import type { CellValue, ColumnInfo } from '../../shared/protocol'
import { wholeText } from './components/Grid'

/** Where a text was found: a cell, or with row -1 the name of a column, which is above the first row. */
export interface FoundPlace {
  row: number
  column: number
}

/** How long a piece of the search holds up the page, in milliseconds. The rest of the time is for keys and drawing. */
const SLICE_MS = 8

export interface ResultSearch {
  /** Looks at the rows there are now, at first and once more have come. */
  start(): void
  stop(): void
  /** Whether every row has been looked at. */
  done(): boolean
  /** How many matches there are so far, the names of columns included. */
  total(): number
  /** How many cells match in a row, or undefined when it has not been looked at. */
  countIn(row: number): number | undefined
  /**
   * The match after `place`, or before it when `way` is -1, going round at the end; `place` itself counts first when
   * `here`. Null when there is none, and undefined when it cannot be told yet: the search then goes on from there,
   * so that asking again after some progress gives it soon.
   */
  nextFrom(place: FoundPlace, way: 1 | -1, here?: boolean): FoundPlace | null | undefined
  /** Which of the matches the one at `place` is, counted from 1 at the first column name. */
  placeOf(place: FoundPlace): number
}

/**
 * Searches the column names and the cells of a result for `text`, as the grid shows them, but all of a long value, and
 * whatever the case. There can be millions of cells, so it goes over them in pieces, and `onProgress` is told after each. It begins at row
 * `from`, so that what is nearest to the active cell is found first, and goes round. Only how many cells of a row match
 * is kept: which ones is quickly found again. `narrows` is a search of the same rows for a part of `text`: the rows it
 * found nothing in are not looked at again.
 */
export function searchResult(
  columns: ColumnInfo[],
  rows: CellValue[][],
  text: string,
  from: number,
  onProgress: () => void,
  narrows?: ResultSearch
): ResultSearch {
  const wanted = text.toLowerCase()
  const has = (shown: string): boolean => shown.toLowerCase().includes(wanted)
  /** How many cells match in each row, or -1 for one that has not been looked at yet. */
  const counts: number[] = []
  let looked = 0
  let total = 0
  /** The row to look at next, and which way it goes from there. */
  let next = Math.max(0, from)
  let step: 1 | -1 = 1
  let timer: ReturnType<typeof setTimeout> | undefined

  /** The columns that match in a row, or in the names for row -1. */
  const matchesIn = (row: number): number[] => {
    const found: number[] = []
    for (let c = 0; c < columns.length; c++) {
      if (has(row < 0 ? columns[c].name : wholeText(rows[row][c], columns[c].numbers))) found.push(c)
    }
    return found
  }
  const names = matchesIn(-1)

  const slice = (): void => {
    timer = undefined
    // More rows may have come since.
    while (counts.length < rows.length) counts.push(-1)
    const until = performance.now() + SLICE_MS
    while (looked < rows.length) {
      if (next >= rows.length) next = 0
      else if (next < 0) next = rows.length - 1
      if (counts[next] === -1) {
        const count = narrows?.countIn(next) === 0 ? 0 : matchesIn(next).length
        counts[next] = count
        total += count
        looked++
        if (performance.now() > until) break
      }
      next += step
    }
    if (looked < rows.length) timer = setTimeout(slice)
    // Let go of, or each letter typed would keep the searches before it.
    else narrows = undefined
    onProgress()
  }

  return {
    start: (): void => {
      if (timer === undefined) slice()
    },
    stop: (): void => clearTimeout(timer),
    done: (): boolean => looked === rows.length,
    total: (): number => names.length + total,
    countIn: (row: number): number | undefined => (counts[row] === -1 ? undefined : counts[row]),
    nextFrom: (place: FoundPlace, way: 1 | -1, here = false): FoundPlace | null | undefined => {
      const last = rows.length - 1
      let row = Math.min(place.row, last)
      // The row of `place` is come to twice: for what is past it, and at the end for the rest.
      for (let turn = 0; turn <= rows.length + 1; turn++) {
        const count = row < 0 ? names.length : (counts[row] ?? -1)
        if (count === -1) {
          next = row
          step = way
          return undefined
        }
        if (count > 0) {
          const columnsHere = row < 0 ? names : matchesIn(row)
          const past = (column: number): boolean =>
            turn > 0 || (here && column === place.column) || (way === 1 ? column > place.column : column < place.column)
          const column = way === 1 ? columnsHere.find(past) : columnsHere.findLast(past)
          if (column !== undefined) return { row, column }
        }
        row += way
        if (row > last) row = -1
        else if (row < -1) row = last
      }
      return null
    },
    placeOf: ({ row, column }: FoundPlace): number => {
      const before = (row < 0 ? names : matchesIn(row)).filter((each) => each <= column).length
      let count = row < 0 ? 0 : names.length
      for (let r = 0; r < row; r++) count += Math.max(0, counts[r])
      return count + before
    }
  }
}
