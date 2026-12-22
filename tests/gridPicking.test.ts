// @vitest-environment happy-dom
// Picking whole rows and columns of a grid one by one with Ctrl+click: what is then selected, how the selection goes
// on from there, and what is copied.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, describe, expect, it } from 'vitest'
import {
  activeCell,
  columnSelection,
  movedSelection,
  rangesOf,
  rowSelection,
  toggledSelection,
  upToDate,
  wholeSelection,
  withOthers
} from '../src/renderer/src/components/Grid'
import { mergedSpans, toggledLine } from '../src/renderer/src/lineSpans'
import type { GridSelection } from '../src/renderer/src/state/rows'
import { clipboardText } from '../src/shared/results'
import type { ColumnInfo } from '../src/shared/protocol'
import { settle, startPage, stopPage } from './helpers/page'

afterEach(stopPage)

/** Ten rows of five columns. */
const last = { row: 9, column: 4 }
const pick = (way: 'row' | 'column', lines: number[], from: GridSelection | null = null): GridSelection =>
  lines.reduce<GridSelection | null>((selection, line) => toggledSelection(selection, way, line, last), from)!
/** The rows selected, or the columns, as the first and last of each range. */
const rowsOf = (selection: GridSelection): number[][] => rangesOf(selection, 10).map(({ top, bottom }) => [top, bottom])
const columnsOf = (selection: GridSelection): number[][] => rangesOf(selection, 10).map(({ left, right }) => [left, right])

describe('spans of lines', () => {
  it('are put in order, and joined where they touch or overlap', () => {
    expect(mergedSpans([{ first: 7, last: 7 }, { first: 1, last: 4 }, { first: 2, last: 3 }, { first: 5, last: 5 }])).toEqual([
      { first: 1, last: 5 },
      { first: 7, last: 7 }
    ])
  })

  it('have the nearest line left take the keyboard when one is taken away', () => {
    expect(toggledLine([{ first: 1, last: 5 }], 3, 9)).toEqual({ at: 4, also: [{ first: 1, last: 2 }, { first: 4, last: 5 }] })
    expect(toggledLine([{ first: 1, last: 1 }, { first: 8, last: 8 }], 8, 9)).toEqual({ at: 1, also: [{ first: 1, last: 1 }] })
    expect(toggledLine([{ first: 3, last: 3 }], 3, 9)).toBeNull()
  })

  it('that have no end keep none, and have the keyboard on a line that is there', () => {
    const all = [{ first: 0, last: Infinity }]
    expect(toggledLine(all, 3, 9)).toEqual({ at: 4, also: [{ first: 0, last: 2 }, { first: 4, last: Infinity }] })
    expect(toggledLine(all, 9, 9)).toEqual({ at: 8, also: [{ first: 0, last: 8 }, { first: 10, last: Infinity }] })
    // The only one there is so far: those still to come do not count as one that is left.
    expect(toggledLine(all, 0, 0)).toBeNull()
  })
})

describe('Ctrl+click on row numbers and column headers', () => {
  it('adds whole rows and takes them away again, with the keyboard on the one clicked last', () => {
    const rows = pick('row', [6, 2, 3])
    expect(rowsOf(rows)).toEqual([[2, 3], [6, 6]])
    expect(columnsOf(rows)).toEqual([[0, 4], [0, 4]])
    expect(activeCell(rows)).toEqual({ row: 3, column: 0 })
    const fewer = pick('row', [3], rows)
    expect(rowsOf(fewer)).toEqual([[2, 2], [6, 6]])
    expect(activeCell(fewer)).toEqual({ row: 2, column: 0 })
  })

  it('adds whole columns, also for rows still to come', () => {
    const columns = pick('column', [3, 0])
    expect(rangesOf(columns, 25)).toEqual([
      { top: 0, bottom: 24, left: 0, right: 0 },
      { top: 0, bottom: 24, left: 3, right: 3 }
    ])
    expect(activeCell(columns)).toEqual({ row: 0, column: 0 })
    expect(columnsOf(pick('column', [0], columns))).toEqual([[3, 3]])
  })

  it('leaves the last one selected', () => {
    const one = rowSelection(3, 3, 4)
    expect(pick('row', [3], one)).toBe(one)
  })

  it('takes a row or a column away from rows, columns and everything selected otherwise', () => {
    expect(rowsOf(pick('row', [4], rowSelection(6, 2, 4)))).toEqual([[2, 3], [5, 6]])
    expect(columnsOf(pick('column', [1], columnSelection(0, 2, 9)))).toEqual([[0, 0], [2, 2]])
    expect(rowsOf(pick('row', [0], wholeSelection(9, 4)))).toEqual([[1, 9]])
    expect(columnsOf(pick('column', [4], wholeSelection(9, 4)))).toEqual([[0, 3]])
  })

  it('has everything but some rows reach the rows still to come', () => {
    const upTo25 = (selection: GridSelection): number[][] => rangesOf(selection, 25).map(({ top, bottom }) => [top, bottom])
    const without = pick('row', [0], wholeSelection(9, 4))
    expect(upTo25(without)).toEqual([[1, 24]])
    expect(upTo25(pick('row', [9], wholeSelection(9, 4)))).toEqual([[0, 8], [10, 24]])
    expect(rowsOf(pick('row', [9], wholeSelection(9, 4)))).toEqual([[0, 8]])
    // Every column picked is everything too.
    expect(upTo25(pick('row', [3], columnSelection(0, 4, 9)))).toEqual([[0, 2], [4, 24]])
    // Another one taken away, once there are more rows, and the first one added again.
    const fewer = toggledSelection(without, 'row', 15, { row: 19, column: 4 })
    expect(upTo25(fewer)).toEqual([[1, 14], [16, 24]])
    expect(upTo25(pick('row', [0], fewer))).toEqual([[0, 14], [16, 24]])
    // Going on with Shift+click and Shift with an arrow key.
    expect(upTo25(withOthers(rowSelection(1, 4, 4), without))).toEqual([[1, 24]])
    expect(upTo25(movedSelection(without, true, ({ row, column }) => ({ row: row + 1, column })))).toEqual([[1, 24]])
    // With all of them back it is everything, of which a column can be taken away.
    const all = pick('row', [0], without)
    expect(upTo25(all)).toEqual([[0, 24]])
    expect(columnsOf(pick('column', [1], all))).toEqual([[0, 0], [2, 4]])
    // Rows picked one by one, or up to the last there was, end where they did.
    expect(upTo25(pick('row', [2], rowSelection(0, 9, 4)))).toEqual([[0, 1], [3, 9]])
  })

  it('starts afresh from cells, and from rows when a column is clicked or the other way round', () => {
    expect(pick('row', [5], { anchor: { row: 1, column: 1 }, focus: { row: 2, column: 2 } })).toEqual(rowSelection(5, 5, 4))
    expect(pick('column', [1], pick('row', [2, 5]))).toEqual(columnSelection(1, 1, 9))
    expect(pick('row', [1], pick('column', [2, 4]))).toEqual(rowSelection(1, 1, 4))
  })
})

describe('going on from rows and columns picked one by one', () => {
  const down = (from: { row: number; column: number }) => ({ row: Math.min(9, from.row + 1), column: from.column })
  const right = (from: { row: number; column: number }) => ({ row: from.row, column: Math.min(4, from.column + 1) })
  const left = (from: { row: number; column: number }) => ({ row: from.row, column: Math.max(0, from.column - 1) })

  it('extends the last one with Shift, and keeps the others while whole rows or columns stay whole', () => {
    expect(rowsOf(movedSelection(pick('row', [1, 5]), true, down))).toEqual([[1, 1], [5, 6]])
    expect(columnsOf(movedSelection(pick('column', [0, 2]), true, right))).toEqual([[0, 0], [2, 3]])
    expect(rowsOf(withOthers(rowSelection(5, 8, 4), pick('row', [1, 5])))).toEqual([[1, 1], [5, 8]])
    // A block cut out of the last row, and columns, are something else.
    expect(rangesOf(movedSelection(pick('row', [1, 5]), true, left), 10)).toEqual([{ top: 5, bottom: 5, left: 0, right: 3 }])
    expect(withOthers(columnSelection(0, 2, 9), pick('row', [1, 5]))).toEqual(columnSelection(0, 2, 9))
  })

  it('keeps them in a result of one column too', () => {
    const one = { row: 9, column: 0 }
    const picked = toggledSelection(toggledSelection(null, 'row', 1, one), 'row', 5, one)
    expect(rowsOf(movedSelection(picked, true, down))).toEqual([[1, 1], [5, 6]])
    // One row that was extended is whole rows as well, and so is everything without its last row.
    const longer = movedSelection(rowSelection(2, 2, 0), true, down, 0)
    expect(longer).toEqual(rowSelection(2, 3, 0))
    expect(rowsOf(toggledSelection(longer, 'row', 6, one))).toEqual([[2, 3], [6, 6]])
    const up = (from: { row: number; column: number }) => ({ row: from.row - 1, column: from.column })
    const shorter = movedSelection(wholeSelection(9, 0), true, up, 0)
    expect(rowsOf(toggledSelection(shorter, 'row', 4, one))).toEqual([[0, 3], [5, 8]])
  })

  it('keeps whole columns in a result of one row too', () => {
    const one = { row: 0, column: 4 }
    const longer = movedSelection(columnSelection(1, 1, 0), true, right, 4)
    expect(longer).toEqual(columnSelection(1, 2, 0))
    const picked = toggledSelection(longer, 'column', 4, one)
    expect(rangesOf(picked, 1)).toEqual([
      { top: 0, bottom: 0, left: 1, right: 2 },
      { top: 0, bottom: 0, left: 4, right: 4 }
    ])
  })

  it('moves to one cell without Shift, from the last one', () => {
    expect(movedSelection(pick('row', [1, 5]), false, down)).toEqual({ anchor: { row: 6, column: 0 }, focus: { row: 6, column: 0 } })
  })

  it('has whole columns reach the rows that have come since', () => {
    const later = upToDate(pick('column', [0, 2]), 19)!
    expect(later.focus.row).toBe(19)
    expect(later.also).toEqual([{ first: 0, last: 0 }])
  })
})

describe('copying them', () => {
  const columns: ColumnInfo[] = ['a', 'b', 'c'].map((name) => ({ name, type: 'INTEGER', align: 'right' }))
  const rows = [[1, 2, 3], [4, 5, 6], [7, 8, 9]]

  it('gives rows one after the other and columns side by side, in the order of the grid, under their names', () => {
    const range = (top: number, bottom: number, left: number, right: number) => ({ top, bottom, left, right })
    expect(clipboardText(columns, rows, [range(0, 0, 0, 2), range(2, 2, 0, 2)], true, '\n')).toBe('a\tb\tc\n1\t2\t3\n7\t8\t9')
    expect(clipboardText(columns, rows, [range(0, 2, 0, 0), range(0, 2, 2, 2)], true, '\n')).toBe('a\tc\n1\t3\n4\t6\n7\t9')
    expect(clipboardText(columns, rows, [range(1, 1, 1, 1)], false, '\n')).toBe('5')
  })
})

describe('in the page', () => {
  const start = async (platform: 'win32' | 'darwin' = 'win32') => {
    const app = await startPage({ main: { platform } })
    await app.result([[1], [2], [3], [4]])
    const say = async (on: Element, how: MouseEventInit = {}): Promise<void> => {
      on.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, ...how }))
      window.dispatchEvent(new MouseEvent('mouseup'))
      await settle()
    }
    const number = (row: number): Element => app.one(`.grid-row[data-row="${row}"] .grid-rownum`)
    const selected = (): (string | undefined)[] =>
      [...app.host.querySelectorAll('.grid-cell[aria-selected="true"]')].map((cell) => cell.parentElement!.dataset.row)
    return { app, say, number, selected }
  }

  it('picks rows with Ctrl+click, which a right-click on one of them keeps', async () => {
    const { app, say, number, selected } = await start()
    await say(number(3))
    await say(number(0), { ctrlKey: true })
    await say(number(1), { ctrlKey: true })
    expect(selected()).toEqual(['0', '1', '3'])
    await say(number(3), { button: 2 })
    expect(selected()).toEqual(['0', '1', '3'])
    await say(number(1), { ctrlKey: true })
    expect(selected()).toEqual(['0', '3'])
    app.one('.grid').focus()
    await app.press('c', { ctrlKey: true, code: 'KeyC' })
    expect(app.api.copyText).toHaveBeenLastCalledWith('1\r\n4')
    await say(number(2), { button: 2 })
    expect(selected()).toEqual(['2'])
  })

  it('keeps everything but one row reaching the last row while rows arrive', async () => {
    const { app, say, number, selected } = await start()
    await app.command('execute')
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns: [{ name: 'a', type: 'INTEGER', align: 'right' }] })
    const send = (...values: number[]): Promise<void> =>
      app.say({ type: 'rows', tabId, runId, resultId: 0, rows: values.map((value) => [value]) })
    const copies = async (text: string, shiftKey = false): Promise<void> => {
      app.one('.grid').focus()
      await app.press('c', { ctrlKey: true, shiftKey, code: 'KeyC' })
      expect(app.api.copyText).toHaveBeenLastCalledWith(text)
    }
    await send(1, 2, 3)
    app.one('.grid').focus()
    await app.press('a', { ctrlKey: true, code: 'KeyA' })
    await say(number(1), { ctrlKey: true })
    expect(selected()).toEqual(['0', '2'])
    await send(4, 5)
    // Drawn as selected, and said to be to a screen reader.
    expect(selected()).toEqual(['0', '2', '3', '4'])
    await copies('1\r\n3\r\n4\r\n5')
    await copies('a\r\n1\r\n3\r\n4\r\n5', true)
    await say(number(4), { shiftKey: true })
    await send(6)
    await copies('1\r\n3\r\n4\r\n5\r\n6')
    await say(number(1), { ctrlKey: true })
    await send(7)
    await copies('1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7')
    await app.end()
  })

  it('keeps rows extended with Shift and an arrow key when another is added, in a result of one column', async () => {
    const { app, say, number, selected } = await start()
    await say(number(0))
    app.one('.grid').focus()
    await app.press('ArrowDown', { shiftKey: true })
    await say(number(3), { ctrlKey: true })
    expect(selected()).toEqual(['0', '1', '3'])
    await app.press('a', { ctrlKey: true, code: 'KeyA' })
    await app.press('ArrowUp', { shiftKey: true })
    await say(number(1), { ctrlKey: true })
    expect(selected()).toEqual(['0', '2'])
  })

  it('picks them with Cmd+click on macOS, where Ctrl+click is a right-click', async () => {
    const { say, number, selected } = await start('darwin')
    await say(number(0))
    await say(number(2), { metaKey: true })
    expect(selected()).toEqual(['0', '2'])
    await say(number(3), { ctrlKey: true })
    expect(selected()).toEqual(['3'])
  })

  it.each(['win32', 'darwin'] as const)('selects the row with Shift+Space and the column with Ctrl+Space, on %s', async (platform) => {
    const { app, say, selected } = await start(platform)
    await say(app.one('.grid-row[data-row="1"] .grid-cell'))
    app.one('.grid').focus()
    // Not left to the browser, which would scroll.
    expect(await app.press(' ', { shiftKey: true })).toBe(false)
    expect(selected()).toEqual(['1'])
    expect(app.one('.grid-row[data-row="1"] .grid-rownum').classList.contains('is-selected')).toBe(true)
    await app.press('ArrowDown', { shiftKey: true })
    expect(selected()).toEqual(['1', '2'])
    await say(app.one('.grid-row[data-row="1"] .grid-cell'))
    expect(await app.press(' ', { ctrlKey: true })).toBe(false)
    expect(selected()).toEqual(['0', '1', '2', '3'])
    // With other keys held it is another key, and by itself it is the browser's.
    await say(app.one('.grid-row[data-row="1"] .grid-cell'))
    for (const held of [{}, { ctrlKey: true, shiftKey: true }, { metaKey: true }, { altKey: true, shiftKey: true }]) {
      expect(await app.press(' ', held)).toBe(true)
    }
    expect(selected()).toEqual(['1'])
  })

  it('has the names of number columns on the side of their numbers', async () => {
    const { app } = await start()
    expect(app.one('.grid-hcell').classList.contains('is-right')).toBe(true)
  })
})
