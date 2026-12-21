// The right-click menu: a press on its edge or a separator leaves the keyboard in it, and closing it
// gives the keyboard back without scrolling what had it.
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { giveKeyboardBack, offItems } from '../src/renderer/src/components/ContextMenu'

afterEach(() => void vi.unstubAllGlobals())

/** Something pressed on, with `item` as what it is in: a menu item, or nothing but the menu. */
const pressedOn = (item: object | null): { closest(selector: string): object | null } => ({
  closest: (selector) => (selector === '[role="menuitem"]' ? item : null)
})

const source = readFileSync(new URL('../src/renderer/src/components/ContextMenu.tsx', import.meta.url), 'utf8')

describe('a press inside the right-click menu', () => {
  it('is kept from moving the keyboard when it lands on the edge or a separator', () => {
    expect(offItems(pressedOn(null))).toBe(true)
  })

  it('takes the keyboard to an item as usual', () => {
    const item = {}
    expect(offItems(pressedOn(item))).toBe(false)
  })

  it('is kept from moving the keyboard when it lands on something that is not an element', () => {
    expect(offItems(null)).toBe(true)
    expect(offItems({})).toBe(true)
  })

  it('is looked at as the menu is pressed', () => {
    // A press has no effect without a page to run in; what the menu does with one is checked here.
    expect(source).toMatch(/onMouseDown=\{\(event\) => \{\s*if \(offItems\(event\.target\)\) event\.preventDefault\(\)/)
  })
})

describe('closing the right-click menu', () => {
  it('gives the keyboard back without bringing what had it into view', () => {
    class FakeElement {
      focus = vi.fn()
    }
    vi.stubGlobal('HTMLElement', FakeElement)
    const grid = new FakeElement()
    giveKeyboardBack(grid as unknown as Element)
    expect(grid.focus).toHaveBeenCalledWith({ preventScroll: true })
  })

  it('gives it nowhere when nothing had it', () => {
    vi.stubGlobal('HTMLElement', class {})
    expect(() => giveKeyboardBack(null)).not.toThrow()
  })

  it('gives it back that way on each choice, Escape and Tab', () => {
    expect(source).toMatch(/latestClose\.current\(\)\s*giveKeyboardBack\(returnFocus\.current\)/)
  })
})
