/**
 * Where the window is and how large, kept for the next start. It is opened there again, if the screens there are
 * then have room for it: one that is gone, or smaller by now, must not leave the window where nobody can reach it.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import type { BrowserWindow, Rectangle } from 'electron'

/** The file in the app's own folder that has it. */
export const WINDOW_PLACE_FILE = 'window.json'

/** The size of the window the first time, in the middle of the screen. */
export const FIRST_SIZE = { width: 1280, height: 800 }

/** How long the window is to stay as it is before that is written, so that dragging it does not write all the time. */
export const PLACE_SETTLES_MS = 500

/**
 * How far a window that is wholly on a screen can be beyond its edges: Windows counts the borders of a window with it,
 * which nobody sees, and one snapped to a side has them outside of the screen.
 */
const UNSEEN_BORDER = 10

export interface WindowPlace {
  /** Where the window is when it is not maximized. */
  bounds: Rectangle
  maximized: boolean
  /** Where it is while it is maximized, which can be another screen than that of `bounds`. */
  maximizedOn?: Rectangle
}

function isRectangle(value: unknown): value is Rectangle {
  if (typeof value !== 'object' || value === null) return false
  const { x, y, width, height } = value as Partial<Record<keyof Rectangle, unknown>>
  return [x, y, width, height].every(Number.isSafeInteger) && (width as number) > 0 && (height as number) > 0
}

/** The place kept at `path`; null when there is none or it cannot be read. */
export function readWindowPlace(path: string): WindowPlace | null {
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8')) as Partial<WindowPlace> | null
    if (!isRectangle(saved?.bounds)) return null
    const maximized = saved.maximized === true
    return { bounds: saved.bounds, maximized, ...(maximized && isRectangle(saved.maximizedOn) ? { maximizedOn: saved.maximizedOn } : {}) }
  } catch {
    // Not kept yet, which is the usual case on a first start.
    return null
  }
}

/** How much of `one` is in `other`, in square pixels; none where that is no more than its borders. */
function overlap(one: Rectangle, other: Rectangle): number {
  const width = Math.min(one.x + one.width, other.x + other.width) - Math.max(one.x, other.x)
  const height = Math.min(one.y + one.height, other.y + other.height) - Math.max(one.y, other.y)
  return width > UNSEEN_BORDER && height > UNSEEN_BORDER ? width * height : 0
}

/** The screen that has most of `was`, if one has any of it. */
const screenOf = (was: Rectangle, screens: Rectangle[]): Rectangle | undefined =>
  screens.filter((screen) => overlap(was, screen) > 0).sort((one, other) => overlap(was, other) - overlap(was, one))[0]

/**
 * How to open the window for the place kept. `screens` are the parts of the screens that windows can be on, the main
 * screen first. It goes to the screen it was on, or most of it was, and is moved and made smaller as far as it takes to
 * be all on that. Without a position, as where that screen is gone, it is in the middle of the main one.
 */
export function placeOnScreens(kept: WindowPlace | null, screens: Rectangle[]): { bounds: Partial<Rectangle>; maximized: boolean } {
  if (!kept) return { bounds: FIRST_SIZE, maximized: false }
  const { bounds, maximized } = kept
  const on = (kept.maximizedOn && screenOf(kept.maximizedOn, screens)) ?? screenOf(bounds, screens)
  const screen = on ?? screens[0]
  if (!screen) return { bounds: { width: bounds.width, height: bounds.height }, maximized }
  const size = { width: Math.min(bounds.width, screen.width), height: Math.min(bounds.height, screen.height) }
  if (!on) return { bounds: size, maximized }
  const within =
    bounds.x >= screen.x - UNSEEN_BORDER &&
    bounds.y >= screen.y &&
    bounds.x + bounds.width <= screen.x + screen.width + UNSEEN_BORDER &&
    bounds.y + bounds.height <= screen.y + screen.height + UNSEEN_BORDER
  if (within) return { bounds, maximized }
  const x = Math.min(Math.max(bounds.x, screen.x), screen.x + screen.width - size.width)
  const y = Math.min(Math.max(bounds.y, screen.y), screen.y + screen.height - size.height)
  return { bounds: { x, y, ...size }, maximized }
}

type Placed = Pick<
  BrowserWindow,
  'isDestroyed' | 'isVisible' | 'isMinimized' | 'isFullScreen' | 'isMaximized' | 'getBounds' | 'getNormalBounds'
> & { on(event: 'resize' | 'move' | 'maximize' | 'unmaximize' | 'close', listener: () => void): unknown }

/**
 * Keeps at `path` where the window is and how large, as that changes. While it is minimized or fills the screen it is
 * kept as it was before that, and while it is hidden, as when the app is ending, nothing is noted.
 */
export function keepWindowPlace(window: Placed, path: string): void {
  let unwritten: WindowPlace | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  const write = (): void => {
    clearTimeout(timer)
    if (!unwritten) return
    try {
      writeFileSync(path, JSON.stringify(unwritten))
    } catch {
      // The next start then has it as it was before.
    }
    unwritten = null
  }
  const note = (): void => {
    if (window.isDestroyed() || !window.isVisible() || window.isMinimized() || window.isFullScreen()) return
    unwritten = window.isMaximized()
      ? { bounds: window.getNormalBounds(), maximized: true, maximizedOn: window.getBounds() }
      : { bounds: window.getBounds(), maximized: false }
    clearTimeout(timer)
    timer = setTimeout(write, PLACE_SETTLES_MS)
  }
  window.on('resize', note)
  window.on('move', note)
  window.on('maximize', note)
  window.on('unmaximize', note)
  // Also where the closing is then called off: it is only written sooner.
  window.on('close', write)
}
