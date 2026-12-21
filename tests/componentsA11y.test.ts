/** What the grid, Object Explorer and the results pane tell a screen reader and the keyboard. */
/// <reference path="../src/renderer/src/env.d.ts" />
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { CatalogDatabase, CellValue, ColumnInfo } from '../src/shared/protocol'
import { Grid, keyedColumnWidth } from '../src/renderer/src/components/Grid'
import { ObjectExplorer, createTabStop, treeTarget } from '../src/renderer/src/components/ObjectExplorer'
import type { DatabaseActions } from '../src/renderer/src/components/ObjectExplorer'
import { PlanView, planTarget } from '../src/renderer/src/components/PlanView'
import { ResultsPane, tabTarget } from '../src/renderer/src/components/ResultsPane'
import { layoutPlan } from '../src/shared/plans'
import type { PlanNode } from '../src/shared/protocol'
import { gridViews } from '../src/renderer/src/state'
import type { GridSelection, QueryTab } from '../src/renderer/src/state'

const never = (): void => {
  throw new Error('not expected')
}

/** The opening tags in `html` that carry `text`, an attribute or a class name. */
const tagsWith = (html: string, text: string): string[] => (html.match(/<[a-z][^>]*>/g) ?? []).filter((tag) => tag.includes(text))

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

describe('the tabs of the results pane', () => {
  it('go round with the arrow keys, and to the ends with Home and End', () => {
    expect(tabTarget(3, 0, 'ArrowRight')).toBe(1)
    expect(tabTarget(3, 2, 'ArrowRight')).toBe(0)
    expect(tabTarget(3, 0, 'ArrowLeft')).toBe(2)
    expect(tabTarget(2, 1, 'ArrowLeft')).toBe(0)
    expect(tabTarget(3, 1, 'Home')).toBe(0)
    expect(tabTarget(3, 1, 'End')).toBe(2)
    expect(tabTarget(3, 1, 'Enter')).toBe(-1)
    expect(tabTarget(3, 1, 'ArrowDown')).toBe(-1)
  })

  const tab = (pane: QueryTab['pane']): QueryTab => ({
    id: 't1',
    title: 'SQLQuery1.sql',
    file: null,
    dirty: false,
    database: 'memory',
    runId: null,
    status: 'idle',
    results: [],
    exporting: null,
    transaction: false,
    planOnly: false,
    plans: [],
    messages: [{ severity: 'error', text: 'Catalog Error: no_such_table' }],
    startedAt: null,
    elapsedMs: null,
    pane
  })
  const render = (pane: QueryTab['pane']): string =>
    renderToStaticMarkup(createElement(ResultsPane, { tab: tab(pane), onPane: never, onSave: never }))

  it('stop Tab at the one that is showing, which names its panel', () => {
    const html = render('messages')
    const tabs = tagsWith(html, 'role="tab"')
    expect(tabs).toHaveLength(2)
    expect(tabs[0]).toContain('aria-selected="false"')
    expect(tabs[0]).toContain('tabindex="-1"')
    expect(tabs[0]).not.toContain('aria-controls')
    expect(tabs[1]).toContain('aria-selected="true"')
    expect(tabs[1]).toContain('tabindex="0"')
    const [panel] = tagsWith(html, 'role="tabpanel"')
    expect(tabs[1]).toContain(`aria-controls="${/ id="([^"]+)"/.exec(panel)?.[1]}"`)
    expect(panel).toContain(`aria-labelledby="${/ id="([^"]+)"/.exec(tabs[1])?.[1]}"`)
  })

  it('put the messages in the Tab order, so the keyboard can scroll them', () => {
    const [panel] = tagsWith(render('messages'), 'role="tabpanel"')
    expect(panel).toContain('messages-body')
    expect(panel).toContain('data-testid="messages"')
    expect(panel).toContain('tabindex="0"')
  })

  it('make the results the panel too, without a Tab stop of its own', () => {
    // A tab left on the plan that has no plans shows its results.
    for (const pane of ['results', 'plan'] as const) {
      const [panel] = tagsWith(render(pane), 'role="tabpanel"')
      expect(panel).toContain('results-body')
      expect(panel).not.toContain('tabindex')
    }
  })
})

describe('the colours of the style sheet', () => {
  const css = readFileSync(new URL('../src/renderer/src/styles.css', import.meta.url), 'utf8')
  /** Each colour is a pair, light and dark, that light-dark() picks from by the theme. */
  type Theme = 'light' | 'dark'
  const THEMES: Theme[] = ['light', 'dark']
  let theme: Theme = 'light'
  const colour = (name: string): string => {
    const pair = new RegExp(`--${name}: light-dark\\((#[0-9a-f]{6}), (#[0-9a-f]{6})\\);`).exec(css)!
    return pair[theme === 'light' ? 1 : 2]
  }
  /** Runs `check` once in each theme. */
  const inBothThemes = (check: () => void): void => {
    for (const each of THEMES) {
      theme = each
      check()
    }
    theme = 'light'
  }
  /** The colour a rule gives its text, as the name of the variable. */
  const textOf = (selector: string): string | undefined => {
    const at = css.indexOf(`${selector} {`)
    return at < 0 ? undefined : /[^-]color: var\(--([a-z-]+)\);/.exec(css.slice(at, css.indexOf('}', at)))?.[1]
  }
  const luminance = (hex: string): number => {
    const [r, g, b] = [1, 3, 5]
      .map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
      .map((part) => (part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  /** The WCAG contrast ratio of two colours; small text needs 4.5. */
  const contrast = (text: string, background: string): number => {
    const [dark, light] = [luminance(colour(text)), luminance(colour(background))].sort((a, b) => a - b)
    return (light + 0.05) / (dark + 0.05)
  }

  it('works the ratio out as WCAG does', () => {
    expect(contrast('text-dim', 'selected')).toBeCloseTo(3.82, 2)
    expect(contrast('text-dim', 'surface')).toBeCloseTo(5.04, 2)
  })

  it('keeps NULL readable in a selected cell, with the keyboard in the grid or not', () => {
    const text = textOf('.grid-cell.is-null.is-selected')!
    inBothThemes(() => {
      expect(contrast(text, 'selected'), theme).toBeGreaterThanOrEqual(4.5)
      expect(contrast(text, 'selected-dim'), theme).toBeGreaterThanOrEqual(4.5)
      // Not selected, it is dim on its own background, which is enough.
      expect(contrast(textOf('.grid-cell.is-null')!, 'null-bg'), theme).toBeGreaterThanOrEqual(4.5)
    })
  })

  it('keeps the number of a selected row readable', () => {
    // One rule colours both, and is found by the last of its selectors.
    expect(css).toMatch(/\.grid-rownum\.is-selected,\r?\n\.grid-cell\.is-null\.is-selected \{/)
    inBothThemes(() => {
      expect(contrast(textOf('.grid-cell.is-null.is-selected')!, 'selected-dim'), theme).toBeGreaterThanOrEqual(4.5)
    })
  })

  it('keeps the close button of a tab readable on every colour a tab takes', () => {
    const text = textOf('.doc-tab-close')!
    inBothThemes(() => {
      for (const background of ['chrome-dark', 'hover', 'tab-active']) {
        expect(contrast(text, background), `${theme} ${background}`).toBeGreaterThanOrEqual(4.5)
      }
    })
  })

  it('keeps text readable on every background, in the dark theme as in the light', () => {
    inBothThemes(() => {
      const backgrounds = ['surface', 'chrome', 'chrome-dark', 'grid-header', 'hover', 'selected', 'selected-dim']
      for (const background of [...backgrounds, 'tab-active', 'status', 'status-running', 'status-error', 'null-bg']) {
        expect(contrast('text', background), `${theme} text on ${background}`).toBeGreaterThanOrEqual(4.5)
      }
      // Dim text, links, errors and text in a value tree are on the plain backgrounds only.
      for (const text of ['text-dim', 'accent', 'error', 'value-string']) {
        for (const background of ['surface', 'grid-header']) {
          expect(contrast(text, background), `${theme} ${text} on ${background}`).toBeGreaterThanOrEqual(4.5)
        }
      }
    })
  })

  it('has a dark colour for every colour, and no colour of its own outside them but the tree icons', () => {
    const root = css.slice(css.indexOf(':root {'), css.indexOf('\n}', css.indexOf(':root {')))
    const tokens = root.split('\n').filter((line) => /^\s+--[a-z-]+: /.test(line))
    expect(tokens.length).toBeGreaterThan(20)
    for (const line of tokens) expect(line).toMatch(/: light-dark\(/)
    expect(root).toMatch(/color-scheme: light;[\s\S]*@media \(prefers-color-scheme: dark\) \{\s*color-scheme: dark;/)
    const rest = css.slice(css.indexOf('\n}', css.indexOf(':root {')))
    const literals = rest.match(/#[0-9a-f]{3,8}\b|rgba?\(/gi) ?? []
    // The icons of Object Explorer: mid-tone fills that read on either background. Both kinds of macro share one.
    expect(literals).toHaveLength(7)
  })

  it('frames a grid that the keyboard is in', () => {
    expect(css).toMatch(/\.result-slot:has\(> \.grid:focus-visible\)::after \{[^}]*border: 2px solid var\(--accent\);/)
  })

  it('marks what is selected, chosen or showing in a contrast theme too, which takes their colours away', () => {
    const at = css.indexOf('@media (forced-colors: active) {')
    expect(at).toBeGreaterThan(-1)
    const block = css.slice(at)
    for (const selector of [
      '.context-menu-item:focus-visible',
      '.grid .grid-cell.is-selected',
      '.grid:focus .grid-cell.is-selected.is-selected',
      '.grid-cell.is-focus',
      '.grid-hcell.is-selected',
      '.grid-rownum.is-selected',
      '.doc-tab.is-active',
      '.pane-tab.is-active',
      '.plan-node.is-selected',
      '.tool-button.is-on',
      '.splitter:focus-visible'
    ]) {
      expect(block, selector).toContain(selector)
    }
    expect(block).toContain('Highlight')
  })

  it('keeps the focus ring on the pressed Actual Plan button in a contrast theme', () => {
    // The pressed button's own outline is only for while the keyboard is elsewhere: were it not,
    // it would take the place of the focus ring, which is as specific and comes earlier.
    const block = css.slice(css.indexOf('@media (forced-colors: active) {'))
    expect(block).toContain('.tool-button.is-on:not(:focus-visible) {')
    const pressed = block.slice(block.indexOf('.tool-button.is-on {'))
    expect(pressed.slice(0, pressed.indexOf('}'))).not.toContain('outline')
  })
})

describe('moving through a plan with the keyboard', () => {
  const operator = (name: string, ...children: PlanNode[]): PlanNode => ({
    name,
    details: [],
    estimatedRows: null,
    rows: null,
    seconds: null,
    children
  })
  // 0 PROJECTION, 1 HASH_JOIN, 2 FILTER, 3 SCAN a, 4 SCAN b: the join's inputs one above the other.
  const root = operator('PROJECTION', operator('HASH_JOIN', operator('FILTER', operator('SEQ_SCAN')), operator('SEQ_SCAN')))
  const { nodes } = layoutPlan(root)

  it('goes right to the first input and left to what an operator feeds, as the lines run', () => {
    expect(planTarget(nodes, 0, 'ArrowRight')).toBe(1)
    expect(planTarget(nodes, 1, 'ArrowRight')).toBe(2)
    expect(planTarget(nodes, 3, 'ArrowRight')).toBe(-1)
    expect(planTarget(nodes, 4, 'ArrowLeft')).toBe(1)
    expect(planTarget(nodes, 0, 'ArrowLeft')).toBe(-1)
  })

  it('goes up and down in a column, to the nearest operator there', () => {
    expect(planTarget(nodes, 2, 'ArrowDown')).toBe(4)
    expect(planTarget(nodes, 4, 'ArrowUp')).toBe(2)
    expect(planTarget(nodes, 4, 'ArrowDown')).toBe(-1)
    expect(planTarget(nodes, 0, 'ArrowUp')).toBe(-1)
  })

  it('goes to the first and the last operator, and leaves the other keys alone', () => {
    expect(planTarget(nodes, 3, 'Home')).toBe(0)
    expect(planTarget(nodes, 0, 'End')).toBe(4)
    expect(planTarget(nodes, 0, 'Home')).toBe(-1)
    expect(planTarget(nodes, 0, 'Enter')).toBe(-1)
  })

  it('stops Tab once in a plan, at the chosen operator', () => {
    const html = renderToStaticMarkup(
      createElement(PlanView, { plans: [{ id: 1, actual: false, sql: 'select 1', seconds: null, root }] })
    )
    const operators = tagsWith(html, 'plan-node').filter((tag) => tag.startsWith('<button'))
    expect(operators).toHaveLength(5)
    expect(operators.filter((tag) => tag.includes('tabindex="0"'))).toHaveLength(1)
    expect(operators[0]).toContain('tabindex="0"')
  })
})
