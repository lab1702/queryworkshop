// The keyboard finds a row to be on when its own has gone from Object Explorer, whose rows are named
// without their triangles; the grid says so when there is nothing to copy; and the results pane keeps
// how far it was scrolled for as long as a run's results are there.
/// <reference path="../src/renderer/src/env.d.ts" />
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import type { CellValue, ColumnInfo } from '../src/shared/protocol'
import { copyCells } from '../src/renderer/src/components/Grid'
import { ObjectExplorer, rowInPlaceOf } from '../src/renderer/src/components/ObjectExplorer'
import type { DatabaseActions } from '../src/renderer/src/components/ObjectExplorer'
import { scrollOwner } from '../src/renderer/src/components/ResultsPane'
import { gridViews } from '../src/renderer/src/state'
import type { GridView, QueryTab } from '../src/renderer/src/state'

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

describe('what the scroll position of a results pane is kept by', () => {
  afterEach(() => gridViews.clear())

  const view = (): GridView => ({ scrollTop: 0, scrollLeft: 0, resized: {}, selection: null })
  const tab = (run: string, messages: QueryTab['messages'], rowCount = 1): Pick<QueryTab, 'results' | 'messages' | 'plans'> => ({
    results: [1, 2].map((id) => ({ key: `${run}:${id}`, rowCount }) as QueryTab['results'][number]),
    messages,
    plans: []
  })

  it('stays the same as more rows and messages arrive, and is another for the next run', () => {
    gridViews.set('run1:1', view())
    gridViews.set('run2:1', view())
    const first = { severity: 'info', text: '1 row' } as const
    const early = tab('run1', [first])
    const later = tab('run1', [first, { severity: 'info', text: '2 rows' }], 2)
    const next = tab('run2', [{ severity: 'info', text: '1 row' }])
    for (const pane of ['results', 'messages'] as const) {
      expect(scrollOwner(early, pane)).toBeDefined()
      expect(scrollOwner(later, pane)).toBe(scrollOwner(early, pane))
      expect(scrollOwner(next, pane)).not.toBe(scrollOwner(early, pane))
    }
  })

  it('is nothing for a pane with nothing in it', () => {
    for (const pane of ['results', 'messages', 'plan'] as const) {
      expect(scrollOwner({ results: [], messages: [], plans: [] }, pane)).toBeUndefined()
    }
  })
})
