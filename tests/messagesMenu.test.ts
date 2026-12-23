// @vitest-environment happy-dom
// The right-click menu of Messages: what it copies, and going to the line a message names.
import { afterEach, describe, expect, it } from 'vitest'
import { settle, startPage, stopPage } from './helpers/page'

afterEach(stopPage)

const start = async (platform = 'win32') => {
  const app = await startPage({ main: { platform } })
  await app.command('execute')
  const { tabId, runId } = app.runs().at(-1)!
  await app.say({ type: 'message', tabId, runId, severity: 'info', text: '(1 row)', place: { line: 1, column: 1 } })
  const text = 'Binder Error: no such column\n\nLINE 3: select nosuch\n               ^'
  await app.say({ type: 'message', tabId, runId, severity: 'error', text, place: { line: 3, column: 8 } })
  await app.end({ status: 'error' })
  await app.messages()
  const items = (): string[] => [...app.host.querySelectorAll('[role="menuitem"]')].map((each) => each.textContent!)
  const open = async (on: string): Promise<string[]> => {
    app.one('.messages-body').focus()
    app.one(on).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await settle()
    return items()
  }
  const choose = (label: string): Promise<void> =>
    app.click([...app.host.querySelectorAll('[role="menuitem"]')].find((each) => each.textContent === label)!)
  return { app, items, open, choose }
}

describe('the right-click menu of Messages', () => {
  it('copies all of them, or what is selected, with the line breaks of the system', async () => {
    for (const [platform, eol] of [['win32', '\r\n'], ['darwin', '\n']] as const) {
      const { app, open, choose } = await start(platform)
      expect(await open('.message')).toEqual(['Copy All', 'Select All'])
      await choose('Copy All')
      expect(app.api.copyText).toHaveBeenLastCalledWith(
        ['(1 row)', 'Binder Error: no such column', '', 'LINE 3: select nosuch', '               ^', 'Total time: 1 ms'].join(eol)
      )
      expect(document.activeElement).toBe(app.one('.messages-body'))

      await open('.message')
      await choose('Select All')
      expect(window.getSelection()!.toString()).toContain('Binder Error')
      window.getSelection()!.selectAllChildren(app.one('.message.is-error'))
      expect((await open('.message'))[0]).toBe('Copy')
      await choose('Copy')
      expect(app.api.copyText).toHaveBeenLastCalledWith(
        ['Binder Error: no such column', '', 'LINE 3: select nosuch', '               ^'].join(eol)
      )
      stopPage()
    }
  })

  it('goes to the line of an error', async () => {
    const { app, open, choose } = await start()
    expect(await open('.message.is-error')).toEqual(['Copy All', 'Select All', 'Go to Line 3'])
    await choose('Go to Line 3')
    expect(app.editor.handle.goTo).toHaveBeenCalledWith({ line: 3, column: 8 }, undefined)
  })

  it('is opened by Shift+F10 too, for the line that has the keyboard', async () => {
    const { app, items } = await start()
    app.one('.messages-body').focus()
    expect(await app.press('F10', { shiftKey: true })).toBe(false)
    expect(items()).toEqual(['Copy All', 'Select All'])
    await app.press('Escape')
    expect(document.activeElement).toBe(app.one('.messages-body'))
    app.one('.message-place').focus()
    await app.press('F10', { shiftKey: true })
    expect(items()).toEqual(['Copy All', 'Select All', 'Go to Line 3'])
  })
})
