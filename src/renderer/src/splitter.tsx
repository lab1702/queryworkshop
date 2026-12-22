import { useRef } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'

/** Height of the document column that is not editor or results: tabs, editor minimum, splitter, status bar. */
const DOCUMENT_FIXED_HEIGHT = 26 + 60 + 4 + 22
export const MIN_RESULTS_HEIGHT = 60
export const MIN_EXPLORER_WIDTH = 120
/** The narrowest the query window column is where its style does not say: the stylesheet makes it wider for wide fonts. */
export const MIN_DOCUMENT_WIDTH = 260
/** How far an arrow key moves a splitter. */
const SPLITTER_STEP = 10

/**
 * The size a key gives the pane a splitter sizes, or null when the key does not move it. The
 * arrows move the splitter the way they point, a step at a time; Home makes the pane as small as
 * it can be and End as large. `grows` is 1 when moving the splitter right or down makes the pane
 * larger, as for a pane before it, and -1 when it makes it smaller, as for one after it.
 */
export function splitterSize(
  direction: 'vertical' | 'horizontal',
  grows: 1 | -1,
  key: string,
  size: number,
  min: number,
  max: number
): number | null {
  const [back, forward] = direction === 'vertical' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
  const clamp = (to: number): number => Math.min(max, Math.max(min, to))
  if (key === back) return clamp(size - grows * SPLITTER_STEP)
  if (key === forward) return clamp(size + grows * SPLITTER_STEP)
  if (key === 'Home') return min
  if (key === 'End') return max
  return null
}

/**
 * The largest the results pane can be in a document column `documentHeight` high, which leaves
 * the tabs, the least of the editor, the splitter and the status bar room.
 */
export function maxResultsHeight(documentHeight: number): number {
  return Math.max(MIN_RESULTS_HEIGHT, documentHeight - DOCUMENT_FIXED_HEIGHT)
}

/**
 * The widest the Object Explorer can be in a window `windowWidth` wide, which leaves the document room:
 * `documentWidth`, the narrowest the stylesheet lets the query window column be.
 */
export function maxExplorerWidth(windowWidth: number, documentWidth = MIN_DOCUMENT_WIDTH): number {
  return Math.max(MIN_EXPLORER_WIDTH, Math.min(600, windowWidth - Math.max(MIN_DOCUMENT_WIDTH, documentWidth)))
}

/**
 * Handle between two panes, which sizes one of them: dragged with the mouse, or with the arrow
 * keys, Home and End once it has the keyboard. `size` is the pane's size and `max` the largest it
 * can be, which the page keeps up to date as the window changes size, so that nothing here has
 * to measure the window while the page is drawn. `onResize` hears only of a new size: a click, or a key
 * at the limit, moves nothing, and is no reason to forget the size chosen in a larger window.
 */
export function Splitter({ direction, label, grows, size, min, max, onResize }: {
  direction: 'vertical' | 'horizontal'
  label: string
  grows: 1 | -1
  size: number
  min: number
  max: number
  onResize(size: number): void
}) {
  // Where a drag began, how large the pane was then, and how large the drag has made it.
  const origin = useRef<{ at: number; size: number; last: number } | null>(null)
  const position = (e: ReactPointerEvent): number => (direction === 'vertical' ? e.clientX : e.clientY)
  const clamp = (to: number): number => Math.min(max, Math.max(min, to))
  // As it is shown: a pane sized for a larger window is only as large as this one allows.
  const shown = clamp(size)
  return (
    <div
      className={`splitter splitter-${direction}`}
      role="separator"
      aria-orientation={direction}
      aria-label={label}
      aria-valuenow={Math.round(shown)}
      aria-valuemin={min}
      aria-valuemax={Math.round(max)}
      tabIndex={0}
      onPointerDown={(e) => {
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        origin.current = { at: position(e), size: shown, last: shown }
      }}
      onPointerMove={(e) => {
        const drag = origin.current
        if (drag === null) return
        const next = clamp(drag.size + grows * (position(e) - drag.at))
        if (next === drag.last) return
        drag.last = next
        onResize(next)
      }}
      onPointerUp={() => (origin.current = null)}
      onPointerCancel={() => (origin.current = null)}
      onKeyDown={(e) => {
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
        const next = splitterSize(direction, grows, e.key, shown, min, max)
        if (next === null) return
        e.preventDefault()
        if (next !== shown) onResize(next)
      }}
    />
  )
}
