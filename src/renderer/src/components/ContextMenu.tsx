import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

export type MenuItem = { label: string; run(): void } | 'separator'

export interface MenuState {
  x: number
  y: number
  items: MenuItem[]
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
 * A right-click menu. Closes on a choice, Escape, a click elsewhere, a turn of
 * the wheel over what it was opened on, when the keyboard goes elsewhere, or
 * when the window loses focus or changes size.
 */
export function ContextMenu({ menu, onClose }: { menu: MenuState; onClose(): void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: menu.x, top: menu.y })
  const returnFocus = useRef<Element | null>(null)

  useLayoutEffect(() => {
    const element = ref.current!
    returnFocus.current = document.activeElement
    // Keep the whole menu inside the window.
    setPosition({
      left: Math.max(0, Math.min(menu.x, window.innerWidth - element.offsetWidth - 4)),
      top: Math.max(0, Math.min(menu.y, window.innerHeight - element.offsetHeight - 4))
    })
    element.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
  }, [menu])

  /** Closes the menu and gives the keyboard back to what had it. */
  const close = useCallback((): void => {
    onClose()
    if (returnFocus.current instanceof HTMLElement) returnFocus.current.focus()
  }, [onClose])

  useEffect(() => {
    // A click elsewhere takes the keyboard where it lands, so nothing is given back.
    const onPointerDown = (event: PointerEvent): void => {
      if (!ref.current?.contains(event.target as Node)) onClose()
    }
    // What the menu was opened on is about to scroll away from under it. A wheel turned
    // over another part of the window leaves the menu alone, as a click there would not.
    const onWheel = (event: WheelEvent): void => {
      const target = event.target as Node
      if (ref.current?.contains(target)) return
      if (scrollerOf(returnFocus.current)?.contains(target)) close()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('wheel', onWheel, { capture: true, passive: true })
    // Given back here too, or the keyboard would be nowhere when the window is used again.
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('wheel', onWheel, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
    }
  }, [onClose, close])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])
    const index = items.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'Escape' || event.key === 'Tab') close()
    else if (event.key === 'ArrowDown') items[(index + 1) % items.length]?.focus()
    else if (event.key === 'ArrowUp') items[(index - 1 + items.length) % items.length]?.focus()
    else if (event.key === 'Home') items[0]?.focus()
    else if (event.key === 'End') items.at(-1)?.focus()
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <div
      className="context-menu"
      role="menu"
      ref={ref}
      style={position}
      onKeyDown={onKeyDown}
      // A shortcut can take the keyboard to the editor while the menu is open. Left open, it
      // would stay in front with no key to close it: Escape goes to where the keyboard is.
      onBlur={(event) => {
        if (leavesMenu(ref.current, event.relatedTarget)) onClose()
      }}
    >
      {menu.items.map((item, index) =>
        item === 'separator' ? (
          <div className="context-menu-separator" role="separator" key={index} />
        ) : (
          <button
            className="context-menu-item"
            role="menuitem"
            key={index}
            onClick={() => {
              close()
              item.run()
            }}
          >
            {item.label}
          </button>
        )
      )}
    </div>
  )
}
