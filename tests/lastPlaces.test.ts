// @vitest-environment happy-dom
// Where the cursor was in each query window, kept for the next launch, and what the status bar says of it.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { placeText } from '../src/renderer/src/cursorPlace'
import { loadPlaces, savePlaces, viewIn, viewNow } from '../src/renderer/src/lastPlaces'
import { settle, startPage, stopPage } from './helpers/page'

afterEach(() => {
  stopPage()
  localStorage.clear()
})

const KEY = 'queryworkshop.places'

describe('the places kept for the next launch', () => {
  it('are there again', () => {
    const places = new Map([['a', { line: 40, column: 7, top: 21 }]])
    savePlaces(places)
    expect(loadPlaces()).toEqual(places)
  })

  it('are none where none were kept, and only those that can be read', () => {
    expect(loadPlaces().size).toBe(0)
    for (const kept of ['', 'null', '3', '[1]', '{"a":']) {
      localStorage.setItem(KEY, kept)
      expect(loadPlaces().size, kept).toBe(0)
    }
    localStorage.setItem(KEY, '{"a":{"line":0,"column":1,"top":1},"b":null,"c":{"line":2,"column":1},"d":{"line":2,"column":1,"top":1}}')
    expect([...loadPlaces().keys()]).toEqual(['d'])
  })

  it('are left out without an error when there is no room', () => {
    vi.stubGlobal('localStorage', {
      setItem: () => {
        throw new Error('QuotaExceededError')
      }
    })
    expect(() => savePlaces(new Map([['a', { line: 1, column: 1, top: 1 }]]))).not.toThrow()
  })

  it('go with the text around them when the file has another text', () => {
    const before = 'a\nb\nc\nd\ne'
    expect(viewNow({ line: 4, column: 2, top: 3 }, before, `x\ny\n${before}`)).toEqual({ line: 6, column: 2, top: 5 })
  })

  it('are not used for a script that does not go as far', () => {
    expect(viewIn({ line: 40, column: 1, top: 30 }, 39)).toBeNull()
    expect(viewIn({ line: 40, column: 1, top: 30 }, 40)).toEqual({ line: 40, column: 1, top: 30 })
    expect(viewIn({ line: 4, column: 1, top: 30 }, 10)).toEqual({ line: 4, column: 1, top: 10 })
    expect(viewIn(undefined, 10)).toBeNull()
  })
})

describe('the place of the cursor in the status bar', () => {
  it('is its line and column, and how many characters are selected', () => {
    expect(placeText({ line: 4, column: 12, selected: 0 })).toEqual(['Ln 4, Col 12', ''])
    expect(placeText({ line: 1200, column: 1, selected: 1234 })).toEqual(['Ln 1200, Col 1', ' (1,234 selected)'])
  })

  it('goes to Go to Line when it is clicked, and leaves the keyboard where it is', async () => {
    const app = await startPage()
    expect(app.host.querySelector('.is-place')).toBeNull()
    const { setCursorPlace } = await import('../src/renderer/src/cursorPlace')
    setCursorPlace({ line: 4, column: 12, selected: 23 })
    await settle()
    expect(app.one('.is-place').textContent).toBe('Ln 4, Col 12 (23 selected)')
    const button = app.one('.is-place button')
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    button.dispatchEvent(press)
    expect(press.defaultPrevented).toBe(true)
    await app.click(button)
    expect(app.editor.handle.command).toHaveBeenCalledWith('goToLine')
  })
})
