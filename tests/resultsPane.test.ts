// The results pane: its tabs for the keyboard and a screen reader, where focus goes when a run takes away the grid
// that had it, and how long the pane keeps how far it was scrolled.
/// <reference path="../src/renderer/src/env.d.ts" />
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ResultsPane, regainedFocus, scrollOwner, stackedHeights, tabTarget } from '../src/renderer/src/components/ResultsPane'
import { gridViews } from '../src/renderer/src/state/rows'
import { initialState } from '../src/renderer/src/state/storage'
import type { QueryTab } from '../src/renderer/src/state/model'
import type { GridView } from '../src/renderer/src/state/rows'
import { tagsWith } from './helpers/markup'

const never = (): void => {
  throw new Error('not expected')
}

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

  it('have a plan in lines that are not broken, and a hint that is no count with its line for a link', () => {
    const place = { line: 2, column: 1 } as never
    const text = 'Hint: @id is no variable.\n\nLINE 2: where id = @id\n                   ^^^'
    const messages = [{ severity: 'info' as const, text: '| plan |', drawn: true as const }, { severity: 'info' as const, text, place }]
    const html = renderToStaticMarkup(createElement(ResultsPane, { tab: { ...tab('messages'), messages }, onPane: never, onSave: never, onPlace: never }))
    expect(html).toContain('<pre class="message is-drawn">| plan |</pre>')
    expect(html).not.toContain('is-count')
    expect(html).toMatch(/>LINE 2<\//)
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

describe('the heights of several grids', () => {
  const of = (...rowCounts: number[]) => rowCounts.map((rowCount) => ({ rowCount, truncated: false }))
  const sum = (heights: number[]): number => heights.reduce((all, height) => all + height, 0)

  it('give a small result all it needs and the large one the rest, whichever comes first', () => {
    const [large, small] = stackedHeights(of(1000, 1), 276)
    expect(small).toBe(64)
    expect(large).toBe(276 - 64)
    expect(stackedHeights(of(1, 1000), 276)).toEqual([small, large])
  })

  it('share the room among large ones, and leave some over when none needs it', () => {
    expect(stackedHeights(of(1000, 1000), 276)).toEqual([138, 138])
    expect(stackedHeights(of(1, 2), 1000)).toEqual([64, 86])
    // One in between has all it needs only when that is no more than its share.
    expect(stackedHeights(of(1000, 8, 1), 400)).toEqual([168, 168, 64])
  })

  it('show the header and some rows of each of three, and scroll where there is no room for that', () => {
    for (const height of stackedHeights(of(1000, 1000, 1000), 276)) expect(height).toBeGreaterThanOrEqual(90)
    expect(sum(stackedHeights(of(1000, 1000, 1000), 276))).toBeLessThanOrEqual(276)
    expect(stackedHeights(of(1000, 1000, 1), 36)).toEqual([90, 90, 64])
    // The line that says a result was cut off is in its slot too.
    expect(stackedHeights([{ rowCount: 1000, truncated: true }, ...of(1000)], 0)).toEqual([115, 90])
  })

  it('keep more for each of many, where the pane scrolls anyway', () => {
    expect(stackedHeights(of(1000, 1000, 1000, 1), 276)).toEqual([260, 260, 260, 64])
  })
})

describe('focus when a run takes the grid away', () => {
  it('puts focus back on the tab that is showing when the grid that had it went and none has come yet', () => {
    expect(regainedFocus(true, false, 'none', false)).toBe('tab')
  })

  it('puts it in the first grid once one is there', () => {
    // Straight away, when the new results are there by the time the pane is drawn again.
    expect(regainedFocus(true, false, 'none', true)).toBe('grid')
    // Or from the tab it was held on meanwhile.
    expect(regainedFocus(false, true, 'pane', true)).toBe('grid')
  })

  it('keeps holding focus on the tab while the run has brought no grid', () => {
    expect(regainedFocus(false, true, 'pane', false)).toBe(null)
  })

  it('never takes focus that is somewhere else, as in the editor', () => {
    expect(regainedFocus(false, false, 'elsewhere', true)).toBe(null)
    expect(regainedFocus(true, true, 'elsewhere', true)).toBe(null)
    // Nor focus the user has moved within the pane.
    expect(regainedFocus(false, false, 'pane', true)).toBe(null)
  })

  it('does not pull focus into the pane when it was not there to begin with', () => {
    expect(regainedFocus(false, false, 'none', true)).toBe(null)
  })

  it('still draws the pane where there is no page to ask about focus', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
    vi.stubGlobal('crypto', { randomUUID: () => 'first' })
    const tab = initialState().tabs[0]
    const markup = renderToStaticMarkup(
      createElement(ResultsPane, { tab, onPane: () => undefined, onSave: () => undefined })
    )
    expect(markup).toContain('Press F5 to execute the query.')
    vi.unstubAllGlobals()
  })
})

describe('a results pane without a result', () => {
  const said = (changes: Partial<QueryTab>): string => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
    vi.stubGlobal('crypto', { randomUUID: () => 'first' })
    const tab = { ...initialState().tabs[0], ...changes }
    const markup = renderToStaticMarkup(createElement(ResultsPane, { tab, onPane: () => undefined, onSave: () => undefined }))
    vi.unstubAllGlobals()
    return /<div class="results-empty">([^<]*)</.exec(markup)![1]
  }

  it('says that the query was executed, and how it ended, once it was', () => {
    expect(said({ status: 'running' })).toBe('Executing query…')
    expect(said({ status: 'ok' })).toBe('The query was executed and gave no result to show. See Messages.')
    expect(said({ status: 'error' })).toBe('The query completed with errors. See Messages.')
    expect(said({ status: 'cancelled' })).toBe('The query was cancelled. See Messages.')
  })

  it('does not say so of a query that only had its plan estimated', () => {
    expect(said({ status: 'running', planOnly: true })).toBe('Estimating plan…')
    for (const status of ['ok', 'error', 'cancelled'] as const) {
      expect(said({ status, planOnly: true })).toBe('Press F5 to execute the query.')
    }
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
