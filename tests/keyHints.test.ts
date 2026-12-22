/** The keys shown beside the items of a menu, and as a screen reader is told of them. */
/// <reference path="../src/renderer/src/env.d.ts" />
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ariaKeys, keyHint } from '../src/renderer/src/keys'
import { Toolbar } from '../src/renderer/src/toolbar'

afterEach(() => void vi.unstubAllGlobals())

describe('the keys of a menu item', () => {
  it.each([
    ['Mod+C', 'Ctrl+C', 'Control+C', '⌘C', 'Meta+C'],
    ['Mod+Shift+C', 'Ctrl+Shift+C', 'Control+Shift+C', '⇧⌘C', 'Shift+Meta+C'],
    ['Shift+Alt+F', 'Shift+Alt+F', 'Shift+Alt+F', '⌥⇧F', 'Alt+Shift+F'],
    ['Ctrl+Shift+M', 'Ctrl+Shift+M', 'Control+Shift+M', '⌃⇧M', 'Control+Shift+M'],
    ['F2', 'F2', 'F2', 'F2', 'F2'],
    ['Enter', 'Enter', 'Enter', 'Enter', 'Enter']
  ])('%s', (keys, shown, spoken, shownOnMac, spokenOnMac) => {
    expect(keyHint(keys, false)).toBe(shown)
    expect(ariaKeys(shown)).toBe(spoken)
    expect(keyHint(keys, true)).toBe(shownOnMac)
    expect(ariaKeys(shownOnMac)).toBe(spokenOnMac)
  })
})

it.each([
  ['win32', 'Format SQL (Shift+Alt+F)'],
  ['darwin', 'Format SQL (⌥⇧F)']
])('the tooltip of Format has its keys as %s has them', (platform, said) => {
  vi.stubGlobal('window', { queryWorkshop: { platform } })
  const nothing = (): void => {}
  const database = { names: ['memory'], value: 'memory' }
  const buttons = { run: true, cancel: false }
  const html = renderToStaticMarkup(
    createElement(Toolbar, { ref: null, database, running: false, buttons, actualPlan: false, onCommand: nothing, onDatabase: nothing })
  )
  expect(html).toContain(`title="${said}`)
})
