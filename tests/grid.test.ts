// The grid of a result: what its cells show, how wide its columns are and which of them are drawn, what is copied
// from it, and what it tells a screen reader.
/// <reference path="../src/renderer/src/env.d.ts" />
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { CellValue, ColumnInfo } from '../src/shared/protocol'
import { Grid, autoColumnWidth, columnWindow, copyCells, formatCell, keyedColumnWidth } from '../src/renderer/src/components/Grid'
import { MAX_AUTO_WIDTH, MIN_AUTO_WIDTH } from '../src/renderer/src/columnFit'
import { gridViews } from '../src/renderer/src/state/rows'
import type { GridSelection } from '../src/renderer/src/state/rows'
import { tagsWith } from './helpers/markup'

const column = (name: string): ColumnInfo => ({ name, type: 'VARCHAR', align: 'left' })
const never = (): void => {
  throw new Error('not expected')
}

describe('formatCell', () => {
  it('shows scalars as they are and NULL by name', () => {
    expect(formatCell(null)).toBe('NULL')
    expect(formatCell(42)).toBe('42')
    expect(formatCell(true)).toBe('true')
    expect(formatCell('duck')).toBe('duck')
  })

  it('keeps the sign of a negative zero', () => {
    expect(formatCell(-0)).toBe('-0.0')
    // A nested value says it the same way.
    expect(formatCell([-0, 1])).toBe('[-0.0,1]')
    expect(formatCell(0)).toBe('0')
    expect(formatCell(-0.5)).toBe('-0.5')
  })

  it('marks line breaks and cuts long text short', () => {
    expect(formatCell('a\r\nb\nc\rd')).toBe('a↵b↵c↵d')
    const shown = formatCell('x'.repeat(5000))
    expect(shown).toBe('x'.repeat(1000) + '…')
  })

  it('writes a nested value as JSON, cut short like any other', () => {
    expect(formatCell([1, 'a', null])).toBe('[1,"a",null]')
    expect(formatCell({ k: [1, 2] })).toBe('{"k":[1,2]}')
    const long = Array.from({ length: 5000 }, (_, index) => index)
    expect(formatCell(long)).toBe(JSON.stringify(long).slice(0, 1000) + '…')
  })

  it('writes a nested value out once, however often it is shown', () => {
    let reads = 0
    const value = { name: 'ann' } as { [key: string]: CellValue }
    // Counts how often the value is turned into JSON.
    Object.defineProperty(value, 'toJSON', {
      enumerable: false,
      value: () => {
        reads++
        return { name: 'ann' }
      }
    })
    expect(formatCell(value)).toBe('{"name":"ann"}')
    expect(formatCell(value)).toBe('{"name":"ann"}')
    expect(reads).toBe(1)
    // Another value that reads the same is still its own.
    expect(formatCell({ name: 'ann' })).toBe('{"name":"ann"}')
  })

  it('shows a large integer or decimal inside a list or struct as a number, as its column says it is', () => {
    expect(formatCell(['1', '2.50'], { list: 'number' })).toBe('[1,2.50]')
    expect(formatCell({ id: '9007199254740993', name: '7' }, { struct: { id: 'number' } })).toBe(
      '{"id":9007199254740993,"name":"7"}'
    )
    // Without a shape, as for a VARCHAR list, text stays text.
    expect(formatCell(['1', '2'])).toBe('["1","2"]')
  })

  it('does not show the text worked out for one shape for another', () => {
    const value = ['1'] as CellValue
    expect(formatCell(value)).toBe('["1"]')
    expect(formatCell(value, { list: 'number' })).toBe('[1]')
    expect(formatCell(value, { list: 'number' })).toBe('[1]')
  })
})

describe('columnWindow', () => {
  // Five columns, 100 wide.
  const offsets = [0, 100, 200, 300, 400, 500]

  it('takes the columns that reach into the pixels asked for', () => {
    expect(columnWindow(offsets, 0, 100)).toEqual({ first: 0, last: 1 })
    expect(columnWindow(offsets, 150, 250)).toEqual({ first: 1, last: 3 })
    expect(columnWindow(offsets, 100, 300)).toEqual({ first: 1, last: 3 })
    expect(columnWindow(offsets, 199, 201)).toEqual({ first: 1, last: 3 })
  })

  it('takes every column when the pixels cover them all', () => {
    expect(columnWindow(offsets, -2000, 2500)).toEqual({ first: 0, last: 5 })
    expect(columnWindow(offsets, 0, 500)).toEqual({ first: 0, last: 5 })
  })

  it('takes none past either end, and none of no columns', () => {
    expect(columnWindow(offsets, 600, 900)).toEqual({ first: 5, last: 5 })
    expect(columnWindow(offsets, -900, -600)).toEqual({ first: 0, last: 0 })
    expect(columnWindow([0], -2000, 2000)).toEqual({ first: 0, last: 0 })
  })

  it('works with columns of different widths', () => {
    const uneven = [0, 36, 500, 510.5, 2000]
    expect(columnWindow(uneven, 505, 511)).toEqual({ first: 2, last: 4 })
    expect(columnWindow(uneven, 510.5, 600)).toEqual({ first: 3, last: 4 })
    expect(columnWindow(uneven, 510.4, 510.5)).toEqual({ first: 2, last: 3 })
  })

  it('leaves most of a very wide result out', () => {
    const wide = Array.from({ length: 2001 }, (_, index) => index * 80)
    const { first, last } = columnWindow(wide, 80_000 - 2000, 80_000 + 1200 + 2000)
    expect(first).toBe(975)
    expect(last).toBe(1040)
  })
})

describe('autoColumnWidth', () => {
  it('measures a nested value as its cell shows it, with its numbers unquoted', () => {
    const numbers: ColumnInfo = { name: 'v', type: 'BIGINT[]', align: 'left', numbers: { list: 'number' } }
    const value = ['1000000000000', '2000000000000', '3000000000000', '4000000000000'] as CellValue
    expect(autoColumnWidth(numbers, 0, [[value]])).toBe(
      Math.ceil(formatCell(value, numbers.numbers).length * 7.3) + 15
    )
    expect(formatCell(value, numbers.numbers)).not.toContain('"')
  })

  it('makes room for the name and for the values in the first rows', () => {
    expect(autoColumnWidth(column('customer'), 0, [])).toBe(Math.ceil(8 * 7.3) + 15)
    expect(autoColumnWidth(column('id'), 1, [[1, 'a longer value']])).toBe(Math.ceil(14 * 7.3) + 15)
    // A short name leaves some room to click on.
    expect(autoColumnWidth(column('id'), 0, [])).toBe(MIN_AUTO_WIDTH)
  })

  it('asks for no more for a long name than for a long value', () => {
    // An expression without an alias is named after its text, which can be any length.
    const widest = autoColumnWidth(column('v'), 0, [['x'.repeat(400)]])
    expect(widest).toBe(MAX_AUTO_WIDTH)
    expect(autoColumnWidth(column('case when ' + 'x'.repeat(400) + ' end'), 0, [])).toBe(widest)
  })
})

describe('resizing a column of the grid with the keyboard', () => {
  it('widens it with Alt+Right and narrows it with Alt+Left, a step at a time', () => {
    expect(keyedColumnWidth(100, 'ArrowRight')).toBe(116)
    expect(keyedColumnWidth(100, 'ArrowLeft')).toBe(84)
  })

  it('makes it no narrower than a drag can', () => {
    expect(keyedColumnWidth(40, 'ArrowLeft')).toBe(36)
    expect(keyedColumnWidth(36, 'ArrowLeft')).toBe(36)
  })

  it('leaves the other keys to move between the cells', () => {
    expect(keyedColumnWidth(100, 'ArrowUp')).toBeNull()
    expect(keyedColumnWidth(100, 'Home')).toBeNull()
  })
})

describe('copyCells', () => {
  const columns = [column('id'), column('name')]
  const rows: CellValue[][] = [
    [1, 'ann'],
    [2, 'bob']
  ]
  const all = { top: 0, bottom: 1, left: 0, right: 1 }

  it('hands over the text and reports nothing', () => {
    let written = ''
    expect(copyCells(columns, rows, all, true, '\n', (text) => (written = text))).toBeNull()
    expect(written).toBe('id\tname\n1\tann\n2\tbob')
  })

  it('says so when the text cannot be handed over', () => {
    const problem = copyCells(columns, rows, all, false, '\n', () => {
      throw new RangeError('Invalid string length')
    })
    expect(problem).toContain('Nothing was copied: Invalid string length.')
    expect(problem).toContain('Save Results As')
  })

  it('says so when the text cannot be built', () => {
    // A value that cannot be written out stands in for a selection too large to be one string.
    const cyclic: CellValue[] = []
    cyclic.push(cyclic)
    let written: string | null = null
    const problem = copyCells(columns, [[1, cyclic]], { top: 0, bottom: 0, left: 0, right: 1 }, false, '\n', (text) => (written = text))
    expect(problem).toMatch(/^Nothing was copied: /)
    expect(written).toBeNull()
  })
})

describe('copying from a grid with nothing selected', () => {
  const columns: ColumnInfo[] = [{ name: 'a', type: 'BIGINT', align: 'right' }]
  const rows: CellValue[][] = [[0], [1]]
  const copy = (from: CellValue[][], headers: boolean): { problem: string | null; written: string | null } => {
    let written: string | null = null
    const problem = copyCells(columns, from, null, headers, '\n', (text) => (written = text))
    return { problem, written }
  }

  it.each([false, true])('says so and leaves the clipboard alone when there are rows (with headers: %s)', (headers) => {
    const { problem, written } = copy(rows, headers)
    expect(written).toBeNull()
    expect(problem).toMatch(/^Nothing was copied: no cells are selected\./)
  })

  it('copies the names of a result without rows, and says so when asked for its cells', () => {
    expect(copy([], true)).toEqual({ problem: null, written: 'a' })
    const { problem, written } = copy([], false)
    expect(written).toBeNull()
    expect(problem).toMatch(/^Nothing was copied: the result has no rows\./)
  })
})

describe('the grid, to a screen reader', () => {
  const columns: ColumnInfo[] = [
    { name: 'id', type: 'INTEGER', align: 'right' },
    { name: 'name', type: 'VARCHAR', align: 'left' }
  ]
  const rows: CellValue[][] = [
    [1, 'ann'],
    [2, null],
    [3, 'cy']
  ]
  const render = (viewKey: string, selection: GridSelection | null, rowCount = rows.length): string => {
    gridViews.set(viewKey, { scrollTop: 0, scrollLeft: 0, resized: {}, selection })
    return renderToStaticMarkup(
      createElement(Grid, { viewKey, columns, rows: rows.slice(0, rowCount), rowCount, onView: never, onSave: never })
    )
  }

  it('counts the header as a row and the row numbers as a column', () => {
    const html = render('a11y:plain', null)
    const [grid] = tagsWith(html, 'role="grid"')
    expect(grid).toContain('aria-rowcount="4"')
    expect(grid).toContain('aria-colcount="3"')
    expect(tagsWith(html, 'role="row"').map((tag) => /aria-rowindex="(\d+)"/.exec(tag)?.[1])).toEqual(['1', '2', '3', '4'])
    // The corner, then one header for each column.
    expect(tagsWith(html, 'role="columnheader"').map((tag) => /aria-colindex="(\d+)"/.exec(tag)?.[1])).toEqual(['1', '2', '3'])
    expect(tagsWith(html, 'role="rowheader"')).toHaveLength(3)
    const cells = tagsWith(html, 'role="gridcell"')
    expect(cells).toHaveLength(6)
    expect(cells.slice(0, 2).map((tag) => /aria-colindex="(\d+)"/.exec(tag)?.[1])).toEqual(['2', '3'])
  })

  it('names no cell as the active one until something is selected', () => {
    const html = render('a11y:none', null)
    expect(html).not.toContain('aria-activedescendant')
    expect(html).not.toContain('aria-selected="true"')
  })

  it('names the cell the selection ends on, and says which cells are selected', () => {
    const html = render('a11y:selected', { anchor: { row: 0, column: 0 }, focus: { row: 1, column: 1 } })
    const active = /aria-activedescendant="([^"]+)"/.exec(tagsWith(html, 'role="grid"')[0])?.[1]
    expect(active).toBeTruthy()
    const named = tagsWith(html, `id="${active}"`)
    expect(named).toHaveLength(1)
    expect(named[0]).toContain('is-focus')
    expect(named[0]).toContain('role="gridcell"')
    expect(named[0]).toContain('aria-colindex="3"')
    expect(tagsWith(html, 'aria-selected="true"')).toHaveLength(4)
    expect(tagsWith(html, 'aria-selected="false"')).toHaveLength(2)
  })

  it('does not name a cell that is not in the DOM', () => {
    // The selection was made when there were more rows than have arrived this time.
    const html = render('a11y:gone', { anchor: { row: 2, column: 0 }, focus: { row: 2, column: 0 } }, 1)
    expect(html).not.toContain('aria-activedescendant')
  })

  it('is still a grid with a header when there are no rows', () => {
    const html = render('a11y:empty', null, 0)
    expect(tagsWith(html, 'role="grid"')[0]).toContain('aria-rowcount="1"')
    expect(tagsWith(html, 'role="row"')).toHaveLength(1)
  })
})
