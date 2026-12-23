// Selecting in the grid: whole columns and rows, moving on with the keyboard, the rows a drag can point at, and
// scrolling to what was gone to.
/// <reference path="../src/renderer/src/env.d.ts" />
import { describe, expect, it } from 'vitest'
import {
  activeCell,
  columnSelection,
  movedSelection,
  rowSelection,
  rowsInView,
  scrollToShow,
  upToDate,
  wholeLinesOf,
  wholeSelection
} from '../src/renderer/src/components/Grid'

describe('selecting whole columns, rows and everything', () => {
  it('puts the keyboard on the first row of a column, so it carries on from the top', () => {
    const selection = columnSelection(2, 2, 199_999)
    expect(activeCell(selection)).toEqual({ row: 0, column: 2 })
    expect(selection.anchor).toEqual({ row: 0, column: 2 })
    expect(selection.focus).toEqual({ row: 199_999, column: 2 })
    expect(selection.allRows).toBe(true)
  })

  it('reaches from the column first picked to the one Shift+clicked', () => {
    const selection = columnSelection(1, 4, 9)
    expect(selection.anchor.column).toBe(1)
    expect(selection.focus).toEqual({ row: 9, column: 4 })
    expect(activeCell(selection)).toEqual({ row: 0, column: 4 })
  })

  it('puts the keyboard on the first column of a row, so it carries on from the left', () => {
    expect(rowSelection(7, 7, 49)).toEqual({
      anchor: { row: 7, column: 0 },
      focus: { row: 7, column: 49 },
      active: { row: 7, column: 0 }
    })
    expect(rowSelection(3, 7, 49)).toEqual({
      anchor: { row: 3, column: 0 },
      focus: { row: 7, column: 49 },
      active: { row: 7, column: 0 }
    })
  })

  it('puts the keyboard on the first cell of everything', () => {
    expect(wholeSelection(99, 4)).toEqual({
      anchor: { row: 0, column: 0 },
      focus: { row: 99, column: 4 },
      active: { row: 0, column: 0 },
      allRows: true
    })
  })

  it('starts at the top and the left, which is where Shift+click extends them from', () => {
    // Shift+click keeps the anchor: a column and row 5 of a later one are rows 0 to 5, not 5 to the end.
    expect(columnSelection(1, 1, 2999).anchor).toEqual({ row: 0, column: 1 })
    expect(wholeSelection(2999, 3).anchor).toEqual({ row: 0, column: 0 })
    expect(rowSelection(4, 4, 3).anchor).toEqual({ row: 4, column: 0 })
  })

  it('is the cell the selection reaches when nothing else is said', () => {
    expect(activeCell({ anchor: { row: 1, column: 1 }, focus: { row: 3, column: 2 } })).toEqual({ row: 3, column: 2 })
  })
})

describe('movedSelection', () => {
  const down = (from: { row: number; column: number }) => ({ row: Math.min(9, from.row + 1), column: from.column })

  it('moves on from the first cell of a whole column, not from its last', () => {
    expect(movedSelection(columnSelection(2, 2, 9), false, down)).toEqual({
      anchor: { row: 1, column: 2 },
      focus: { row: 1, column: 2 }
    })
  })

  it('keeps whole columns whole when rows have arrived since they were picked', () => {
    const down19 = (from: { row: number; column: number }) => ({ row: Math.min(19, from.row + 1), column: from.column })
    expect(movedSelection(upToDate(columnSelection(2, 2, 9), 19), true, down19)).toEqual(columnSelection(2, 2, 19))
    expect(upToDate({ anchor: { row: 1, column: 1 }, focus: { row: 2, column: 2 } }, 19)).toEqual({
      anchor: { row: 1, column: 1 },
      focus: { row: 2, column: 2 }
    })
  })

  const up = (from: { row: number; column: number }) => ({ row: Math.max(0, from.row - 1), column: from.column })
  const left = (from: { row: number; column: number }) => ({ row: from.row, column: Math.max(0, from.column - 1) })
  const right = (from: { row: number; column: number }) => ({ row: from.row, column: Math.min(4, from.column + 1) })

  it('leaves a whole column as it is on Shift with the down arrow', () => {
    expect(movedSelection(columnSelection(2, 2, 9), true, down)).toEqual(columnSelection(2, 2, 9))
  })

  it('adds the next column to a whole column, and keeps the keyboard at the top', () => {
    const moved = movedSelection(columnSelection(2, 2, 9), true, right)
    // As Shift+click on the next header does: all the rows, also those still to arrive.
    expect(moved).toEqual(columnSelection(2, 3, 9))
    expect(moved.allRows).toBe(true)
    expect(activeCell(moved)).toEqual({ row: 0, column: 3 })
    expect(movedSelection(moved, true, left)).toEqual(columnSelection(2, 2, 9))
  })

  it('makes a block of a whole column that is cut short from the bottom', () => {
    expect(movedSelection(columnSelection(2, 2, 9), true, up)).toEqual({
      anchor: { row: 0, column: 2 },
      focus: { row: 8, column: 2 }
    })
  })

  it('adds the next row to a whole row, and keeps the keyboard at the left', () => {
    const moved = movedSelection(rowSelection(3, 3, 4), true, down)
    expect(moved).toEqual(rowSelection(3, 4, 4))
    expect(activeCell(moved)).toEqual({ row: 4, column: 0 })
    expect(movedSelection(rowSelection(3, 3, 4), true, right)).toEqual(rowSelection(3, 3, 4))
  })

  it('makes a block of a whole row that is cut short from the right', () => {
    expect(movedSelection(rowSelection(3, 3, 4), true, left)).toEqual({
      anchor: { row: 3, column: 0 },
      focus: { row: 3, column: 3 }
    })
  })

  it('takes a column or a row off everything, and keeps the keyboard at the near end', () => {
    expect(movedSelection(wholeSelection(9, 4), true, left)).toEqual(columnSelection(0, 3, 9))
    expect(movedSelection(wholeSelection(9, 4), true, up)).toEqual(rowSelection(0, 8, 4))
    expect(movedSelection(wholeSelection(9, 4), true, down)).toEqual(wholeSelection(9, 4))
  })

  it('extends a block from where it started', () => {
    const block = { anchor: { row: 1, column: 1 }, focus: { row: 2, column: 1 } }
    expect(movedSelection(block, true, down)).toEqual({ anchor: { row: 1, column: 1 }, focus: { row: 3, column: 1 } })
  })

  it('puts the selection on the first cell when there is none', () => {
    const stay = (from: { row: number; column: number }) => from
    expect(movedSelection(null, true, stay)).toEqual({ anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } })
  })
})

describe('the rows a drag can point at', () => {
  it('are the grid’s own when nothing around it hides any', () => {
    expect(rowsInView({ top: 100, bottom: 300 }, [{ top: 0, bottom: 600 }])).toEqual({ top: 100, bottom: 300, topBy: -1, bottomBy: -1 })
  })

  it('stop at the bottom of the results pane when the grid runs on below it', () => {
    // The second of two stacked grids: its top 100 pixels in view, the rest below the pane.
    const band = rowsInView({ top: 520, bottom: 780 }, [{ top: 300, bottom: 620 }])
    expect(band).toEqual({ top: 520, bottom: 620, topBy: -1, bottomBy: 0 })
  })

  it('stop at the top of the results pane when the grid is scrolled up out of it', () => {
    expect(rowsInView({ top: 200, bottom: 460 }, [{ top: 300, bottom: 620 }])).toEqual({ top: 300, bottom: 460, topBy: 0, bottomBy: -1 })
  })

  it('stop at the edge of whichever scroller hides the rows, innermost first', () => {
    const band = rowsInView({ top: 0, bottom: 1000 }, [
      { top: 50, bottom: 700 },
      { top: 100, bottom: 800 }
    ])
    expect(band).toEqual({ top: 100, bottom: 700, topBy: 1, bottomBy: 0 })
  })

  it('keep a line to point at when the grid is wholly out of view', () => {
    const band = rowsInView({ top: 700, bottom: 900 }, [{ top: 300, bottom: 620 }])
    expect(band.bottom).toBeGreaterThan(band.top)
    expect(band.bottomBy).toBe(0)
  })
})

describe('whole rows and columns by a key', () => {
  const last = { row: 9, column: 4 }
  const block = { anchor: { row: 5, column: 3 }, focus: { row: 2, column: 1 } }

  it('are those the selection reaches', () => {
    const cell = { anchor: { row: 5, column: 3 }, focus: { row: 5, column: 3 } }
    expect(wholeLinesOf(cell, 'row', last)).toEqual(rowSelection(5, 5, 4))
    expect(wholeLinesOf(cell, 'column', last)).toEqual(columnSelection(3, 3, 9))
    expect(wholeLinesOf(block, 'row', last)).toEqual(rowSelection(5, 2, 4))
    expect(wholeLinesOf(block, 'column', last)).toEqual(columnSelection(3, 1, 9))
    expect(wholeLinesOf(null, 'row', last)).toEqual(rowSelection(0, 0, 4))
  })

  it('stay as they are for the same key, and are everything after the other', () => {
    const rows = { ...rowSelection(2, 3, 4), also: [{ first: 7, last: 7 }] }
    expect(wholeLinesOf(rows, 'row', last)).toBe(rows)
    expect(wholeLinesOf(rows, 'column', last)).toEqual(wholeSelection(9, 4))
    const columns = columnSelection(1, 1, 9)
    expect(wholeLinesOf(columns, 'column', last)).toBe(columns)
    expect(wholeLinesOf(columns, 'row', last)).toEqual(wholeSelection(9, 4))
  })
})

describe('scrollToShow', () => {
  it('scrolls nowhere for a band already in view', () => {
    expect(scrollToShow(100, 400, 100, 122)).toBe(0)
    expect(scrollToShow(100, 400, 378, 400)).toBe(0)
  })

  it('scrolls down just far enough for a band below the view', () => {
    expect(scrollToShow(100, 400, 450, 472)).toBe(72)
  })

  it('scrolls up just far enough for a band above the view', () => {
    expect(scrollToShow(100, 400, 60, 82)).toBe(-40)
  })

  it('shows the top of a band taller than the view', () => {
    expect(scrollToShow(100, 110, 150, 172)).toBe(50)
  })
})
