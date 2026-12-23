// Where the window opens: as it was left, but always on a screen that is there.
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FIRST_SIZE, keepWindowPlace, placeOnScreens, PLACE_SETTLES_MS, readWindowPlace } from '../src/main/windowPlace'
import type { WindowPlace } from '../src/main/windowPlace'

const MAIN = { x: 0, y: 0, width: 1920, height: 1040 }
const LEFT = { x: -1280, y: 100, width: 1280, height: 984 }
const at = (x: number, y: number, width: number, height: number) => ({ x, y, width, height })
const plain = (bounds: WindowPlace['bounds']): WindowPlace => ({ bounds, maximized: false })

describe('the place the window opens at', () => {
  it('is in the middle, at its first size, when none is kept', () => {
    expect(placeOnScreens(null, [MAIN])).toEqual({ bounds: FIRST_SIZE, maximized: false })
  })

  it.each([
    ['in the middle of a screen', at(50, 50, 900, 600)],
    ['on another screen', at(-1200, 200, 1000, 700)],
    // Windows counts the borders nobody sees.
    ['snapped to the left of the screen', at(-7, 0, 974, 1047)]
  ])('is where it was %s', (_where, bounds) => {
    expect(placeOnScreens(plain(bounds), [MAIN, LEFT])).toEqual({ bounds, maximized: false })
  })

  it('is on the main screen, no larger than that, when its own is gone', () => {
    expect(placeOnScreens(plain(at(-1200, 200, 1000, 700)), [MAIN])).toEqual({ bounds: { width: 1000, height: 700 }, maximized: false })
    expect(placeOnScreens(plain(at(4000, 0, 2500, 1400)), [MAIN])).toEqual({ bounds: { width: 1920, height: 1040 }, maximized: false })
  })

  it('is moved so that all of it is on the screen it was mostly on', () => {
    expect(placeOnScreens(plain(at(1800, 1000, 900, 600)), [MAIN]).bounds).toEqual(at(1020, 440, 900, 600))
    // Its title bar was above the screen, where the mouse cannot take hold of it.
    expect(placeOnScreens(plain(at(100, -40, 900, 600)), [MAIN]).bounds).toEqual(at(100, 0, 900, 600))
    // The screen has fewer pixels now.
    expect(placeOnScreens(plain(at(0, 0, 1900, 1000)), [at(0, 0, 1366, 728)]).bounds).toEqual(at(0, 0, 1366, 728))
    expect(placeOnScreens(plain(at(-1000, 200, 1200, 700)), [MAIN, LEFT]).bounds).toEqual(at(-1200, 200, 1200, 700))
  })

  it('is maximized on the screen it was maximized on, also where it was on another before that', () => {
    const kept: WindowPlace = { bounds: at(100, 100, 900, 600), maximized: true, maximizedOn: at(-1288, 92, 1296, 1000) }
    expect(placeOnScreens(kept, [MAIN, LEFT])).toEqual({ bounds: at(-900, 100, 900, 600), maximized: true })
    expect(placeOnScreens(kept, [MAIN])).toEqual({ bounds: kept.bounds, maximized: true })
  })
})

describe('keeping the place of the window', () => {
  let dir: string
  let path: string
  beforeEach(() => {
    vi.useFakeTimers()
    dir = mkdtempSync(join(tmpdir(), 'queryworkshop-place-'))
    path = join(dir, 'window.json')
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  class Window extends EventEmitter {
    bounds = at(10, 20, 900, 600)
    normal = this.bounds
    is = { destroyed: false, visible: true, minimized: false, full: false, maximized: false }
    isDestroyed = (): boolean => this.is.destroyed
    isVisible = (): boolean => this.is.visible
    isMinimized = (): boolean => this.is.minimized
    isFullScreen = (): boolean => this.is.full
    isMaximized = (): boolean => this.is.maximized
    getBounds = () => this.bounds
    getNormalBounds = () => this.normal
  }

  it('writes it once the window has come to rest', () => {
    const window = new Window()
    keepWindowPlace(window, path)
    window.emit('move')
    vi.advanceTimersByTime(PLACE_SETTLES_MS - 1)
    window.bounds = at(30, 40, 900, 600)
    window.emit('move')
    vi.advanceTimersByTime(PLACE_SETTLES_MS - 1)
    expect(existsSync(path)).toBe(false)
    vi.advanceTimersByTime(1)
    expect(readWindowPlace(path)).toEqual(plain(at(30, 40, 900, 600)))
  })

  it('writes it at once as the window closes, with where it was before it was maximized', () => {
    const window = new Window()
    keepWindowPlace(window, path)
    window.is.maximized = true
    window.bounds = at(-8, -8, 1936, 1056)
    window.emit('maximize')
    window.emit('close')
    const kept = { bounds: at(10, 20, 900, 600), maximized: true, maximizedOn: at(-8, -8, 1936, 1056) }
    expect(readWindowPlace(path)).toEqual(kept)
    // Minimized from there, filling the screen, or hidden as the app ends, it is not said to be maximized any more.
    window.is.maximized = false
    for (const state of ['minimized', 'full'] as const) {
      window.is[state] = true
      window.emit('resize')
      window.is[state] = false
    }
    window.is.visible = false
    window.emit('resize')
    window.emit('close')
    expect(readWindowPlace(path)).toEqual(kept)
  })

  it('writes nothing for a window that was left as it opened', () => {
    const window = new Window()
    keepWindowPlace(window, path)
    window.emit('close')
    expect(existsSync(path)).toBe(false)
  })

  it('takes a file that does not have a place in it for none', () => {
    expect(readWindowPlace(path)).toBeNull()
    for (const text of ['{"bounds":', 'null', '{}', '{"bounds":{"x":1,"y":2,"width":0,"height":5}}', '{"bounds":{"x":"1","y":2,"width":9,"height":5}}']) {
      writeFileSync(path, text)
      expect(readWindowPlace(path), text).toBeNull()
    }
    const window = new Window()
    keepWindowPlace(window, join(dir, 'nosuch', 'window.json'))
    window.emit('move')
    expect(() => window.emit('close')).not.toThrow()
  })
})
