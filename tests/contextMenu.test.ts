// The right-click menu, as far as it can be tried without a page: when it closes, what a press inside it does, and
// where the keyboard goes once it is closed.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { giveKeyboardBack, leavesMenu, movesUnder, offItems } from '../src/renderer/src/components/ContextMenu'

afterEach(() => void vi.unstubAllGlobals())

/** Something pressed on, with `item` as what it is in: a menu item, or nothing but the menu. */
const pressedOn = (item: object | null): { closest(selector: string): object | null } => ({
  closest: (selector) => (selector === '[role="menuitem"]' ? item : null)
})

describe('leavesMenu', () => {
  // A menu holding one item; anything else is outside it.
  const item = {} as Node
  const menu = { contains: (node: Node): boolean => node === item }

  it('is so when the keyboard goes to something outside the menu, as when a shortcut puts it in the editor', () => {
    expect(leavesMenu(menu, {} as Node)).toBe(true)
  })

  it('is not so for a move between the items of the menu', () => {
    expect(leavesMenu(menu, item)).toBe(false)
  })

  it('is not so when the keyboard goes nowhere: the window losing it is handled as that', () => {
    expect(leavesMenu(menu, null)).toBe(false)
    expect(leavesMenu(null, {} as Node)).toBe(false)
  })
})

describe('movesUnder', () => {
  // A grid inside a results pane; the menu was opened on the grid.
  const grid = {} as Node
  const pane = { contains: (node: unknown): boolean => node === grid || node === pane }
  const neighbour = { contains: (node: unknown): boolean => node === neighbour }

  it('is so for a scroll of what holds the grid, as when a wheel over a neighbour scrolls the pane', () => {
    expect(movesUnder(pane, grid)).toBe(true)
  })

  it('is not so for a scroll of something beside it', () => {
    expect(movesUnder(neighbour, grid)).toBe(false)
  })

  it('is not so when there is nothing it was opened on, or nothing that scrolled', () => {
    expect(movesUnder(pane, null)).toBe(false)
    expect(movesUnder(null, grid)).toBe(false)
    expect(movesUnder({}, grid)).toBe(false)
  })
})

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
})
