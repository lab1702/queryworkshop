import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { ariaKeys } from '../keys'

/**
 * `title` says more of it when the pointer is on it. `current` marks the one of several that is chosen now, in a
 * menu that chooses among them. `details` are said after it in grey, each in a column of its own. `shortcut` is the key that does the same without the menu, as `keyHint` writes it.
 */
export type MenuItem = { label: string; title?: string; details?: string[]; current?: boolean; shortcut?: string; run(): void } | 'separator'

export interface MenuState {
  x: number
  y: number
  /** Whether it stays below `y`, and scrolls if it is long, rather than cover the button there that opened it. */
  below?: boolean
  items: MenuItem[]
}

/** Whether the keyboard was used last, and not the mouse: a menu it opens shows where the keyboard is in it. */
let keysLast = false
if (typeof window !== 'undefined') {
  window.addEventListener('keydown', () => (keysLast = true), true)
  window.addEventListener('pointerdown', () => (keysLast = false), true)
}

/** The nearest thing around `element` that scrolls, itself included. */
function scrollerOf(element: Element | null): Element | null {
  for (let each = element; each; each = each.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(each)
    if (/auto|scroll/.test(overflowX + overflowY)) return each
  }
  return null
}

/**
 * Whether the keyboard going to `to` takes it out of the menu. Nothing to go
 * to is not that: the window is losing the keyboard as a whole, which is seen
 * to on its own.
 */
export function leavesMenu(menu: { contains(node: Node): boolean } | null, to: unknown): boolean {
  return menu !== null && to !== null && to !== undefined && !menu.contains(to as Node)
}

/**
 * Whether scrolling `scrolled` moves `source` on screen: it does when `source`
 * is inside it, or is it. The whole document scrolling moves everything.
 */
export function movesUnder(scrolled: unknown, source: unknown): boolean {
  if (source === null || source === undefined) return false
  const contains = (scrolled as { contains?: unknown } | null)?.contains
  return typeof contains === 'function' && Boolean(contains.call(scrolled, source))
}

/**
 * Whether a press on `target`, inside the menu, lands off its items: on the
 * menu's edge or a separator. Neither can take the keyboard, so the press
 * would send it to the page itself, where no key reaches the menu. It is not
 * the window losing the keyboard either, so the menu would stay open with
 * nothing but the mouse to close it.
 */
export function offItems(target: unknown): boolean {
  const closest = (target as { closest?: unknown } | null)?.closest
  return !(typeof closest === 'function' && closest.call(target, '[role="menuitem"]'))
}

/**
 * Gives the keyboard back to `to`, where it was a moment ago. It is not
 * brought into view: it has not moved, and a grid only partly in view would
 * scroll the results pane from under the pointer.
 */
export function giveKeyboardBack(to: Element | null): void {
  if (to instanceof HTMLElement) to.focus({ preventScroll: true })
}

/**
 * A right-click menu. Closes on a choice, Escape, a click elsewhere, a turn of
 * the wheel over what it was opened on, a scroll that moves what it was opened
 * on, when the keyboard goes elsewhere, or when the window loses focus or
 * changes size.
 */
export function ContextMenu({ menu, onClose }: { menu: MenuState; onClose(): void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: menu.x, top: menu.y })
  const returnFocus = useRef<Element | null>(null)

  useLayoutEffect(() => {
    const element = ref.current!
    returnFocus.current = document.activeElement
    element.classList.toggle('is-by-keys', keysLast)
    // Keep the whole menu inside the window.
    setPosition({
      left: Math.max(0, Math.min(menu.x, window.innerWidth - element.offsetWidth - 4)),
      top: Math.max(0, Math.min(menu.y, window.innerHeight - element.offsetHeight - 4))
    })
    const first = element.querySelector<HTMLElement>('[role="menuitem"][aria-current]') ?? element.querySelector<HTMLElement>('[role="menuitem"]')
    first?.focus()
  }, [menu])

  // Those who open the menu pass a new `onClose` on each render. Kept here, so the listeners below
  // are set up once for each menu opened, and what was scrolled where is taken as it was when it opened.
  const latestClose = useRef(onClose)
  latestClose.current = onClose

  /** Closes the menu and gives the keyboard back to what had it. */
  const close = useCallback((): void => {
    latestClose.current()
    giveKeyboardBack(returnFocus.current)
  }, [])

  useEffect(() => {
    // A click elsewhere takes the keyboard where it lands, so nothing is given back. Not one in the
    // toolbar, whose buttons leave the keyboard where it is: that must not be in a menu that has gone.
    const onPointerDown = (event: PointerEvent): void => {
      if (ref.current?.contains(event.target as Node)) return
      if ((event.target as Element).closest?.('[role="toolbar"]')) close()
      else latestClose.current()
    }
    // What the menu was opened on is about to scroll away from under it. A wheel turned
    // over another part of the window leaves the menu alone, as a click there would not.
    const onWheel = (event: WheelEvent): void => {
      const target = event.target as Node
      if (ref.current?.contains(target)) return
      if (scrollerOf(returnFocus.current)?.contains(target)) close()
    }
    // However it comes about, as when a wheel over a neighbouring grid scrolls the results pane
    // that holds both, a scroll that moves what the menu was opened on leaves the menu behind.
    // A scroll event comes a frame after the scrolling, so one that happened before the menu opened,
    // as when the cell right-clicked was brought into view, arrives now: only what has moved since counts.
    const offsets = new Map<Element, readonly [number, number]>()
    for (let outer = returnFocus.current; outer; outer = outer.parentElement) offsets.set(outer, [outer.scrollTop, outer.scrollLeft])
    const onScroll = (event: Event): void => {
      if (ref.current?.contains(event.target as Node)) return
      if (!movesUnder(event.target, returnFocus.current)) return
      const scrolled = event.target === document ? document.scrollingElement : (event.target as Element)
      const was = scrolled ? offsets.get(scrolled) : undefined
      if (was && scrolled!.scrollTop === was[0] && scrolled!.scrollLeft === was[1]) return
      close()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('wheel', onWheel, { capture: true, passive: true })
    // Scrolling does not bubble, but it can be caught on its way down.
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    // Given back here too, or the keyboard would be nowhere when the window is used again.
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('wheel', onWheel, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
    }
  }, [menu, close])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])
    const index = items.indexOf(document.activeElement as HTMLElement)
    ref.current?.classList.add('is-by-keys')
    if (event.key === 'Escape' || event.key === 'Tab') close()
    else if (event.key === 'ArrowDown') items[(index + 1) % items.length]?.focus()
    else if (event.key === 'ArrowUp') items[(index - 1 + items.length) % items.length]?.focus()
    else if (event.key === 'Home') items[0]?.focus()
    else if (event.key === 'End') items.at(-1)?.focus()
    // A letter goes to the next item that begins with it, as in the menus of the system. It is the menu's also where none
    // does: what it was opened on, such as Object Explorer, looks for names by their letters too.
    else if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const letter = event.key.toLowerCase()
      const after = [...items.slice(index + 1), ...items.slice(0, index + 1)]
      after.find((item) => item.textContent!.toLowerCase().startsWith(letter))?.focus()
    } else return
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <div
      className="context-menu"
      role="menu"
      ref={ref}
      style={menu.below ? { left: position.left, top: menu.y, maxHeight: `calc(100vh - ${menu.y + 4}px)` } : position}
      onKeyDown={onKeyDown}
      // A shortcut can take the keyboard to the editor while the menu is open. Left open, it
      // would stay in front with no key to close it: Escape goes to where the keyboard is.
      onBlur={(event) => {
        if (leavesMenu(ref.current, event.relatedTarget)) latestClose.current()
      }}
      // A press on the menu's edge or a separator leaves the keyboard on the item that has it.
      onMouseDown={(event) => {
        if (offItems(event.target)) event.preventDefault()
      }}
    >
      {menu.items.map((item, index) =>
        item === 'separator' ? (
          <div className="context-menu-separator" role="separator" key={index} />
        ) : (
          <button
            className="context-menu-item"
            role="menuitem"
            aria-current={item.current || undefined}
            aria-keyshortcuts={item.shortcut && ariaKeys(item.shortcut)}
            aria-description={item.details?.filter((detail) => detail !== '').join(', ') || undefined}
            title={item.title}
            key={index}
            // The item pointed at has the keyboard, so that one item is marked and Enter runs that one. Only once the pointer
            // moves: a menu that opens under it, or scrolls under it for the arrow keys, leaves the keyboard where it is.
            onPointerMove={(event) => {
              ref.current?.classList.remove('is-by-keys')
              if (document.activeElement !== event.currentTarget) event.currentTarget.focus({ preventScroll: true })
            }}
            onClick={() => {
              close()
              item.run()
            }}
          >
            {item.label}
            {/* Written by the styles, and no part of what the item is called: a screen reader has it from the attribute. */}
            {/* As the shortcut below: read out from the description, after the name. */}
            {item.details?.map((detail, at) => (
              <span className="context-menu-detail" data-text={detail} aria-hidden="true" key={at} />
            ))}
            {item.shortcut && <span className="context-menu-shortcut" data-keys={item.shortcut} aria-hidden="true" />}
          </button>
        )
      )}
    </div>
  )
}
