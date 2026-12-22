// The query tabs, the splitters and the database box: what they tell a screen reader and do with keys.
/// <reference path="../src/renderer/src/env.d.ts" />
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Splitter, maxExplorerWidth, maxResultsHeight, splitterSize } from '../src/renderer/src/splitter'
import type { QueryTab } from '../src/renderer/src/state/model'
import { QueryTabs, queryTabKey, tabKeysDone } from '../src/renderer/src/tabStrip'
import { databaseChoices } from '../src/renderer/src/toolbar'
import type { TabActions } from '../src/renderer/src/tabMenu'
import { tagsWith } from './helpers/markup'

// The tabs look at the platform as they are drawn.
const onPlatform = (platform: string): void => void vi.stubGlobal('window', { queryWorkshop: { platform } })
beforeEach(() => onPlatform('win32'))
afterEach(() => void vi.unstubAllGlobals())

const nothing = (): void => undefined
const actions: TabActions = {
  save: nothing,
  rename: nothing,
  move: nothing,
  closeAll: nothing,
  copyPath: nothing,
  showInFolder: nothing,
  sqlOf: () => '',
  toEditor: nothing
}

const tabs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]

describe('the database box', () => {
  it('shows the catalog spelling of the database a query window is in, whatever its case', () => {
    // A box whose value matched none of its options would show the first of them instead.
    expect(databaseChoices(['memory', 'Sales'], 'sales')).toEqual({ names: ['memory', 'Sales'], value: 'Sales' })
    expect(databaseChoices(['memory', 'Sales'], 'Sales')).toEqual({ names: ['memory', 'Sales'], value: 'Sales' })
  })

  it('lists a database that is not attached first, as the query window spells it', () => {
    expect(databaseChoices(['memory'], 'gone')).toEqual({ names: ['gone', 'memory'], value: 'gone' })
    expect(databaseChoices([], 'memory')).toEqual({ names: ['memory'], value: 'memory' })
  })
})

describe('moving a splitter with the keyboard', () => {
  it('moves the one beside Object Explorer the way the arrow points, within the limits a drag has', () => {
    expect(splitterSize('vertical', 1, 'ArrowRight', 260, 120, 600)).toBe(270)
    expect(splitterSize('vertical', 1, 'ArrowLeft', 260, 120, 600)).toBe(250)
    expect(splitterSize('vertical', 1, 'ArrowLeft', 125, 120, 600)).toBe(120)
    expect(splitterSize('vertical', 1, 'ArrowRight', 595, 120, 600)).toBe(600)
    // Up and down are not its way.
    expect(splitterSize('vertical', 1, 'ArrowUp', 260, 120, 600)).toBeNull()
  })

  it('makes the results taller when the one above them moves up', () => {
    expect(splitterSize('horizontal', -1, 'ArrowUp', 300, 60, 500)).toBe(310)
    expect(splitterSize('horizontal', -1, 'ArrowDown', 300, 60, 500)).toBe(290)
    expect(splitterSize('horizontal', -1, 'ArrowDown', 65, 60, 500)).toBe(60)
    expect(splitterSize('horizontal', -1, 'ArrowLeft', 300, 60, 500)).toBeNull()
  })

  it('makes the pane as small as it can be with Home, and as large with End', () => {
    expect(splitterSize('vertical', 1, 'Home', 260, 120, 600)).toBe(120)
    expect(splitterSize('horizontal', -1, 'End', 300, 60, 500)).toBe(500)
    expect(splitterSize('horizontal', -1, 'Enter', 300, 60, 500)).toBeNull()
  })

  it('tells a screen reader its limits from the numbers it is given, without measuring the window', () => {
    // The page measures the window when it changes size, not each time it is drawn: the splitter
    // is given its largest size as a number, and a pane sized for a larger window shows as no
    // larger than that.
    const html = renderToStaticMarkup(
      createElement(Splitter, {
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
    expect(maxResultsHeight(800)).toBe(688)
    expect(maxResultsHeight(100)).toBe(60)
    // The document keeps 260 pixels, and the Object Explorer is never wider than 600.
    expect(maxExplorerWidth(700)).toBe(440)
    expect(maxExplorerWidth(1920)).toBe(600)
    expect(maxExplorerWidth(300)).toBe(120)
    // Where the stylesheet makes the query window wider for its font, Object Explorer gives way.
    expect(maxExplorerWidth(700, 296)).toBe(404)
    expect(maxExplorerWidth(700, 200)).toBe(440)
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
      createElement(QueryTabs, {
        tabs,
        activeId: 'b',
        panelId: 'editor-panel',
        tabIdOf: (id: string) => `query-tab-${id}`,
        onActivate: never,
        onClose: never,
        actions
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

describe('the keys in the query tab strip', () => {
  it('close the tab that has the keyboard, not the one that is showing', () => {
    // A right-click on the first tab puts the keyboard there while the third is showing.
    expect(queryTabKey(tabs, 'a', 'Delete', false)).toEqual({ close: 'a' })
    expect(queryTabKey(tabs, 'c', 'Delete', false)).toEqual({ close: 'c' })
  })

  it('go on from the tab that has the keyboard', () => {
    expect(queryTabKey(tabs, 'a', 'ArrowRight', false)).toEqual({ activate: 1 })
    expect(queryTabKey(tabs, 'a', 'ArrowLeft', false)).toEqual({ activate: 3 })
    expect(queryTabKey(tabs, 'b', 'Home', false)).toEqual({ activate: 0 })
    expect(queryTabKey(tabs, 'b', 'End', false)).toEqual({ activate: 3 })
    expect(queryTabKey(tabs, 'b', 'x', false)).toBeNull()
  })

  it('do nothing from a tab that is gone', () => {
    expect(queryTabKey(tabs, 'gone', 'Delete', false)).toBeNull()
    expect(queryTabKey(tabs, 'gone', 'ArrowRight', false)).toBeNull()
  })

  it('tell each tab apart, so the keys can find the one that has the keyboard', () => {
    onPlatform('win32')
    const html = renderToStaticMarkup(
      createElement(QueryTabs, {
        tabs: tabs.map((tab) => ({ id: tab.id, title: tab.id }) as QueryTab),
        activeId: 'c',
        panelId: 'panel',
        tabIdOf: (id: string) => `tab-${id}`,
        onActivate: () => undefined,
        onClose: () => undefined,
        actions
      })
    )
    const marked = (html.match(/<button[^>]*role="tab"[^>]*>/g) ?? []).map((tag) => /data-tab-id="(\w+)"/.exec(tag)?.[1])
    expect(marked).toEqual(['a', 'b', 'c', 'd'])
  })
})

describe('the delete key of a Mac on a query tab', () => {
  it('closes the tab, as Delete does, since that key sends Backspace', () => {
    expect(queryTabKey(tabs, 'b', 'Backspace', true)).toEqual({ close: 'b' })
    expect(queryTabKey(tabs, 'b', 'Delete', true)).toEqual({ close: 'b' })
  })

  it('does nothing elsewhere, where Backspace is not that key', () => {
    expect(queryTabKey(tabs, 'b', 'Backspace', false)).toBeNull()
  })

  it('is what a screen reader is told closes a tab on a Mac', () => {
    const shortcut = (platform: string): string | undefined => {
      onPlatform(platform)
      const html = renderToStaticMarkup(
        createElement(QueryTabs, {
          tabs: [{ id: 'a', title: 'a' } as QueryTab],
          activeId: 'a',
          panelId: 'panel',
          tabIdOf: (id: string) => `tab-${id}`,
          onActivate: () => undefined,
          onClose: () => undefined,
        actions
        })
      )
      return /aria-keyshortcuts="([^"]*)"/.exec(html)?.[1]
    }
    expect(shortcut('darwin')).toBe('Delete Backspace')
    expect(shortcut('win32')).toBe('Delete')
  })
})

describe('the keyboard after a tab is gone to or closed with the keys', () => {
  const tabs = [{ id: 'a' }, { id: 'b' }]

  it('goes back to the strip once the tab gone to is showing, which the editor would otherwise take it for', () => {
    expect(tabKeysDone({ activated: 'b' }, 'b', tabs)).toBe(true)
    expect(tabKeysDone({ activated: 'b' }, 'a', tabs)).toBe(false)
  })

  it('goes back to the strip once the tab closed is gone, and not while it is still there', () => {
    expect(tabKeysDone({ closed: 'c' }, 'a', tabs)).toBe(true)
    expect(tabKeysDone({ closed: 'b' }, 'a', tabs)).toBe(false)
  })

  it('stays where it is when nothing was done with the keys', () => {
    expect(tabKeysDone(null, 'a', tabs)).toBe(false)
  })
})
