// The right-click menu, as far as it can be tried without a page: when it closes, and what is done where there is no
// element. A press inside the menu and the keyboard once it is closed are tried on the page, in menuKeyboard.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { giveKeyboardBack, leavesMenu, movesUnder, offItems } from '../src/renderer/src/components/ContextMenu'

afterEach(() => void vi.unstubAllGlobals())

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
  it('is kept from moving the keyboard when it lands on something that is not an element', () => {
    expect(offItems(null)).toBe(true)
    expect(offItems({})).toBe(true)
  })
})

describe('closing the right-click menu', () => {
  it('gives it nowhere when nothing had it', () => {
    vi.stubGlobal('HTMLElement', class {})
    expect(() => giveKeyboardBack(null)).not.toThrow()
  })
})
