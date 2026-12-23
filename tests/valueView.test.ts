// How the value viewer shows a value, kept from one launch to the next: its size, and whether long lines are wrapped.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { keyedViewerSize, viewerSizeWithin } from '../src/renderer/src/valueView'

const stored = new Map<string, string>()
beforeEach(() => {
  stored.clear()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value)
  })
})
/** The module as at a new launch, with what is stored. */
async function launch(): Promise<typeof import('../src/renderer/src/valueView')> {
  vi.resetModules()
  return await import('../src/renderer/src/valueView')
}

describe('how a value is shown', () => {
  it('is wrapped and as large as is good for the window, until the user says otherwise', async () => {
    const first = await launch()
    expect(first.valueView()).toEqual({ size: null, wrap: true })
    first.setValueView({ wrap: false })
    first.setValueView({ size: { width: 900, height: 500 } })
    expect((await launch()).valueView()).toEqual({ size: { width: 900, height: 500 }, wrap: false })
  })

  it('is as at first where what is stored is no use', async () => {
    const key = 'queryworkshop.valueView'
    for (const text of ['', 'null', '7', '{"size":7}', '{"size":{"width":"900","height":500}}', '{"size":{"width":-1,"height":500}}']) {
      stored.set(key, text)
      expect((await launch()).valueView(), text).toEqual({ size: null, wrap: true })
    }
    stored.set(key, '{"size":{"width":10,"height":10},"wrap":false}')
    expect((await launch()).valueView()).toEqual({ size: { width: 320, height: 180 }, wrap: false })
  })

  it('is still changed where nothing can be stored', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {
        throw new Error('full')
      }
    })
    const now = await launch()
    now.setValueView({ wrap: false })
    expect(now.valueView().wrap).toBe(false)
  })
})

describe('the size of the viewer', () => {
  it('has room for its buttons, and is within the window', () => {
    const window = { width: 1000, height: 500 }
    expect(viewerSizeWithin({ width: 600, height: 300 }, window)).toEqual({ width: 600, height: 300 })
    expect(viewerSizeWithin({ width: 5, height: -5 }, window)).toEqual({ width: 320, height: 180 })
    expect(viewerSizeWithin({ width: 5000, height: 5000 }, window)).toEqual({ width: 960, height: 480 })
    // A window smaller than that has all it can.
    expect(viewerSizeWithin({ width: 600, height: 300 }, { width: 200, height: 100 })).toEqual({ width: 192, height: 96 })
  })

  it('follows the arrow keys', () => {
    const size = { width: 600, height: 300 }
    expect(['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Enter'].map((key) => keyedViewerSize(size, key))).toEqual([
      { width: 640, height: 300 },
      { width: 560, height: 300 },
      { width: 600, height: 340 },
      { width: 600, height: 260 },
      null
    ])
  })
})
