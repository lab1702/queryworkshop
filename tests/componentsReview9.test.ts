// Which query tab the keys in the tab strip act on, the delete key of a Mac there, the line
// separators the editor keeps, and JSON inside a list or struct in the value viewer.
/// <reference path="../src/renderer/src/env.d.ts" />
// The page module brings in the editor, which loads its worker as Vite does.
/// <reference types="vite/client" />
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CellValue, ColumnInfo, NumberShape } from '../src/shared/protocol'
import type { QueryTab } from '../src/renderer/src/state'
import { ValueViewer, readJsonMember } from '../src/renderer/src/components/ValueViewer'

// The editor needs Monaco, which needs a real page; what is tried here needs no editor.
vi.mock('../src/renderer/src/components/Editor', () => ({ Editor: () => null }))

type App = typeof import('../src/renderer/src/App')
/** The page module as it loads on `platform`, which it looks at as it loads. */
const loadApp = async (platform: string): Promise<App> => {
  vi.resetModules()
  vi.stubGlobal('window', {
    queryWorkshop: { platform, onEngineExited: () => undefined },
    addEventListener: () => undefined
  })
  return import('../src/renderer/src/App')
}
afterEach(() => void vi.unstubAllGlobals())

const tabs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]

describe('the keys in the query tab strip', () => {
  it('close the tab that has the keyboard, not the one that is showing', async () => {
    const app = await loadApp('win32')
    // A right-click on the first tab puts the keyboard there while the third is showing.
    expect(app.queryTabKey(tabs, 'a', 'Delete', false)).toEqual({ close: 'a' })
    expect(app.queryTabKey(tabs, 'c', 'Delete', false)).toEqual({ close: 'c' })
  })

  it('go on from the tab that has the keyboard', async () => {
    const app = await loadApp('win32')
    expect(app.queryTabKey(tabs, 'a', 'ArrowRight', false)).toEqual({ activate: 1 })
    expect(app.queryTabKey(tabs, 'a', 'ArrowLeft', false)).toEqual({ activate: 3 })
    expect(app.queryTabKey(tabs, 'b', 'Home', false)).toEqual({ activate: 0 })
    expect(app.queryTabKey(tabs, 'b', 'End', false)).toEqual({ activate: 3 })
    expect(app.queryTabKey(tabs, 'b', 'x', false)).toBeNull()
  })

  it('do nothing from a tab that is gone', async () => {
    const app = await loadApp('win32')
    expect(app.queryTabKey(tabs, 'gone', 'Delete', false)).toBeNull()
    expect(app.queryTabKey(tabs, 'gone', 'ArrowRight', false)).toBeNull()
  })

  it('tell each tab apart, so the keys can find the one that has the keyboard', async () => {
    const app = await loadApp('win32')
    const html = renderToStaticMarkup(
      createElement(app.QueryTabs, {
        tabs: tabs.map((tab) => ({ id: tab.id, title: tab.id }) as QueryTab),
        activeId: 'c',
        panelId: 'panel',
        tabIdOf: (id: string) => `tab-${id}`,
        onActivate: () => undefined,
        onClose: () => undefined
      })
    )
    const marked = (html.match(/<button[^>]*role="tab"[^>]*>/g) ?? []).map((tag) => /data-tab-id="(\w+)"/.exec(tag)?.[1])
    expect(marked).toEqual(['a', 'b', 'c', 'd'])
  })
})

describe('the delete key of a Mac on a query tab', () => {
  it('closes the tab, as Delete does, since that key sends Backspace', async () => {
    const app = await loadApp('darwin')
    expect(app.queryTabKey(tabs, 'b', 'Backspace', true)).toEqual({ close: 'b' })
    expect(app.queryTabKey(tabs, 'b', 'Delete', true)).toEqual({ close: 'b' })
  })

  it('does nothing elsewhere, where Backspace is not that key', async () => {
    const app = await loadApp('win32')
    expect(app.queryTabKey(tabs, 'b', 'Backspace', false)).toBeNull()
  })

  it('is what a screen reader is told closes a tab on a Mac', async () => {
    const shortcut = async (platform: string): Promise<string | undefined> => {
      const app = await loadApp(platform)
      const html = renderToStaticMarkup(
        createElement(app.QueryTabs, {
          tabs: [{ id: 'a', title: 'a' } as QueryTab],
          activeId: 'a',
          panelId: 'panel',
          tabIdOf: (id: string) => `tab-${id}`,
          onActivate: () => undefined,
          onClose: () => undefined
        })
      )
      return /aria-keyshortcuts="([^"]*)"/.exec(html)?.[1]
    }
    expect(await shortcut('darwin')).toBe('Delete Backspace')
    expect(await shortcut('win32')).toBe('Delete')
  })
})

describe('the line and paragraph separators in a script', () => {
  it('are kept as characters: Monaco is not to offer to remove them', () => {
    // Monaco needs a real page, so the options the editor is made with are read from its source.
    const source = readFileSync(new URL('../src/renderer/src/components/Editor.tsx', import.meta.url), 'utf8')
    const options = source.slice(source.indexOf('monaco.editor.create('), source.indexOf('editorRef.current = editor'))
    expect(options).toMatch(/\bunusualLineTerminators: 'off'/)
  })
})

describe('JSON inside a list, struct or map in the value viewer', () => {
  const view = (value: CellValue, type: string, numbers: NumberShape | undefined): string => {
    const column: ColumnInfo = { name: 's', type, align: 'left', numbers }
    return renderToStaticMarkup(createElement(ValueViewer, { viewed: { column, row: 0, value }, onClose: () => {} }))
  }

  it('is a tree that opens and closes, as a JSON column is', () => {
    const html = view({ payload: '{"items":[1,2,3],"meta":{"k":"v"}}' }, 'STRUCT(payload JSON)', { struct: { payload: 'json' } })
    expect(html).toContain('aria-label="Collapse payload"')
    expect(html).toContain('aria-label="Expand items"')
    expect(html).toContain('aria-label="Expand meta"')
  })

  it('is a tree in a list too', () => {
    const html = view(['{"a":{"b":1}}'], 'JSON[]', { list: 'json' })
    expect(html).toContain('aria-label="Collapse 0"')
    expect(html).toContain('aria-label="Expand a"')
  })

  it('keeps a number too large for JavaScript as it was written', () => {
    const read = readJsonMember('{"n":12345678901234567890}', 'json')
    expect(read.value).toEqual({ n: '12345678901234567890' })
    expect(read.shape).toEqual({ struct: { n: 'number' } })
  })

  it('is a tree also when DuckDB wrote NaN or Infinity in it, or ended a list with a comma', () => {
    // JavaScript's own parser refuses both; DuckDB's to_json writes the one and its JSON type takes the other.
    expect(readJsonMember('{"k":NaN,"l":[1.5,-Infinity,]}', 'json').value).toEqual({ k: 'NaN', l: [1.5, '-Infinity'] })
    const html = view('[1,2,]', 'JSON', undefined)
    expect(html).toContain('aria-label="Collapse')
  })

  it('is shown as it is when it holds no object or array, or is not JSON', () => {
    expect(readJsonMember('42', 'json')).toEqual({ value: '42', shape: 'json' })
    expect(readJsonMember('{not json', 'json')).toEqual({ value: '{not json', shape: 'json' })
    // Text that is not JSON is never read as JSON, whatever it holds.
    expect(readJsonMember('{"a":1}', undefined)).toEqual({ value: '{"a":1}', shape: undefined })
    const html = view({ payload: '42' }, 'STRUCT(payload JSON)', { struct: { payload: 'json' } })
    expect(html).not.toContain('Collapse payload')
    expect(html).toContain('<span class="value-scalar">42</span>')
  })
})
