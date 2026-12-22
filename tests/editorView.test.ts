// @vitest-environment happy-dom
// Word Wrap and the size of the query text: by the menu and the key, for all query windows, and at the next launch.
import { afterEach, expect, it, vi } from 'vitest'
import { startPage, stopPage } from './helpers/page'

afterEach(stopPage)

const KEY = 'queryworkshop.editorView'
const kept = (): unknown => JSON.parse(localStorage.getItem(KEY) ?? 'null')

it('are kept from one launch to the next, and the menu is told of Word Wrap as the page starts', async () => {
  const app = await startPage()
  expect(app.api.setWordWrap).toHaveBeenLastCalledWith(false)
  await app.command('toggleWordWrap')
  expect(app.api.setWordWrap).toHaveBeenLastCalledWith(true)
  for (const command of ['largerText', 'largerText', 'smallerText'] as const) await app.command(command)
  expect(kept()).toEqual({ wordWrap: true, textZoom: 1 })
  const stored = { [KEY]: localStorage.getItem(KEY)! }
  stopPage()
  const next = await startPage({ stored })
  expect(next.api.setWordWrap).toHaveBeenLastCalledWith(true)
  await next.command('toggleWordWrap')
  await next.command('normalText')
  expect(kept()).toEqual({ wordWrap: false, textZoom: 0 })
})

it('wraps with Alt+Z from anywhere, and leaves the keyboard there', async () => {
  const app = await startPage()
  const tab = app.one('.pane-tab')
  tab.focus()
  const altZ = new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', altKey: true, bubbles: true, cancelable: true })
  // happy-dom says that AltGr is held when it is Alt.
  altZ.getModifierState = () => false
  tab.dispatchEvent(altZ)
  expect(kept()).toMatchObject({ wordWrap: true })
  expect(document.activeElement).toBe(tab)
  // AltGr, which types a letter on some keyboards, comes as Ctrl and Alt.
  tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', altKey: true, ctrlKey: true, bubbles: true, cancelable: true }))
  expect(kept()).toMatchObject({ wordWrap: true })
})

it('stops where the editor does, and starts as usual from what cannot be read', async () => {
  vi.resetModules()
  vi.stubGlobal('localStorage', { getItem: () => '{"wordWrap":1,"textZoom":"x"}', setItem: () => { throw new Error('full') } })
  const { editorView, onEditorView, setEditorView } = await import('../src/renderer/src/editorView')
  expect(editorView()).toEqual({ wordWrap: false, textZoom: 0 })
  const heard = vi.fn()
  onEditorView(heard)
  setEditorView({ textZoom: 99 })
  setEditorView({ textZoom: 21 })
  expect(heard.mock.calls).toEqual([[{ wordWrap: false, textZoom: 20 }]])
  setEditorView({ textZoom: -99 })
  expect(editorView().textZoom).toBe(-5)
})
