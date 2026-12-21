// The query tabs, the splitters and the database box: what they tell a screen reader and do with keys.
/// <reference path="../src/renderer/src/env.d.ts" />
// The page module brings in the editor, which loads its worker as Vite does.
/// <reference types="vite/client" />
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { QueryTab } from '../src/renderer/src/state'

// The editor needs Monaco, which needs a real page; what is tried here needs no editor.
vi.mock('../src/renderer/src/components/Editor', () => ({ Editor: () => null }))

type App = typeof import('../src/renderer/src/App')
let app: App
beforeAll(async () => {
  // The page module looks at the platform, and the engine client listens for its port, as they load.
  vi.stubGlobal('window', {
    queryWorkshop: { platform: 'win32', onEngineExited: () => undefined },
    addEventListener: () => undefined
  })
  app = await import('../src/renderer/src/App')
})

/** The opening tags in `html` that carry `text`, an attribute or a class name. */
const tagsWith = (html: string, text: string): string[] => (html.match(/<[a-z][^>]*>/g) ?? []).filter((tag) => tag.includes(text))

describe('the database box', () => {
  it('shows the catalog spelling of the database a query window is in, whatever its case', () => {
    // A box whose value matched none of its options would show the first of them instead.
    expect(app.databaseChoices(['memory', 'Sales'], 'sales')).toEqual({ names: ['memory', 'Sales'], value: 'Sales' })
    expect(app.databaseChoices(['memory', 'Sales'], 'Sales')).toEqual({ names: ['memory', 'Sales'], value: 'Sales' })
  })

  it('lists a database that is not attached first, as the query window spells it', () => {
    expect(app.databaseChoices(['memory'], 'gone')).toEqual({ names: ['gone', 'memory'], value: 'gone' })
    expect(app.databaseChoices([], 'memory')).toEqual({ names: ['memory'], value: 'memory' })
  })
})

describe('moving a splitter with the keyboard', () => {
  it('moves the one beside Object Explorer the way the arrow points, within the limits a drag has', () => {
    expect(app.splitterSize('vertical', 1, 'ArrowRight', 260, 120, 600)).toBe(270)
    expect(app.splitterSize('vertical', 1, 'ArrowLeft', 260, 120, 600)).toBe(250)
    expect(app.splitterSize('vertical', 1, 'ArrowLeft', 125, 120, 600)).toBe(120)
    expect(app.splitterSize('vertical', 1, 'ArrowRight', 595, 120, 600)).toBe(600)
    // Up and down are not its way.
    expect(app.splitterSize('vertical', 1, 'ArrowUp', 260, 120, 600)).toBeNull()
  })

  it('makes the results taller when the one above them moves up', () => {
    expect(app.splitterSize('horizontal', -1, 'ArrowUp', 300, 60, 500)).toBe(310)
    expect(app.splitterSize('horizontal', -1, 'ArrowDown', 300, 60, 500)).toBe(290)
    expect(app.splitterSize('horizontal', -1, 'ArrowDown', 65, 60, 500)).toBe(60)
    expect(app.splitterSize('horizontal', -1, 'ArrowLeft', 300, 60, 500)).toBeNull()
  })

  it('makes the pane as small as it can be with Home, and as large with End', () => {
    expect(app.splitterSize('vertical', 1, 'Home', 260, 120, 600)).toBe(120)
    expect(app.splitterSize('horizontal', -1, 'End', 300, 60, 500)).toBe(500)
    expect(app.splitterSize('horizontal', -1, 'Enter', 300, 60, 500)).toBeNull()
  })

  it('tells a screen reader its limits from the numbers it is given, without measuring the window', () => {
    // The page measures the window when it changes size, not each time it is drawn: the splitter
    // is given its largest size as a number, and a pane sized for a larger window shows as no
    // larger than that.
    const html = renderToStaticMarkup(
      createElement(app.Splitter, {
        direction: 'horizontal',
        label: 'Results height',
        grows: -1,
        size: 700,
        min: 60,
        max: 412.4,
        onResize: () => undefined
      })
    )
    expect(html).toContain('role="separator"')
    expect(html).toContain('aria-valuenow="412"')
    expect(html).toContain('aria-valuemin="60"')
    expect(html).toContain('aria-valuemax="412"')
  })

  it('works out the largest each pane can be from the size of the window and the document column', () => {
    // Tabs, the least of the editor, the splitter and the status bar take 112 pixels.
    expect(app.maxResultsHeight(800)).toBe(688)
    expect(app.maxResultsHeight(100)).toBe(60)
    // The document keeps 260 pixels, and the Object Explorer is never wider than 600.
    expect(app.maxExplorerWidth(700)).toBe(440)
    expect(app.maxExplorerWidth(1920)).toBe(600)
    expect(app.maxExplorerWidth(300)).toBe(120)
  })
})

describe('the query tabs', () => {
  const tab = (id: string, title: string): QueryTab => ({
    id,
    title,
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
    messages: [],
    startedAt: null,
    elapsedMs: null,
    pane: 'results'
  })
  const never = (): void => {
    throw new Error('not expected')
  }
  const three = [tab('a', 'SQLQuery1.sql'), tab('b', 'SQLQuery2.sql'), tab('c', 'SQLQuery3.sql')]
  const html = (tabs: QueryTab[] = three): string =>
    renderToStaticMarkup(
      createElement(app.QueryTabs, {
        tabs,
        activeId: 'b',
        panelId: 'editor-panel',
        tabIdOf: (id: string) => `query-tab-${id}`,
        onActivate: never,
        onClose: never
      })
    )

  it('stop Tab at the one that is showing, which names the editor as its panel', () => {
    const tabs = tagsWith(html(), 'role="tab"')
    expect(tabs).toHaveLength(3)
    expect(tabs.map((each) => /tabindex="(-?\d)"/.exec(each)?.[1])).toEqual(['-1', '0', '-1'])
    expect(tabs.map((each) => /aria-selected="(\w+)"/.exec(each)?.[1])).toEqual(['false', 'true', 'false'])
    expect(tabs[1]).toContain('id="query-tab-b"')
    expect(tabs[1]).toContain('aria-controls="editor-panel"')
    expect(tabs[0]).not.toContain('aria-controls')
    // Delete closes the tab the keyboard is on.
    expect(tabs[1]).toContain('aria-keyshortcuts="Delete"')
  })

  it('hold nothing but tabs, as a screen reader is told of them', () => {
    const markup = html()
    // What holds each tab and its close button is no more than layout.
    const holders = tagsWith(markup, '<div').filter((each) => /class="doc-tab( is-active)?"/.test(each))
    expect(holders).toHaveLength(3)
    for (const holder of holders) expect(holder).toContain('role="presentation"')
    // The strip holds those and nothing else. The button that lists the queries is beside it.
    const strip = markup.slice(markup.indexOf('role="tablist"'), markup.indexOf('doc-tab-list'))
    expect(tagsWith(strip, '<div')).toHaveLength(3)
    expect(tagsWith(markup, 'doc-tab-list')[0]).toContain('aria-haspopup="menu"')
    // The close buttons are for the mouse: out of the Tab order and out of the list.
    const closers = tagsWith(markup, 'doc-tab-close')
    expect(closers).toHaveLength(3)
    for (const closer of closers) {
      expect(closer).toContain('aria-hidden="true"')
      expect(closer).toContain('tabindex="-1"')
    }
  })

  it('say a whole name that is cut short', () => {
    expect(tagsWith(html(), 'role="tab"')[0]).toContain('title="SQLQuery1.sql"')
  })

  it('mark what is running and what is not saved outside the name, which alone is cut short', () => {
    const on = { path: 'C:\\work\\report.sql', encoding: 'utf8' as const }
    const busy = { ...tab('a', 'report.sql'), file: on, dirty: true, status: 'running' as const }
    const markup = html([busy, { ...tab('b', 'SQLQuery2.sql'), dirty: true }])
    expect(markup).toMatch(/aria-label="Executing"[^>]*><\/span><span class="doc-tab-name">report\.sql<\/span><span class="doc-tab-changed">\*<\/span><\/button>/)
    expect(tagsWith(markup, 'role="tab"')[0]).toContain('report.sql\nUnsaved changes\nExecuting"')
    // A query without a file has nothing to differ from.
    expect(markup).toContain('<span class="doc-tab-name">SQLQuery2.sql</span></button>')
  })
})

describe('the keyboard after a tab is gone to or closed with the keys', () => {
  const tabs = [{ id: 'a' }, { id: 'b' }]

  it('goes back to the strip once the tab gone to is showing, which the editor would otherwise take it for', () => {
    expect(app.tabKeysDone({ activated: 'b' }, 'b', tabs)).toBe(true)
    expect(app.tabKeysDone({ activated: 'b' }, 'a', tabs)).toBe(false)
  })

  it('goes back to the strip once the tab closed is gone, and not while it is still there', () => {
    expect(app.tabKeysDone({ closed: 'c' }, 'a', tabs)).toBe(true)
    expect(app.tabKeysDone({ closed: 'b' }, 'a', tabs)).toBe(false)
  })

  it('stays where it is when nothing was done with the keys', () => {
    expect(app.tabKeysDone(null, 'a', tabs)).toBe(false)
  })
})
