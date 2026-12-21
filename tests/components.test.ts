/** The parts of the grid and Object Explorer that can be tried without a window. */
/// <reference path="../src/renderer/src/env.d.ts" />
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { CatalogDatabase, CellValue, ColumnInfo } from '../src/shared/protocol'
import {
  activeCell,
  autoColumnWidth,
  columnSelection,
  columnWindow,
  copyCells,
  formatCell,
  movedSelection,
  upToDate,
  rowSelection,
  scrollToShow,
  wholeSelection
} from '../src/renderer/src/components/Grid'
import { ObjectExplorer, togglesOnClick } from '../src/renderer/src/components/ObjectExplorer'
import { leavesMenu, movesUnder } from '../src/renderer/src/components/ContextMenu'
import { ValueViewer, closesViewer, memberShape } from '../src/renderer/src/components/ValueViewer'
import type { DatabaseActions } from '../src/renderer/src/components/ObjectExplorer'

const column = (name: string): ColumnInfo => ({ name, type: 'VARCHAR', align: 'left' })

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
    expect(autoColumnWidth(numbers, 0, [[value]])).toBe(Math.round(formatCell(value, numbers.numbers).length * 7.3 + 18))
    expect(formatCell(value, numbers.numbers)).not.toContain('"')
  })

  it('makes room for the name and for the values in the first rows', () => {
    expect(autoColumnWidth(column('customer'), 0, [])).toBe(Math.round(8 * 7.3 + 18))
    expect(autoColumnWidth(column('id'), 1, [[1, 'a longer value']])).toBe(Math.round(14 * 7.3 + 18))
    expect(autoColumnWidth(column('id'), 0, [])).toBe(Math.round(4 * 7.3 + 18))
  })

  it('asks for no more for a long name than for a long value', () => {
    // An expression without an alias is named after its text, which can be any length.
    const widest = autoColumnWidth(column('v'), 0, [['x'.repeat(400)]])
    expect(widest).toBe(Math.round(60 * 7.3 + 18))
    expect(autoColumnWidth(column('case when ' + 'x'.repeat(400) + ' end'), 0, [])).toBe(widest)
  })
})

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

describe('closesViewer', () => {
  const key = (key: string, more: Partial<{ repeat: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {}) => ({
    key,
    repeat: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...more
  })

  it('closes on Enter wherever the keyboard is, except on a button, which Enter presses', () => {
    expect(closesViewer(key('Enter'), false)).toBe(true)
    expect(closesViewer(key('Enter'), true)).toBe(false)
  })

  it('does not close on the Enter that opened it and is still held down', () => {
    expect(closesViewer(key('Enter', { repeat: true }), false)).toBe(false)
  })

  it('leaves the keys that scroll the value alone', () => {
    for (const name of ['ArrowDown', 'PageDown', ' ', 'Home', 'End']) expect(closesViewer(key(name), false)).toBe(false)
    expect(closesViewer(key('Enter', { ctrlKey: true }), false)).toBe(false)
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

describe('ObjectExplorer', () => {
  const never = (): void => {
    throw new Error('not expected')
  }
  const actions: DatabaseActions = {
    open: never,
    detach: never,
    setReadOnly: never,
    newQuery: never,
    saveToFile: never,
    script: never,
    scriptMacro: never,
    retry: never,
    forget: never,
    refresh: never
  }
  const catalog: CatalogDatabase[] = [
    {
      name: 'memory',
      path: null,
      readOnly: false,
      objects: [
        {
          kind: 'table',
          schema: 'main',
          name: 'ducks',
          columns: [{ name: 'feather_count', type: 'INTEGER', nullable: true }]
        },
        { kind: 'view', schema: 'main', name: 'geese', columns: [{ name: 'honk', type: 'VARCHAR', nullable: false }] }
      ],
      macros: [
        { schema: 'main', name: 'quack', table: false, overloads: [[{ name: 'times', type: 'INTEGER' }]] },
        {
          schema: 'main',
          name: 'flock',
          table: true,
          overloads: [[], [{ name: 'size', type: null }]]
        }
      ]
    }
  ]

  it('lists databases, tables and views, with the tables closed', () => {
    const html = renderToStaticMarkup(
      createElement(ObjectExplorer, {
        engine: { state: 'ready', version: '1.2.3', database: 'memory' },
        catalog,
        unavailable: [{ name: 'gone', path: '/tmp/gone.duckdb', readOnly: false, error: 'No such file' }],
        actions
      })
    )
    expect(html).toContain('Local (DuckDB 1.2.3)')
    expect(html).toContain('main.ducks')
    expect(html).toContain('main.geese')
    expect(html).toContain('not available')
    // A closed table can still be opened, and its columns are not there until it is.
    expect(html).toMatch(/aria-expanded="false"[^>]*>(?:(?!tree-row).)*main\.ducks/)
    expect(html).not.toContain('feather_count')
    expect(html).not.toContain('honk')
  })

  it('lists macros in a folder of their own, closed, and says which are table macros', () => {
    const html = renderToStaticMarkup(
      createElement(ObjectExplorer, {
        engine: { state: 'ready', version: '1.2.3', database: 'memory' },
        catalog,
        unavailable: [],
        actions
      })
    )
    expect(html).toMatch(/aria-setsize="3"[^>]*>(?:(?!tree-row).)*>Macros</)
    expect(html).toMatch(/aria-expanded="false"[^>]*>(?:(?!tree-row).)*icon-macro(?:(?!tree-row).)*main\.quack/)
    expect(html).toMatch(/icon-table-macro(?:(?!tree-row).)*main\.flock<\/span><span class="tree-detail">table</)
    // The overloads are not there until a macro is opened.
    expect(html).not.toContain('quack(')
  })
})

describe('the value viewer', () => {
  const scalars = (value: CellValue): string[] => {
    const viewed = { column: { name: 'v', type: 'DOUBLE[]', align: 'left' as const }, row: 0, value }
    const html = renderToStaticMarkup(createElement(ValueViewer, { viewed, onClose: () => {} }))
    return [...html.matchAll(/<span class="value-scalar">([^<]*)<\/span>/g)].map((match) => match[1])
  }

  it('keeps the sign of a negative zero inside a list or struct', () => {
    expect(scalars([-0, 0, 1.5])).toEqual(['-0.0', '0', '1.5'])
    expect(scalars({ z: -0, inner: [-0], ok: true })).toEqual(['-0.0', '-0.0', 'true'])
  })

  const shaped = (value: CellValue, numbers: ColumnInfo['numbers'], type = 'STRUCT'): string =>
    renderToStaticMarkup(
      createElement(ValueViewer, { viewed: { column: { name: 'v', type, align: 'left', numbers }, row: 0, value }, onClose: () => {} })
    )
  const spans = (html: string, kind: string): string[] =>
    [...html.matchAll(new RegExp(`<span class="${kind}">([^<]*)</span>`, 'g'))].map((match) => match[1].replaceAll('&quot;', '"'))

  it('shows a large integer or decimal inside a struct as a number, and other text as text', () => {
    const html = shaped({ id: '9007199254740993', name: '7', price: '2.50' }, { struct: { id: 'number', price: 'number' } })
    expect(spans(html, 'value-scalar')).toEqual(['9007199254740993', '2.50'])
    expect(spans(html, 'value-string')).toEqual(['"7"'])
  })

  it('follows the shape into lists, maps and unions', () => {
    expect(spans(shaped(['1', '2'], { list: 'number' }, 'BIGINT[]'), 'value-scalar')).toEqual(['1', '2'])
    const map = shaped([{ key: 'a', value: '10' }], { map: { value: 'number' } }, 'MAP(VARCHAR, HUGEINT)')
    expect(spans(map, 'value-scalar')).toEqual(['10'])
    expect(spans(map, 'value-string')).toEqual(['"a"'])
    const union = shaped({ tag: 'n', value: '5' }, { union: { n: 'number' } }, 'UNION(n BIGINT, s VARCHAR)')
    expect(spans(union, 'value-scalar')).toEqual(['5'])
    expect(spans(union, 'value-string')).toEqual(['"n"'])
    // A member the union does not list is text.
    expect(spans(shaped({ tag: 's', value: '5' }, { union: { n: 'number' } }), 'value-string')).toEqual(['"s"', '"5"'])
  })
})

describe('memberShape', () => {
  it('reads a member of a list, a struct, an unnamed struct, a map and a union', () => {
    expect(memberShape(['1'], { list: 'number' }, '0')).toBe('number')
    expect(memberShape({ a: '1', b: '2' }, { struct: { a: 'number' } }, 'a')).toBe('number')
    expect(memberShape({ a: '1', b: '2' }, { struct: { a: 'number' } }, 'b')).toBeUndefined()
    expect(memberShape(['x', '1'], { struct: { 1: 'number' } }, '1')).toBe('number')
    expect(memberShape([{ key: 'a', value: '1' }], { map: { value: 'number' } }, '0')).toEqual({ struct: { value: 'number' } })
    expect(memberShape({ tag: 'n', value: '1' }, { union: { n: 'number' } }, 'value')).toBe('number')
    expect(memberShape({ tag: 'n', value: '1' }, { union: { n: 'number' } }, 'tag')).toBeUndefined()
  })

  it('reads nothing from a key an object has of its own', () => {
    expect(memberShape({ toString: '1' }, { struct: {} }, 'toString')).toBeUndefined()
    expect(memberShape({ tag: 'constructor', value: '1' }, { union: {} }, 'value')).toBeUndefined()
  })
})

describe('leavesMenu', () => {
  // A menu holding one item; anything else is outside it.
  const item = {} as Node
  const menu = { contains: (node: Node): boolean => node === item }

  it('is so when the keyboard goes to something outside the menu, as when a shortcut puts it in the editor', () => {
    expect(leavesMenu(menu, {} as Node)).toBe(true)
  })

  it('is not so for a move between the items of the menu', () => {
    expect(leavesMenu(menu, item)).toBe(false)
  })

  it('is not so when the keyboard goes nowhere: the window losing it is handled as that', () => {
    expect(leavesMenu(menu, null)).toBe(false)
    expect(leavesMenu(null, {} as Node)).toBe(false)
  })
})

describe('movesUnder', () => {
  // A grid inside a results pane; the menu was opened on the grid.
  const grid = {} as Node
  const pane = { contains: (node: unknown): boolean => node === grid || node === pane }
  const neighbour = { contains: (node: unknown): boolean => node === neighbour }

  it('is so for a scroll of what holds the grid, as when a wheel over a neighbour scrolls the pane', () => {
    expect(movesUnder(pane, grid)).toBe(true)
  })

  it('is not so for a scroll of something beside it', () => {
    expect(movesUnder(neighbour, grid)).toBe(false)
  })

  it('is not so when there is nothing it was opened on, or nothing that scrolled', () => {
    expect(movesUnder(pane, null)).toBe(false)
    expect(movesUnder(null, grid)).toBe(false)
    expect(movesUnder({}, grid)).toBe(false)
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

describe('togglesOnClick', () => {
  it('opens or closes a node on the first click only, so a double-click leaves it open', () => {
    expect(togglesOnClick(1, 'tables', null)).toBe(true)
    expect(togglesOnClick(1, 'tables', 'tables')).toBe(true)
    expect(togglesOnClick(2, 'tables', 'tables')).toBe(false)
    expect(togglesOnClick(3, 'tables', 'tables')).toBe(false)
  })

  it('still does for a click that was not made with the mouse', () => {
    expect(togglesOnClick(0, 'tables', 'tables')).toBe(true)
  })

  it('toggles a node that slid under the pointer, though the system counts the click as a second', () => {
    // Closing Tables moves Views up under the pointer; a quick click there is Views' first.
    expect(togglesOnClick(2, 'views', 'tables')).toBe(true)
    expect(togglesOnClick(3, 'views', 'tables')).toBe(true)
  })
})
