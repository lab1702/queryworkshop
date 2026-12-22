/** The keys shown beside the items of a menu, and as a screen reader is told of them. */
import { describe, expect, it } from 'vitest'
import { ariaKeys, keyHint } from '../src/renderer/src/keys'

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
