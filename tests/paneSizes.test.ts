// @vitest-environment happy-dom
// The sizes of Object Explorer and the results pane: how they start, and what the next launch finds.
import { act, createElement, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadPaneSizes, savePaneSizes, startingResultsHeight } from '../src/renderer/src/paneSizes'
import { MIN_RESULTS_HEIGHT, Splitter } from '../src/renderer/src/splitter'
import { usePaneSizes } from '../src/renderer/src/usePaneSizes'
import { stored, stubStorage } from './helpers/storage'

const KEY = 'queryworkshop.paneSizes'

/** How high the query window column is, which happy-dom does not lay out. */
let columnHeight: number
/** Tells the page that the column has another height, as the browser does. */
let resized: () => void
let root: Root | null = null
let sizes: ReturnType<typeof usePaneSizes>

function Page() {
  const now = usePaneSizes()
  useLayoutEffect(() => {
    sizes = now
  })
  return createElement(
    'div',
    {},
    createElement('div', {
      ref: (column: HTMLDivElement | null) => {
        if (column) Object.defineProperty(column, 'clientHeight', { configurable: true, get: () => columnHeight })
        now.documentRef.current = column
      }
    }),
    createElement(Splitter, {
      direction: 'horizontal',
      label: 'Results height',
      grows: -1,
      size: now.resultsHeight,
      min: MIN_RESULTS_HEIGHT,
      max: now.resultsMax,
      onResize: now.setResultsHeight
    })
  )
}

/** Starts the page, or ends it and starts it again, as the next launch does. */
function launch(): void {
  if (root) act(() => root!.unmount())
  root = createRoot(document.body.appendChild(document.createElement('div')))
  act(() => root!.render(createElement(Page)))
}
function columnIs(height: number): void {
  columnHeight = height
  act(() => resized())
}

const splitter = (): HTMLElement => document.querySelector<HTMLElement>('[role="separator"]')!
const press = (key: string): void =>
  act(() => void splitter().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))
const point = (type: string, clientY: number): void =>
  act(() => void splitter().dispatchEvent(new PointerEvent(type, { clientY, pointerId: 1, bubbles: true, cancelable: true })))

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  stubStorage()
  columnHeight = 1000
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resized = callback
      }
      observe(): void {}
      disconnect(): void {}
    }
  )
  Element.prototype.setPointerCapture = () => undefined
})
afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('the sizes kept', () => {
  it('are none at the first launch, and those last chosen after it', () => {
    expect(loadPaneSizes()).toEqual({ explorerWidth: 260, resultsHeight: null })
    savePaneSizes({ explorerWidth: 380, resultsHeight: 450 })
    expect(loadPaneSizes()).toEqual({ explorerWidth: 380, resultsHeight: 450 })
  })

  it('are as at the first launch where something else is there, each on its own', () => {
    const start = { explorerWidth: 260, resultsHeight: null }
    for (const junk of ['', '{', 'null', '7', '"wide"', '[]', '{"explorerWidth":"380","resultsHeight":{}}', '{"explorerWidth":-5,"resultsHeight":1e999}']) {
      stored.set(KEY, junk)
      expect(loadPaneSizes(), junk).toEqual(start)
    }
    stored.set(KEY, '{"explorerWidth":null,"resultsHeight":450}')
    expect(loadPaneSizes()).toEqual({ explorerWidth: 260, resultsHeight: 450 })
    // No smaller than a splitter makes them.
    stored.set(KEY, '{"explorerWidth":1,"resultsHeight":1}')
    expect(loadPaneSizes()).toEqual({ explorerWidth: 120, resultsHeight: 60 })
  })

  it('do not stop the page where nothing can be kept', () => {
    const full = (): never => {
      throw new Error('full')
    }
    vi.stubGlobal('localStorage', { getItem: full, setItem: full })
    launch()
    press('ArrowUp')
    expect(sizes.resultsHeight).toBe(460)
  })
})

describe('the height of the results', () => {
  it('is a share of the column that follows the window until the user sets it', () => {
    launch()
    expect(sizes.resultsHeight).toBe(450)
    columnIs(1400)
    expect(sizes.resultsHeight).toBe(630)
    columnIs(300)
    expect(sizes.resultsHeight).toBe(135)
    expect(startingResultsHeight(50)).toBe(60)
    // Following the window, or sizing the other pane, is no choice of the user's.
    expect(stored.has(KEY)).toBe(false)
    act(() => sizes.setExplorerWidth(300))
    columnIs(1000)
    expect(sizes.resultsHeight).toBe(450)

    press('ArrowUp')
    columnIs(1400)
    expect(sizes.resultsHeight).toBe(460)
    launch()
    expect([sizes.explorerWidth, sizes.resultsHeight]).toEqual([300, 460])
  })

  it('is no larger than a smaller window allows, and is back in a larger one', () => {
    savePaneSizes({ explorerWidth: 5000, resultsHeight: 800 })
    columnHeight = 500
    launch()
    expect(sizes.resultsHeight).toBe(388)
    expect(sizes.explorerWidth).toBe(sizes.explorerMax)
    // A click on the splitter, or a key at the limit, moves nothing.
    point('pointerdown', 100)
    point('pointermove', 100)
    point('pointermove', 90)
    point('pointerup', 90)
    press('End')
    expect(loadPaneSizes()).toEqual({ explorerWidth: 5000, resultsHeight: 800 })
    columnIs(1000)
    expect(sizes.resultsHeight).toBe(800)
  })

  it('goes by where the splitter is dragged, there and back', () => {
    launch()
    point('pointerdown', 100)
    point('pointermove', 60)
    expect(sizes.resultsHeight).toBe(490)
    point('pointermove', 100)
    expect(sizes.resultsHeight).toBe(450)
    point('pointermove', 130)
    point('pointerup', 130)
    expect(loadPaneSizes().resultsHeight).toBe(420)
  })
})
