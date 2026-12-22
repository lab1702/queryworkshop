/**
 * How the value viewer shows a value: the size the user gave it, and whether long lines of text are wrapped. Kept from
 * one launch to the next.
 */

export interface ViewerSize {
  width: number
  height: number
}

export interface ValueView {
  /** Null until the user has sized it: it is then as large as is good for the window. */
  size: ViewerSize | null
  wrap: boolean
}

const VALUE_VIEW_KEY = 'queryworkshop.valueView'

/** The smallest it can be made, which still has room for its buttons. */
export const MIN_VIEWER: ViewerSize = { width: 320, height: 180 }
/** The part of the window it can fill, as the stylesheet has it too: what is behind it stays in sight. */
const MOST_OF_WINDOW = 0.96
/** How much an arrow key makes it larger or smaller. */
const STEP = 40

function load(): ValueView {
  try {
    const saved = JSON.parse(localStorage.getItem(VALUE_VIEW_KEY) ?? 'null') as { size?: Partial<Record<keyof ViewerSize, unknown>> | null; wrap?: unknown } | null
    const { width, height } = saved?.size ?? {}
    const isSize = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0
    return {
      size: isSize(width) && isSize(height) ? { width: Math.max(MIN_VIEWER.width, width), height: Math.max(MIN_VIEWER.height, height) } : null,
      wrap: saved?.wrap !== false
    }
  } catch {
    return { size: null, wrap: true }
  }
}

let view: ValueView | null = null

export const valueView = (): ValueView => (view ??= load())

/** Changes how values are shown from now on. */
export function setValueView(change: Partial<ValueView>): void {
  view = { ...valueView(), ...change }
  try {
    localStorage.setItem(VALUE_VIEW_KEY, JSON.stringify(view))
  } catch {
    // Not kept for the next launch; it is still right for this one.
  }
}

/** A size that is neither too small for what is in the viewer nor too large for the window. */
export function viewerSizeWithin({ width, height }: ViewerSize, window: ViewerSize): ViewerSize {
  const clamp = (value: number, least: number, room: number): number =>
    Math.round(Math.max(Math.min(least, room * MOST_OF_WINDOW), Math.min(room * MOST_OF_WINDOW, value)))
  return { width: clamp(width, MIN_VIEWER.width, window.width), height: clamp(height, MIN_VIEWER.height, window.height) }
}

/** The size a key on the corner of the viewer gives it, or null for a key that does not size it: the arrows move the corner their way. */
export function keyedViewerSize({ width, height }: ViewerSize, key: string): ViewerSize | null {
  if (key === 'ArrowRight') return { width: width + STEP, height }
  if (key === 'ArrowLeft') return { width: width - STEP, height }
  if (key === 'ArrowDown') return { width, height: height + STEP }
  if (key === 'ArrowUp') return { width, height: height - STEP }
  return null
}
