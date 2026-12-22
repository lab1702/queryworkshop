// @vitest-environment happy-dom
// Help > Keyboard Shortcuts: the keys of the system the app runs on, in a dialog that is easy to close.
/// <reference path="../src/renderer/src/env.d.ts" />
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ShortcutsDialog } from '../src/renderer/src/components/ShortcutsDialog'
import { SHORTCUT_GROUPS } from '../src/shared/shortcutList'

let root: Root
let host: HTMLElement
let closed: ReturnType<typeof vi.fn<() => void>>
const show = (platform: string): void => {
  Object.assign(window, { queryWorkshop: { platform } })
  act(() => root.render(createElement(ShortcutsDialog, { onClose: closed })))
}
const dialog = (): HTMLDialogElement => host.querySelector('dialog')!
/** The keys in the row of an action. */
const keysOf = (action: string): (string | null)[] | undefined => {
  const row = [...host.querySelectorAll('tr')].find((each) => each.querySelector('th')!.textContent === action)
  return row && [...row.querySelectorAll('kbd')].map((key) => key.textContent)
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  closed = vi.fn<() => void>()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe('the keyboard shortcuts', () => {
  it('are shown in a modal dialog with a table for each group', () => {
    const modal = vi.spyOn(HTMLDialogElement.prototype, 'showModal')
    show('win32')
    expect(modal).toHaveBeenCalledTimes(1)
    expect(dialog().open).toBe(true)
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')!)?.textContent).toBe('Keyboard Shortcuts')
    expect([...host.querySelectorAll('caption')].map((each) => each.textContent)).toEqual(SHORTCUT_GROUPS)
    // The arrow keys scroll the list at once.
    expect(document.activeElement).toBe(host.querySelector('.shortcuts-body'))
  })

  it('are those of the system', () => {
    show('win32')
    expect(keysOf('Execute the selection, or the whole script')).toEqual(['F5', 'Ctrl+E'])
    expect(keysOf('Cancel the executing query')).toEqual(['Alt+Break'])
    act(() => root.render(null))
    show('darwin')
    expect(keysOf('Execute the selection, or the whole script')).toEqual(['F5', 'Cmd+E'])
    expect(keysOf('Close the query')).toEqual(['Cmd+W'])
    // Which a Mac has no key for.
    expect(keysOf('Cancel the executing query')).toBeUndefined()
  })

  it('close with the button', () => {
    show('win32')
    act(() => host.querySelector<HTMLElement>('.shortcuts-foot button')!.click())
    expect(dialog().open).toBe(false)
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('close with a click beside the dialog, but not with one in it or with text dragged out of it', () => {
    show('win32')
    dialog().getBoundingClientRect = () => ({ left: 100, right: 500, top: 100, bottom: 400 }) as DOMRect
    const mouse = (type: string, x: number, target: Element = dialog()): void =>
      act(() => void target.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: 200, bubbles: true })))
    mouse('mousedown', 200)
    mouse('click', 200)
    mouse('mousedown', 200, host.querySelector('th')!)
    mouse('click', 50)
    expect(closed).not.toHaveBeenCalled()
    mouse('mousedown', 50)
    mouse('click', 50)
    expect(closed).toHaveBeenCalledTimes(1)
  })
})
