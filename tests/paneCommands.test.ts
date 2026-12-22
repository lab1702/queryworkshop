// @vitest-environment happy-dom
// The keyboard in the parts of the window: F6 between them, the commands of the Edit and Help menus that go to the
// editor or a dialog, and where it goes when a run disables what has it.
import { afterEach, describe, expect, it } from 'vitest'
import { startPage, stopPage } from './helpers/page'

afterEach(stopPage)

const at = (selector: string): boolean => document.activeElement?.matches(selector) === true

describe('F6', () => {
  it('goes from the editor to the results and Object Explorer and round again, and back with Shift', async () => {
    const app = await startPage()
    await app.result([[1], [2]])
    app.editor.handle.focus()
    expect(await app.press('F6')).toBe(false)
    expect(at('.grid')).toBe(true)
    await app.press('F6')
    expect(at('.tree-row[tabindex="0"]')).toBe(true)
    await app.press('F6')
    expect(at('.fake-editor')).toBe(true)
    await app.press('F6', { shiftKey: true })
    expect(at('.tree-row')).toBe(true)
    await app.press('F6', { shiftKey: true })
    expect(at('.grid')).toBe(true)
    await app.press('F6', { shiftKey: true })
    expect(at('.fake-editor')).toBe(true)
  })

  it('goes back to the grid the user was in, of several', async () => {
    const app = await startPage()
    await app.command('execute')
    const { tabId, runId } = app.runs().at(-1)!
    const columns = [{ name: 'x', type: 'VARCHAR', align: 'left' as const }]
    for (const [resultId, value] of ['one', 'two', 'three'].entries()) {
      await app.say({ type: 'resultStart', tabId, runId, resultId, columns })
      await app.say({ type: 'rows', tabId, runId, resultId, rows: [[value]] })
      await app.say({ type: 'resultEnd', tabId, runId, resultId, rowCount: 1, truncated: false })
    }
    await app.end()
    const grids = [...app.host.querySelectorAll<HTMLElement>('.grid')]
    expect(grids).toHaveLength(3)
    grids[2].focus()
    await app.press('F6', { shiftKey: true })
    expect(at('.fake-editor')).toBe(true)
    await app.press('F6')
    expect(document.activeElement).toBe(grids[2])
  })

  it('goes to the messages, to the tab of a pane with nothing in it, and past one that is hidden', async () => {
    const app = await startPage()
    app.editor.handle.focus()
    await app.press('F6')
    expect(document.activeElement?.textContent).toBe('Results')
    await app.command('execute')
    await app.end()
    app.editor.handle.focus()
    await app.press('F6')
    expect(at('[data-testid="messages"]')).toBe(true)
    app.editor.handle.focus()
    await app.command('toggleResults')
    await app.press('F6')
    expect(at('.tree-row')).toBe(true)
    await app.command('previousPane')
    expect(at('.fake-editor')).toBe(true)
  })

  it('goes to the row of Object Explorer that had the keyboard last, and from the toolbar to the editor', async () => {
    const app = await startPage()
    await app.catalog('sales')
    const rows = [...app.host.querySelectorAll<HTMLElement>('.tree-row')]
    const row = rows.find((each) => each.textContent!.includes('sales'))!
    row.focus()
    await app.press('F6')
    expect(at('.fake-editor')).toBe(true)
    await app.press('F6', { shiftKey: true })
    expect(document.activeElement).toBe(row)
    app.one<HTMLElement>('.toolbar button').focus()
    await app.press('F6')
    expect(at('.fake-editor')).toBe(true)
  })
})

describe('the keyboard, when a run disables the toolbar control that has it', () => {
  it('goes to the editor, and stays where it is when that is anywhere else', async () => {
    const app = await startPage()
    const editor = app.one('.fake-editor')
    const elsewhere = app.one('.explorer .icon-button')
    elsewhere.focus()
    await app.command('execute')
    await app.end()
    expect(document.activeElement).toBe(elsewhere)
    app.button('Execute').focus()
    await app.command('execute')
    expect(app.button('Execute').disabled).toBe(true)
    expect(document.activeElement).toBe(editor)
  })

  it('is not taken by a click on a button, but is by one on the dropdown', async () => {
    const app = await startPage()
    const takes = (on: Element): boolean => on.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    expect(takes(app.button('Execute'))).toBe(false)
    expect(takes(app.one('.database-box'))).toBe(true)
  })
})

describe('F5', () => {
  const refreshes = (app: Awaited<ReturnType<typeof startPage>>): number => app.sent.filter(({ type }) => type === 'refreshCatalog').length

  it('refreshes Object Explorer also after a click on a part of it that is no row, which the keyboard goes to a row from', async () => {
    const app = await startPage()
    app.editor.handle.focus()
    // What the browser does for a click on the title or below the rows.
    app.one<HTMLElement>('.explorer').focus()
    expect(at('.tree-row[tabindex="0"]')).toBe(true)
    await app.press('F5')
    expect([refreshes(app), app.runs().length]).toEqual([1, 0])
  })

  it.each(['.tree-row', '.explorer input', '.explorer [aria-label="Refresh Object Explorer"]'])('refreshes Object Explorer from %s, and runs nothing', async (place) => {
    const app = await startPage()
    app.one<HTMLElement>(place).focus()
    expect(await app.press('F5')).toBe(false)
    expect(app.runs()).toEqual([])
    expect(refreshes(app)).toBe(1)
    await app.answer('refreshCatalog')
    expect(app.notice()?.text).toBe('Object Explorer refreshed.')
  })

  it('executes from anywhere else, and Ctrl+E also from the tree', async () => {
    const app = await startPage()
    app.editor.handle.focus()
    await app.press('F5')
    await app.end()
    app.one<HTMLElement>('.pane-tab').focus()
    await app.press('F5')
    await app.end()
    app.one<HTMLElement>('.tree-row').focus()
    await app.press('e', { ctrlKey: true })
    expect(app.runs()).toHaveLength(3)
    expect(refreshes(app)).toBe(0)
  })

  // On macOS the menu hears of the key too, as the item Execute, whichever of the two names it sends it by.
  it.each(['executeOrRefresh', 'execute'] as const)('is done once where the menu passes it on as %s as well', async (name) => {
    const app = await startPage({ main: { platform: 'darwin' } })
    app.one<HTMLElement>('.tree-row').focus()
    await app.press('F5')
    await app.command(name)
    expect([refreshes(app), app.runs().length]).toEqual([1, 0])
  })

  it('refreshes where only the menu hears of the key, and Execute chosen there runs', async () => {
    const app = await startPage({ main: { platform: 'darwin' } })
    app.one<HTMLElement>('.tree-row').focus()
    await app.command('executeOrRefresh')
    expect([refreshes(app), app.runs().length]).toEqual([1, 0])
    await app.command('execute')
    expect([refreshes(app), app.runs().length]).toEqual([1, 1])
  })
})

describe('the commands for the editor', () => {
  it('go to it, but not while a dialog is in front', async () => {
    const app = await startPage()
    const ids = ['find', 'replace', 'goToLine', 'toggleComment', 'upperCase', 'lowerCase', 'toggleTabFocus'] as const
    for (const id of ids) await app.command(id)
    expect(app.editor.handle.command.mock.calls).toEqual(ids.map((id) => [id]))
    const dialog = app.host.appendChild(document.createElement('dialog'))
    dialog.setAttribute('open', '')
    await app.command('find')
    expect(app.editor.handle.command).toHaveBeenCalledTimes(ids.length)
  })

  it('do Tab Moves Focus while a dialog is in front too, as the menu ticks it then all the same', async () => {
    const app = await startPage()
    const dialog = app.host.appendChild(document.createElement('dialog'))
    dialog.setAttribute('open', '')
    await app.command('toggleTabFocus')
    expect(app.editor.handle.command.mock.calls).toEqual([['toggleTabFocus']])
  })

  it('are done by the keys the menus show from the grid, a tab, the tree and its filter, and once only in the editor', async () => {
    const app = await startPage()
    await app.result([[1], [2]])
    await app.catalog('sales')
    const keys: [string, KeyboardEventInit, string][] = [
      ['f', { ctrlKey: true }, 'find'],
      ['h', { ctrlKey: true }, 'replace'],
      ['g', { ctrlKey: true }, 'goToLine'],
      // By the number Monaco knows the key by, as the browser gives it.
      ['/', { ctrlKey: true, code: 'Slash', keyCode: 191 }, 'toggleComment'],
      ['U', { ctrlKey: true, shiftKey: true }, 'upperCase'],
      ['L', { ctrlKey: true, shiftKey: true }, 'lowerCase'],
      ['M', { ctrlKey: true, shiftKey: true }, 'toggleTabFocus']
    ]
    const places = ['.grid', '.pane-tab', '.tree-row', '.explorer input']
    for (const place of places) {
      for (const [key, held] of keys) {
        app.one<HTMLElement>(place).focus()
        expect([place, key, await app.press(key, held)]).toEqual([place, key, false])
      }
    }
    // Ctrl+F in Object Explorer is for its filter, which it goes to, and in a grid for Find in Results.
    const commands = app.editor.handle.command.mock.calls.map(([id]) => id)
    expect(commands).toEqual([
      ...keys.slice(1).map(([, , id]) => id),
      ...keys.map(([, , id]) => id),
      ...keys.slice(1).map(([, , id]) => id),
      ...keys.slice(1).map(([, , id]) => id)
    ])
    expect(document.activeElement?.matches('.explorer input')).toBe(true)

    // The editor has these keys itself.
    const editor = app.host.appendChild(document.createElement('div'))
    editor.className = 'monaco-editor'
    const box = editor.appendChild(document.createElement('textarea'))
    for (const [key, held] of keys) expect([key, await app.press(key, held, box)]).toEqual([key, true])
    expect(app.editor.handle.command).toHaveBeenCalledTimes(commands.length)
  })

  it('run Execute from its right-click menu', async () => {
    const app = await startPage()
    app.editor.props().onExecute!()
    expect(app.sent.filter(({ type }) => type === 'run')).toHaveLength(1)
  })
})

describe('Edit > Select All', () => {
  it("is asked of what has the keyboard, and is the browser's own where that does not take it", async () => {
    const { SELECT_ALL_EVENT } = await import('../src/renderer/src/keys')
    const app = await startPage()
    const asked: string[] = []
    let takes = true
    const field = document.body.appendChild(document.createElement('input'))
    // Heard on what is around it, as the grid and the editor hear it.
    document.body.addEventListener(SELECT_ALL_EVENT, (event) => {
      asked.push((event.target as Element).tagName)
      if (takes) event.preventDefault()
    })
    field.focus()
    await app.command('selectAll')
    expect(document.execCommand).not.toHaveBeenCalled()
    takes = false
    // Also with a dialog open, whose text is selected the browser's way.
    const dialog = document.body.appendChild(document.createElement('dialog'))
    dialog.setAttribute('open', '')
    await app.command('selectAll')
    expect(document.execCommand).toHaveBeenCalledExactlyOnceWith('selectAll')
    expect(asked).toEqual(['INPUT', 'INPUT'])
  })
})

describe('Help > Keyboard Shortcuts', () => {
  it('opens the list, once, and it can be closed', async () => {
    const app = await startPage()
    await app.command('showShortcuts')
    await app.command('showShortcuts')
    const [dialog, ...more] = app.host.querySelectorAll<HTMLDialogElement>('dialog.shortcuts')
    expect(dialog.open).toBe(true)
    expect(more).toEqual([])
    dialog.close()
    await app.press('Shift')
    expect(app.host.querySelector('dialog')).toBeNull()
  })
})
