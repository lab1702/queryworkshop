// @vitest-environment happy-dom
// The right-click menus as the page has them: opened with the keys from Object Explorer and the grid, pressed on
// beside their items, and closed again.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startPage, stopPage } from './helpers/page'

afterEach(stopPage)

const KEYS: [string, KeyboardEventInit][] = [['F10', { shiftKey: true }], ['ContextMenu', {}]]
/** The page with the keyboard in Object Explorer, on the row of a database. */
const inTree = async () => {
  const app = await startPage()
  await app.catalog('sales')
  const row = [...app.host.querySelectorAll<HTMLElement>('.tree-row')].find((each) => each.textContent!.includes('sales'))!
  row.focus()
  return { app, holder: document.activeElement as HTMLElement }
}
/** The page with the keyboard in the grid of a result. */
const inGrid = async () => {
  const app = await startPage()
  await app.result([[1], [2]])
  const holder = app.one('.grid')
  holder.focus()
  return { app, holder }
}

describe('the keys that open a right-click menu', () => {
  for (const [place, start] of [['Object Explorer', inTree], ['the grid', inGrid]] as const) {
    it(`open one menu in ${place}, and are kept from being a right-click as well`, async () => {
      const { app, holder } = await start()
      for (const [key, held] of KEYS) {
        expect(document.activeElement).toBe(holder)
        const left = await app.press(key, held)
        expect(left).toBe(false)
        expect(app.host.querySelectorAll('[role="menu"]')).toHaveLength(1)
        await app.press('Escape')
        expect(app.host.querySelector('[role="menu"]')).toBeNull()
      }
      // Without what makes them those keys, they do nothing of the kind.
      await app.press('F10')
      await app.press('ContextMenu', { ctrlKey: true })
      expect(app.host.querySelector('[role="menu"]')).toBeNull()
    })
  }
})

describe('a press inside the right-click menu', () => {
  it('leaves the keyboard on its item when it lands on the edge or a separator, and is as usual on an item', async () => {
    const { app } = await inTree()
    await app.press('ContextMenu')
    const press = (on: Element): boolean =>
      on.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    expect(press(app.one('[role="menu"]'))).toBe(false)
    expect(press(app.one('[role="menu"] [role="separator"]'))).toBe(false)
    expect(press(app.one('[role="menu"] [role="menuitem"]'))).toBe(true)
  })
})

describe('pointing at an item of the right-click menu', () => {
  for (const [place, start] of [['Object Explorer', inTree], ['the grid', inGrid]] as const) {
    it(`puts the keyboard on it in ${place}, for Enter and for the arrows to go on from`, async () => {
      const { app } = await start()
      await app.press('ContextMenu')
      const items = [...app.host.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      expect(document.activeElement).toBe(items[0])
      // What the browser says also when a menu opens under a pointer that is still, or scrolls under it.
      items[2].dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
      expect(document.activeElement).toBe(items[0])
      const focus = vi.spyOn(items[1], 'focus')
      for (let move = 0; move < 2; move++) items[1].dispatchEvent(new PointerEvent('pointermove', { bubbles: true }))
      expect(document.activeElement).toBe(items[1])
      expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true })
      // A separator is nothing to run: the item stays marked.
      app.one('[role="menu"] [role="separator"]').dispatchEvent(new PointerEvent('pointermove', { bubbles: true }))
      expect(document.activeElement).toBe(items[1])
      await app.press('ArrowDown')
      expect(document.activeElement).toBe(items[2])
    })
  }
})

describe('closing the right-click menu', () => {
  it('gives the keyboard back without scrolling what had it, on a choice, Escape and Tab', async () => {
    const { app, holder } = await inGrid()
    const focus = vi.spyOn(holder, 'focus')
    const ways: (() => Promise<unknown>)[] = [
      () => app.click(app.one('[role="menuitem"]')),
      () => app.press('Escape'),
      () => app.press('Tab')
    ]
    for (const close of ways) {
      await app.press('ContextMenu')
      expect(document.activeElement?.getAttribute('role')).toBe('menuitem')
      focus.mockClear()
      await close()
      expect(app.host.querySelector('[role="menu"]')).toBeNull()
      expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true })
      expect(document.activeElement).toBe(holder)
    }
  })
})
