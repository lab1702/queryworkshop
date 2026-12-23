// The rows of Object Explorer, drawn without a page: which there are, what they tell a screen reader, and which row
// the keyboard, a click or a row that has gone leads to.
/// <reference path="../src/renderer/src/env.d.ts" />
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { CatalogDatabase } from '../src/shared/protocol'
import { ObjectExplorer, createTabStop, rowInPlaceOf, togglesOnClick, treeTarget } from '../src/renderer/src/components/ObjectExplorer'
import type { DatabaseActions } from '../src/renderer/src/components/ObjectExplorer'
import { tagsWith } from './helpers/markup'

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
  scriptPart: never,
  retry: never,
  forget: never,
  refresh: never,
  showInFolder: never
}

describe('ObjectExplorer', () => {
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

describe('the name of a row in Object Explorer', () => {
  it('leaves out the triangle, which aria-expanded says already', () => {
    const html = renderToStaticMarkup(
      createElement(ObjectExplorer, {
        engine: { state: 'ready', version: '1.2.3', database: 'memory' },
        catalog: [{ name: 'memory', path: null, readOnly: false, objects: [], macros: [] }],
        unavailable: [],
        actions: {} as DatabaseActions
      })
    )
    const carets = (html.match(/<[a-z][^>]*>/g) ?? []).filter((tag) => tag.includes('tree-caret'))
    expect(carets).toHaveLength(5)
    for (const caret of carets) expect(caret).toContain('aria-hidden="true"')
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

describe('moving through Object Explorer with the keyboard', () => {
  /*
   * 0 Local
   * 1   memory
   * 2     Tables
   * 3       main.ducks
   * 4         feather_count
   * 5     Views
   */
  const levels = [1, 2, 3, 4, 5, 3]

  it('goes up and down one row, and stops at the ends', () => {
    expect(treeTarget(levels, 2, 'ArrowDown', true)).toBe(3)
    expect(treeTarget(levels, 2, 'ArrowUp', true)).toBe(1)
    expect(treeTarget(levels, 5, 'ArrowDown', false)).toBe(-1)
    expect(treeTarget(levels, 0, 'ArrowUp', true)).toBe(-1)
  })

  it('goes to the first and the last row', () => {
    expect(treeTarget(levels, 3, 'Home', true)).toBe(0)
    expect(treeTarget(levels, 3, 'End', true)).toBe(5)
    expect(treeTarget(levels, 0, 'Home', true)).toBe(-1)
    expect(treeTarget(levels, 5, 'End', false)).toBe(-1)
  })

  it('goes a page up and down, and no further than the first and the last row', () => {
    expect(treeTarget(levels, 1, 'PageDown', true, 3)).toBe(4)
    expect(treeTarget(levels, 4, 'PageUp', false, 3)).toBe(1)
    expect(treeTarget(levels, 4, 'PageDown', false, 3)).toBe(5)
    expect(treeTarget(levels, 2, 'PageUp', true, 3)).toBe(0)
    expect(treeTarget(levels, 5, 'PageDown', false, 3)).toBe(-1)
    expect(treeTarget(levels, 0, 'PageUp', true, 3)).toBe(-1)
  })

  it('goes right into an open node, and nowhere from a closed one or a leaf', () => {
    expect(treeTarget(levels, 3, 'ArrowRight', true)).toBe(4)
    expect(treeTarget(levels, 5, 'ArrowRight', false)).toBe(-1)
    expect(treeTarget(levels, 4, 'ArrowRight', false)).toBe(-1)
    // Open, with nothing in it: the next row is not its child.
    expect(treeTarget([1, 2, 3, 3], 2, 'ArrowRight', true)).toBe(-1)
  })

  it('goes left to the parent, and nowhere from the first row', () => {
    expect(treeTarget(levels, 4, 'ArrowLeft', false)).toBe(3)
    // Past the rows of the folder before it.
    expect(treeTarget(levels, 5, 'ArrowLeft', false)).toBe(1)
    expect(treeTarget(levels, 0, 'ArrowLeft', false)).toBe(-1)
  })

  it('leaves the other keys alone', () => {
    expect(treeTarget(levels, 2, 'a', true)).toBe(-1)
    expect(treeTarget(levels, 2, 'Tab', true)).toBe(-1)
  })
})

describe('the row of Object Explorer that Tab stops at', () => {
  it('tells its listeners when it moves, and only then', () => {
    const stop = createTabStop()
    let told = 0
    const unsubscribe = stop.subscribe(() => told++)
    expect(stop.current()).toBeNull()
    stop.move('a')
    stop.move('a')
    expect(stop.current()).toBe('a')
    expect(told).toBe(1)
    stop.move(null)
    expect(told).toBe(2)
    unsubscribe()
    stop.move('b')
    expect(told).toBe(2)
  })

  const table = (name: string): CatalogDatabase['objects'][number] => ({ kind: 'table', schema: 'main', name, columns: [] })
  const catalog: CatalogDatabase[] = [
    { name: 'memory', path: null, readOnly: false, objects: [table('ducks'), table('geese'), table('swans')], macros: [] }
  ]
  const html = renderToStaticMarkup(
    createElement(ObjectExplorer, {
      engine: { state: 'ready', version: '1.2.3', database: 'memory' },
      catalog,
      unavailable: [{ name: 'gone', path: '/tmp/gone.duckdb', readOnly: false, error: 'No such file' }],
      actions
    })
  )
  const items = tagsWith(html, 'role="treeitem"')

  it('is one row, the first, however many rows there are', () => {
    expect(items).toHaveLength(9)
    expect(items.filter((tag) => tag.includes('tabindex="0"'))).toHaveLength(1)
    expect(items[0]).toContain('tabindex="0"')
    expect(items.filter((tag) => tag.includes('tabindex="-1"'))).toHaveLength(8)
  })

  it('says where each row is among its siblings', () => {
    const place = (tag: string): string =>
      `${/aria-level="(\d+)"/.exec(tag)?.[1]}: ${/aria-posinset="(\d+)"/.exec(tag)?.[1]} of ${/aria-setsize="(\d+)"/.exec(tag)?.[1]}`
    expect(items.map(place)).toEqual([
      '1: 1 of 1', // Local
      '2: 1 of 2', // memory
      '3: 1 of 3', // Tables
      '4: 1 of 3',
      '4: 2 of 3',
      '4: 3 of 3',
      '3: 2 of 3', // Views
      '3: 3 of 3', // Macros
      '2: 2 of 2' // gone
    ])
  })
})

describe('the row the keyboard goes to when its own has gone from Object Explorer', () => {
  /*
   * 0 Local
   * 1   memory
   * 2     Tables
   * 3       main.ducks
   * 4         feather_count
   * 5       main.geese
   * 6   sales
   * 7     Tables
   * 8       main.orders
   */
  const levels = [1, 2, 3, 4, 5, 4, 2, 3, 4]
  const without = (...gone: number[]): boolean[] => levels.map((_level, index) => !gone.includes(index))

  it('is the next one of its siblings', () => {
    expect(rowInPlaceOf(levels, without(3, 4), 3)).toBe(5)
  })

  it('is the one before it when it was the last', () => {
    expect(rowInPlaceOf(levels, without(5), 5)).toBe(3)
    // A database detached: the database before it, and not the last row that one shows.
    expect(rowInPlaceOf(levels, without(6, 7, 8), 6)).toBe(1)
  })

  it('is its parent when it was the only one', () => {
    expect(rowInPlaceOf(levels, without(8), 8)).toBe(7)
  })

  it('is the row in place of its parent when that has gone too', () => {
    // On a column of a table that was dropped, and on a table of a database that was detached.
    expect(rowInPlaceOf(levels, without(3, 4), 4)).toBe(5)
    expect(rowInPlaceOf(levels, without(6, 7, 8), 8)).toBe(1)
  })

  it('is none when every row above it has gone', () => {
    expect(rowInPlaceOf(levels, levels.map(() => false), 4)).toBe(-1)
  })
})
