// The right-click menus from the keyboard: Shift+F10 and the ContextMenu key open them on every
// platform, where Chromium makes a right-click of those keys on Windows and Linux only.
import { describe, expect, it } from 'vitest'
import { menuPlace } from '../src/renderer/src/components/Grid'
import { asksForMenu } from '../src/renderer/src/keys'

const press = (key: string, held: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean } = {}) => ({
  key,
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  ...held
})

describe('the keys that open a right-click menu', () => {
  it('are Shift+F10 and the ContextMenu key', () => {
    expect(asksForMenu(press('F10', { shiftKey: true }))).toBe(true)
    expect(asksForMenu(press('ContextMenu'))).toBe(true)
  })

  it('are not F10 alone, nor Shift with another key', () => {
    expect(asksForMenu(press('F10'))).toBe(false)
    expect(asksForMenu(press('F9', { shiftKey: true }))).toBe(false)
    expect(asksForMenu(press('Shift', { shiftKey: true }))).toBe(false)
  })

  it('are neither of them with anything else held', () => {
    for (const held of ['ctrlKey', 'altKey', 'metaKey']) {
      expect(asksForMenu(press('F10', { shiftKey: true, [held]: true }))).toBe(false)
      expect(asksForMenu(press('ContextMenu', { [held]: true }))).toBe(false)
    }
    expect(asksForMenu(press('ContextMenu', { shiftKey: true }))).toBe(false)
  })
})

describe('where the menu of the grid opens from the keyboard', () => {
  const view = { left: 56, right: 500, top: 124, bottom: 400 }

  it('is at the bottom left corner of the active cell', () => {
    expect(menuPlace({ left: 120, bottom: 168 }, view)).toEqual({ x: 120, y: 168 })
  })

  it('is at the top left of the rows when no cell is active', () => {
    expect(menuPlace(null, view)).toEqual({ x: 56, y: 124 })
  })

  it('is at the edge of the view that the cell is scrolled past', () => {
    expect(menuPlace({ left: -300, bottom: -80 }, view)).toEqual({ x: 56, y: 124 })
    expect(menuPlace({ left: 900, bottom: 4000 }, view)).toEqual({ x: 500, y: 400 })
    // Past it one way only, it stays with the cell the other way.
    expect(menuPlace({ left: 120, bottom: 4000 }, view)).toEqual({ x: 120, y: 400 })
  })
})
