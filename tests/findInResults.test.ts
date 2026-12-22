// @vitest-environment happy-dom
// Find in Results in the page: how it is opened, moved through and closed, with the keyboard.
import { afterEach, describe, expect, it } from 'vitest'
import { settle, startPage, stopPage } from './helpers/page'

afterEach(stopPage)

const start = async () => {
  const app = await startPage()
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

  it('goes on from the grid with F3, and gives it the keyboard back with Escape', async () => {
    const { app, find, box, type, active, grid } = await start()
    // Nothing without the bar.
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

  it('is not what Edit > Find opens from anywhere else', async () => {
    const { app, box } = await start()
    app.one<HTMLElement>('.pane-tab').focus()
    await app.command('find')
    expect(box()).toBeNull()
    expect(app.editor.handle.command).toHaveBeenCalledExactlyOnceWith('find')
    app.one('.grid').focus()
    await app.command('find')
    expect(document.activeElement).toBe(box())
  })
})
