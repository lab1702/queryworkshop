// @vitest-environment happy-dom
// Find in Results in the page: how it is opened, moved through and closed, with the keyboard.
import { afterEach, describe, expect, it } from 'vitest'
import type { Options } from './helpers/page'
import { settle, startPage, stopPage } from './helpers/page'

afterEach(stopPage)

const start = async (platform: 'win32' | 'darwin' = 'win32') => {
  const app = await startPage({ main: { platform } satisfies Options['main'] })
  await app.result([[1], [21], [3], [14]])
  const find = (): Promise<boolean> => app.press('f', { ctrlKey: true })
  const box = (): HTMLInputElement | null => app.host.querySelector('.find-bar input')
  const type = async (text: string): Promise<void> => {
    const input = box()!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
  }
  const active = (): string | undefined => app.host.querySelector('.grid-cell.is-focus')?.textContent ?? undefined
  const count = (): string => app.one('.find-count').firstChild?.textContent ?? ''
  const grid = app.one('.grid')
  grid.focus()
  return { app, find, box, type, active, count, grid }
}

describe('Find in Results', () => {
  it('is opened by Ctrl+F in a grid, and takes the active cell from match to match', async () => {
    const { app, find, box, type, active, count } = await start()
    expect(await find()).toBe(false)
    expect(document.activeElement).toBe(box())
    expect(app.editor.handle.command).not.toHaveBeenCalled()
    await type('1')
    expect([active(), count()]).toEqual(['1', '1 of 3'])
    const steps: [string, KeyboardEventInit, string, string][] = [
      ['Enter', {}, '21', '2 of 3'],
      ['F3', {}, '14', '3 of 3'],
      ['Enter', {}, '1', '1 of 3'],
      ['Enter', { shiftKey: true }, '14', '3 of 3'],
      ['F3', { shiftKey: true }, '21', '2 of 3']
    ]
    for (const [key, held, cell, said] of steps) {
      expect(await app.press(key, held)).toBe(false)
      expect([active(), count()]).toEqual([cell, said])
    }
    expect(document.activeElement).toBe(box())
    // More of the text stays at the match it is on.
    await type('21')
    expect([active(), count()]).toEqual(['21', '1 of 1'])
    await type('99')
    expect(count()).toBe('No matches')
    await type('')
    expect(count()).toBe('')
  })

  it('marks the match in the active cell, with what is around it where it is far into a long value', async () => {
    const { app, find, type, active } = await start()
    const marks = (): (string | null)[] => [...app.host.querySelectorAll('.grid mark')].map((mark) => mark.textContent)
    const long = `${'abc '.repeat(500)}Needle1 and more`
    await app.result([['needle0'], [long]])
    app.one('.grid').focus()
    await find()
    await type('needle')
    // Only in the one that was gone to.
    expect(marks()).toEqual(['needle'])
    expect(active()).toBe('needle0')
    await app.press('Enter')
    expect(marks()).toEqual(['Needle'])
    expect(active()).toMatch(/^….*abc abc Needle1 and more$/)
    // A screen reader is told of that part of it too.
    expect(app.one('.find-where').textContent).toMatch(/^, row 2, a: ….*abc Needle1 and more$/)
    // The pointer has the value from its start, as in any cell.
    app.one('.grid-cell.is-focus').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    expect(app.one('.grid-cell.is-focus').title).toMatch(/^abc abc /)
    await app.press('Escape')
    expect(marks()).toEqual([])
    expect(active()).toMatch(/^abc abc /)
  })

  it('goes on from the grid with F3, and gives it the keyboard back with Escape', async () => {
    const { app, find, box, type, active, grid } = await start()
    // Nothing while there is no text to go on with.
    expect(await app.press('F3')).toBe(true)
    await find()
    await type('1')
    grid.focus()
    expect(await app.press('F3')).toBe(false)
    expect(active()).toBe('21')
    expect(document.activeElement).toBe(grid)
    await find()
    expect(document.activeElement).toBe(box())
    await app.press('Escape')
    expect(box()).toBeNull()
    expect(document.activeElement).toBe(grid)
    // It opens with what was looked for last, and Escape closes it from the grid too.
    await find()
    expect(box()!.value).toBe('1')
    grid.focus()
    await app.press('Escape')
    expect(box()).toBeNull()
    expect(document.activeElement).toBe(grid)
  })

  it('goes on from the grid with F3 once it is closed, and is then open again', async () => {
    const { app, find, box, type, active, count, grid } = await start()
    await find()
    await type('1')
    for (const [shiftKey, cell, said] of [[false, '21', '2 of 3'], [true, '1', '1 of 3']] as const) {
      await app.press('Escape')
      expect(box()).toBeNull()
      expect(await app.press('F3', { shiftKey })).toBe(false)
      expect([active(), count()]).toEqual([cell, said])
      expect(document.activeElement).toBe(grid)
    }
    // With Ctrl it is another key, and only macOS has one with G.
    await app.press('Escape')
    await app.press('F3', { ctrlKey: true })
    await app.press('g', { metaKey: true })
    expect(box()).toBeNull()
    // Emptied, it has nothing to go on with.
    await find()
    await type('')
    await app.press('Escape')
    expect(await app.press('F3')).toBe(true)
    expect(box()).toBeNull()
  })

  it('goes on from the grid with Cmd+G on macOS, open or closed', async () => {
    const { app, box, type, active, grid } = await start('darwin')
    await app.press('f', { metaKey: true })
    await type('1')
    grid.focus()
    expect(await app.press('g', { metaKey: true })).toBe(false)
    expect(active()).toBe('21')
    await app.press('Escape')
    expect(box()).toBeNull()
    expect(await app.press('g', { metaKey: true, shiftKey: true })).toBe(false)
    expect(active()).toBe('1')
    expect(document.activeElement).toBe(grid)
  })

  it("is on the grid's right-click menu, also where there are no rows", async () => {
    const { app, box } = await start()
    const choose = async (): Promise<void> => {
      app.one('.grid').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await settle()
      const item = [...app.host.querySelectorAll('[role="menuitem"]')].find((each) => each.textContent === 'Find in Results…')!
      expect(item.getAttribute('aria-keyshortcuts')).toBe('Control+F')
      await app.click(item)
      expect(app.host.querySelector('[role="menu"]')).toBeNull()
      expect(document.activeElement).toBe(box())
      expect(box()).not.toBeNull()
    }
    await choose()
    await app.result([])
    expect(box()).toBeNull()
    await choose()
  })

  it('is opened by Ctrl+F from the Results tab, for the grid used last, or the first', async () => {
    const { app, find, box, type, active } = await start()
    await app.command('execute')
    const { tabId, runId } = app.runs().at(-1)!
    for (const [resultId, value] of [[0, 15], [1, 16]]) {
      const columns = [{ name: 'a', type: 'INTEGER', align: 'right' as const }]
      await app.say({ type: 'resultStart', tabId, runId, resultId, columns })
      await app.say({ type: 'rows', tabId, runId, resultId, rows: [[value]] })
      await app.say({ type: 'resultEnd', tabId, runId, resultId, rowCount: 1, truncated: false })
    }
    await app.end()
    const tab = (): HTMLElement => app.one('.pane-tab.is-active')
    const searched = (): number => [...app.host.querySelectorAll('.result-slot')].findIndex((slot) => slot.classList.contains('is-searched'))
    // The grid used last went with the run before.
    app.editor.handle.focus()
    tab().focus()
    expect(await find()).toBe(false)
    expect(document.activeElement).toBe(box())
    expect(searched()).toBe(0)
    app.host.querySelectorAll<HTMLElement>('.grid')[1].focus()
    tab().focus()
    await find()
    expect(searched()).toBe(1)
    await type('1')
    expect(active()).toBe('16')
    // The keys of the bar work from the tab too.
    tab().focus()
    await app.press('Escape')
    expect(box()).toBeNull()
    expect(await app.press('F3')).toBe(false)
    expect(searched()).toBe(1)
    expect(app.editor.handle.command).not.toHaveBeenCalled()
  })

  it('marks what is found in the name of a column', async () => {
    const { app, find, type } = await start()
    await find()
    await type('A')
    expect(app.one('.grid-hcell mark').textContent).toBe('a')
    expect(app.host.querySelector('.grid-cell mark')).toBeNull()
  })

  it('finds the name of a column, and selects the column', async () => {
    const { app, find, type, count } = await start()
    await find()
    await type('A')
    expect(count()).toBe('1 of 1')
    expect(app.one('.grid-hcell').classList.contains('is-selected')).toBe(true)
    expect(app.one('.find-where').textContent).toBe(', column name, a')
  })

  it('goes through the names of the columns also when there are no rows', async () => {
    const { app, find, type, count } = await start()
    await app.command('execute')
    const { tabId, runId } = app.runs().at(-1)!
    const columns = ['aa1', 'aa2', 'b', 'aa3'].map((name) => ({ name, type: 'INTEGER', align: 'right' as const }))
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns })
    await app.say({ type: 'resultEnd', tabId, runId, resultId: 0, rowCount: 0, truncated: false })
    await app.end()
    app.one('.grid').focus()
    await find()
    await type('aa')
    const said = (): string => count() + app.one('.find-where').textContent
    expect(said()).toBe('1 of 3, column name, aa1')
    for (const [shiftKey, now] of [
      [false, '2 of 3, column name, aa2'],
      [false, '3 of 3, column name, aa3'],
      [false, '1 of 3, column name, aa1'],
      [true, '3 of 3, column name, aa3']
    ] as const) {
      await app.press('Enter', { shiftKey })
      expect(said()).toBe(now)
    }
  })

  it('says which match it is at only while the active cell is there', async () => {
    const { app, find, type, active, count } = await start()
    const click = async (row: number): Promise<void> => {
      app.one(`.grid-row[data-row="${row}"] .grid-cell`).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, buttons: 1 }))
      window.dispatchEvent(new MouseEvent('mouseup'))
      await settle()
    }
    await find()
    await type('1')
    await app.press('Enter')
    expect([active(), count()]).toEqual(['21', '2 of 3'])
    await click(3)
    expect([active(), count()]).toEqual(['14', '3 matches'])
    expect(app.host.querySelector('.find-where')).toBeNull()
    await app.press('F3', { shiftKey: true })
    expect([active(), count()]).toEqual(['21', '2 of 3'])
  })

  it('goes with the results it was opened on, and leaves the keyboard in the pane', async () => {
    const { app, find, box, grid } = await start()
    await find()
    await app.result([[5]])
    expect(box()).toBeNull()
    expect(grid.isConnected).toBe(false)
    expect(document.activeElement).toBe(app.one('.grid'))
    await find()
    await app.click([...app.host.querySelectorAll('.pane-tab')].find((each) => each.textContent === 'Messages')!)
    await app.click([...app.host.querySelectorAll('.pane-tab')].find((each) => each.textContent === 'Results')!)
    expect(box()).toBeNull()
  })

  it('goes on with the text of its own query window after another one was gone to', async () => {
    const { app, find, box, type, active } = await start()
    const first = app.active()
    await find()
    await type('1')
    await app.press('Escape')
    await app.command('newQuery')
    const second = app.active()
    await app.result([[14], [5]])
    app.one('.grid').focus()
    // Nothing was looked for in this one yet.
    expect(await app.press('F3')).toBe(true)
    await find()
    await type('5')
    await app.goTo(first)
    app.one('.grid').focus()
    expect(await app.press('F3')).toBe(false)
    expect([box()!.value, active()]).toEqual(['1', '21'])
    await app.goTo(second)
    app.one('.grid').focus()
    await app.press('F3')
    expect(box()!.value).toBe('5')
  })

  it('is not what Edit > Find opens from anywhere else', async () => {
    const { app, box } = await start()
    await app.click([...app.host.querySelectorAll('.pane-tab')].find((each) => each.textContent === 'Messages')!)
    app.one<HTMLElement>('.pane-tab.is-active').focus()
    await app.command('find')
    expect(box()).toBeNull()
    expect(app.editor.handle.command).toHaveBeenCalledExactlyOnceWith('find')
    await app.click([...app.host.querySelectorAll('.pane-tab')].find((each) => each.textContent === 'Results')!)
    app.one('.grid').focus()
    await app.command('find')
    expect(document.activeElement).toBe(box())
  })
})
