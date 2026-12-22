import { useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react'

/** How far the pointer goes before a press on a tab is a drag and no longer a click that was not held quite still. */
const DRAG_STARTS = 5
/** How far above or below the strip a tab can be let go and still be moved. Further away it stays where it was. */
const STRAY = 30
/** How near the end of the strip the pointer scrolls it, and by how much each time it moves. */
const EDGE = 24

/** The place among the tabs, before the one of that number, that the pointer at `x` is at. */
export function gapAt(boxes: { left: number; right: number }[], x: number): number {
  const at = boxes.findIndex(({ left, right }) => x < (left + right) / 2)
  return at === -1 ? boxes.length : at
}

/** Where a tab at `index` is once it is let go before the one at `gap`, or null when that is where it was. */
export function movedTo(index: number, gap: number): number | null {
  const to = gap > index ? gap - 1 : gap
  return to === index ? null : to
}

/**
 * Moves query tabs with the mouse. Followed by the pointer and not as a drag of the browser's: what the window takes
 * of those are files and text, neither of which a tab is, and Escape or letting go elsewhere leaves all as it was.
 * `gap` is where the tab would go, for the mark there. `start` is for the press on the tab at `index`, and `moved` says
 * whether the last press became a drag, also one that was called off: the click it ends with is then none.
 */
export function useTabDrag(strip: RefObject<HTMLElement | null>, onMove: (id: string, to: number) => void) {
  const [gap, setGap] = useState<number | null>(null)
  const justMoved = useRef(false)
  const stop = useRef<(() => void) | null>(null)
  useEffect(() => () => stop.current?.(), [])
  // Until the next press, and not for a time: the button can be held for long after Escape.
  useEffect(() => {
    const onPress = (): void => void (justMoved.current = false)
    window.addEventListener('pointerdown', onPress, true)
    return () => window.removeEventListener('pointerdown', onPress, true)
  }, [])

  const start = (event: ReactPointerEvent, id: string, index: number): void => {
    // A finger scrolls the strip.
    if (event.button !== 0 || event.pointerType === 'touch') return
    const from = event.clientX
    // The press takes the keyboard to the tab. After a drag it goes back, as nothing was gone to.
    const held = document.activeElement
    let dragging = false
    let to: number | null = null

    const onPointerMove = ({ clientX, clientY }: PointerEvent): void => {
      const element = strip.current
      if (!element || (!dragging && Math.abs(clientX - from) < DRAG_STARTS)) return
      dragging = true
      const box = element.getBoundingClientRect()
      if (clientY < box.top - STRAY || clientY > box.bottom + STRAY) {
        to = null
        setGap(null)
        return
      }
      if (clientX < box.left + EDGE) element.scrollLeft -= EDGE
      else if (clientX > box.right - EDGE) element.scrollLeft += EDGE
      const at = gapAt([...element.children].map((tab) => tab.getBoundingClientRect()), clientX)
      to = movedTo(index, at)
      setGap(to === null ? null : at)
    }
    const end = (): void => {
      window.removeEventListener('pointermove', onPointerMove, true)
      window.removeEventListener('pointerup', onPointerUp, true)
      window.removeEventListener('pointercancel', end, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', end)
      stop.current = null
      setGap(null)
      if (!dragging) return
      if (held instanceof HTMLElement) held.focus({ preventScroll: true })
      justMoved.current = true
    }
    const onPointerUp = (): void => {
      end()
      if (to !== null) onMove(id, to)
    }
    const onKeyDown = (key: KeyboardEvent): void => {
      if (key.key !== 'Escape' || !dragging) return
      key.preventDefault()
      key.stopPropagation()
      end()
    }
    stop.current?.()
    stop.current = end
    window.addEventListener('pointermove', onPointerMove, true)
    window.addEventListener('pointerup', onPointerUp, true)
    window.addEventListener('pointercancel', end, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', end)
  }

  return { gap, start, moved: (): boolean => justMoved.current }
}
