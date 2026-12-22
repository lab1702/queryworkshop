// The edges of boxes and buttons in both themes, from the stylesheet: each is to be seen, by WCAG 3:1, against what is around it and in it.
/// <reference path="../src/renderer/src/env.d.ts" />
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NoticeDetail } from '../src/renderer/src/components/NoticeDetail'
import { ShortcutsDialog } from '../src/renderer/src/components/ShortcutsDialog'
import { ValueViewer } from '../src/renderer/src/components/ValueViewer'
import { Toolbar } from '../src/renderer/src/toolbar'

const css = readFileSync(join(__dirname, '../src/renderer/src/styles.css'), 'utf8').replace(/\/\*[^]*?\*\//g, '')

/** A colour of the stylesheet by its name, as it is in one of the themes. */
function token(name: string, theme: 'light' | 'dark'): string {
  const pair = new RegExp(`--${name}: light-dark\\((#[0-9a-f]{6}), (#[0-9a-f]{6})\\)`).exec(css)
  if (!pair) throw new Error(`No pair of colours for --${name}`)
  return pair[theme === 'light' ? 1 : 2]
}

/** The name of the colour that the first rule for exactly `selector`, alone or in a list, has for its border. */
function edgeOf(selector: string): string {
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(',').some((each) => each.trim() === selector)) continue
    const name = /border(?:-color)?: (?:1px solid )?var\(--([\w-]+)\)/.exec(body)?.[1]
    if (name) return name
  }
  throw new Error(`No border for ${selector}`)
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5]
    .map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map((part) => (part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a: string, b: string): number => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (light + 0.05) / (dark + 0.05)
}

describe.each(['light', 'dark'] as const)('the edge in the %s theme', (theme) => {
  it.each([
    ['.database-box', 'surface', 'chrome'],
    ['.explorer-filter input', 'surface', 'surface'],
    ['.find-bar input', 'surface', 'chrome'],
    ['.doc-tab-rename', 'surface', 'tab-active'],
    ['.dialog-button', 'surface', 'surface'],
    ['.tool-button.is-on', 'selected', 'chrome'],
    ['.tool-button.is-on:hover:not(:disabled)', 'selected', 'chrome']
  ])('of %s is seen', (selector, inside, outside) => {
    const edge = token(edgeOf(selector), theme)
    expect(contrast(edge, token(inside, theme))).toBeGreaterThanOrEqual(3)
    expect(contrast(edge, token(outside, theme))).toBeGreaterThanOrEqual(3)
  })
})

describe('buttons', () => {
  beforeEach(() => void vi.stubGlobal('window', { queryWorkshop: { platform: 'win32' } }))
  afterEach(() => void vi.unstubAllGlobals())
  const nothing = (): void => undefined

  it('at the foot of every dialog have the one style', () => {
    const viewed = { column: { name: 'v', type: 'INTEGER', align: 'right' as const }, row: 0, value: 1 }
    const dialogs = [
      createElement(ValueViewer, { viewed, onClose: nothing }),
      createElement(ShortcutsDialog, { onClose: nothing }),
      createElement(NoticeDetail, { text: 'It failed.', at: { left: 0, bottom: 0 }, onClose: nothing })
    ]
    for (const dialog of dialogs) {
      const foot = renderToStaticMarkup(dialog).split('-foot">')[1]
      const buttons = foot.match(/<button[^>]*>/g) ?? []
      expect(buttons.length).toBeGreaterThan(0)
      for (const button of buttons) expect(button).toContain('class="dialog-button"')
    }
  })

  it('of the toolbar have an icon of their own, and a name that is there without their label', () => {
    vi.stubGlobal('matchMedia', undefined)
    const html = renderToStaticMarkup(
      createElement(Toolbar, {
        ref: null,
        database: { names: ['memory'], value: 'memory' },
        running: false,
        buttons: { run: true, cancel: false },
        actualPlan: false,
        onCommand: nothing,
        onDatabase: nothing
      })
    )
    const buttons = html.match(/<button.*?<\/button>/g) ?? []
    expect(buttons).toHaveLength(7)
    const icons = buttons.map((button) => /class="tool-glyph ([^"]*)" aria-hidden="true"/.exec(button)?.[1])
    expect(icons).not.toContain(undefined)
    expect(new Set(icons).size).toBe(buttons.length)
    const names = buttons.map((button) => /aria-label="([^"]*)"/.exec(button)?.[1] ?? /<span class="tool-label[^>]*>([^<]*)</.exec(button)?.[1])
    expect(names).toEqual(['New Query', 'Execute', 'Cancel Executing Query', 'Estimated Plan', 'Actual Plan', 'Format', 'Dark Mode'])
    for (const button of buttons) expect(button).toContain('title="')
  })
})
