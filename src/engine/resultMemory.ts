/**
 * How much of the page's memory the results of all query windows take together, and how much there is for them.
 *
 * The page keeps the rows of every result it shows, and Chromium gives a page 4 GB for that at most, however much memory
 * the computer has: past it the page is gone, with whatever was not saved in it. A result of 200,000 rows takes that
 * when it is wide or has long texts in it, and so do some that are not when many windows have one. So rows are counted
 * here before they are sent, and a result is cut off where there is no more room.
 */
import type { CellValue } from '../shared/protocol'

/**
 * What the results may take together. The page was seen to go at 3.5 GB of rows. What is left is for all else that is in
 * it, for what comes in faster than it is put away, and for copying and saving. 200,000 rows of 60 numbers take
 * some 200 to 300 MB of this.
 */
export const DEFAULT_RESULT_MEMORY = 2 * 1024 ** 3

/**
 * What a query window may have in any case, also when the others have taken all there is: enough for a small result, so
 * that a query for a count still gives it.
 */
export const LEAST_OF_A_WINDOW = 1024 ** 2

/**
 * About how many bytes a row takes in the page. Measured in Electron 45, whose page keeps a reference in 4 bytes, and
 * rounded up: a row is a list of 32 bytes and a reference for each value. A whole number of up to 30 bits, a null and a
 * boolean are in the reference; any other number takes 12 bytes more; a text 12 and its characters, of one byte each
 * unless one of them is past Latin-1; and what is nested as much as what is in it, with a little for itself.
 */
export function rowSize(row: CellValue[]): number {
  let size = 32
  for (const value of row) size += valueSize(value)
  return size
}

const TWO_BYTE = /[^\0-\xff]/

function valueSize(value: CellValue): number {
  if (value === null || typeof value === 'boolean') return 4
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) < 2 ** 30 ? 4 : 16
  if (typeof value === 'string') return value === '' ? 4 : 20 + value.length * (TWO_BYTE.test(value) ? 2 : 1)
  if (Array.isArray(value)) return 4 + rowSize(value)
  let size = 60
  for (const key in value) size += 12 + valueSize(value[key])
  return size
}

export class ResultMemory {
  /** What the results of each query window take. */
  private readonly taken = new Map<string, number>()
  private total = 0

  constructor(private readonly limit: number = DEFAULT_RESULT_MEMORY) {}

  /** Counts as many of the rows as there is room for as those of a query window. Gives how many those are, and their size. */
  take(tabId: string, rows: CellValue[][]): { count: number; size: number } {
    const before = this.taken.get(tabId) ?? 0
    const room = Math.max(this.limit - this.total, LEAST_OF_A_WINDOW - before)
    let count = 0
    let size = 0
    for (; count < rows.length; count++) {
      const more = size + rowSize(rows[count])
      if (more > room) break
      size = more
    }
    this.set(tabId, before + size)
    return { count, size }
  }

  /** The results of a query window are gone: it is closed, or runs something else. */
  release(tabId: string): void {
    this.set(tabId, 0)
  }

  /** Forgets all that was counted, for what a page says it has. */
  startFrom(held: { [tabId: string]: number }): void {
    this.taken.clear()
    this.total = 0
    for (const [tabId, size] of Object.entries(held)) this.set(tabId, size)
  }

  private set(tabId: string, size: number): void {
    this.total += size - (this.taken.get(tabId) ?? 0)
    if (size > 0) this.taken.set(tabId, size)
    else this.taken.delete(tabId)
  }
}
