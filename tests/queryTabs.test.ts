// @vitest-environment happy-dom
// The query tabs in the page: their right-click menu, renaming, moving, the marks of runs that ended unseen, what
// previews are called, and how to begin in an empty window. Dragging is in the end-to-end tests.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { settle, startPage, stopPage } from './helpers/page'
import type { StartedPage } from './helpers/page'

afterEach(stopPage)

type Kept = { id: string; title: string; sql?: string; path?: string; dirty?: boolean }
/** The page with these query windows kept from the last session, the first of them in front. */
const withTabs = (tabs: Kept[], main: NonNullable<Parameters<typeof startPage>[0]>['main'] = {}): Promise<StartedPage> =>
  startPage({
    main,
    stored: {
      'queryworkshop.tabs': JSON.stringify({
        tabs: tabs.map(({ id, title, path, dirty = false }) => ({
          id,
          title,
          database: 'memory',
          file: path === undefined ? null : { path, encoding: 'utf8' },
          dirty
        })),
        activeId: tabs[0].id,
        nextNumber: 9
      }),
      ...Object.fromEntries(tabs.map(({ id, sql = '' }) => [`queryworkshop.sql.${id}`, sql]))
    }
  })
const scratch = (...ids: string[]): Kept[] => ids.map((id) => ({ id, title: `${id}.sql`, sql: `select '${id}'` }))

const titles = (app: StartedPage): string[] => app.tabs().map(({ title }) => title)
const tabOf = (app: StartedPage, id: string): HTMLElement => app.one(`[data-tab-id="${id}"]`)
const items = (app: StartedPage): string[] => [...app.host.querySelectorAll('[role="menuitem"]')].map((each) => each.textContent!)
const openMenu = async (app: StartedPage, id: string): Promise<void> => {
  tabOf(app, id).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  await settle()
}
const choose = async (app: StartedPage, item: string): Promise<void> => {
  await app.click([...app.host.querySelectorAll('[role="menuitem"]')].find((each) => each.textContent === item)!)
}
/** A double-click on the name of a tab, whose second click is on `second` when the first has moved the tab. */
const doubleClick = async (app: StartedPage, id: string, second?: Element): Promise<void> => {
  for (const [detail, target] of [[1, tabOf(app, id)], [2, second ?? tabOf(app, id)]] as const) {
    for (const type of ['mousedown', 'click', ...(detail === 2 ? ['dblclick'] : [])]) {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail }))
    }
    await settle()
  }
}
const closeButton = (app: StartedPage, id: string): Element => tabOf(app, id).parentElement!.querySelector('.doc-tab-close')!
const renameBox = (app: StartedPage): HTMLInputElement | null => app.host.querySelector('.doc-tab-rename')

describe('a click on a query tab', () => {
  it('has the keyboard in the editor, also on the tab in front, but not a tab gone to with the keys', async () => {
    const app = await withTabs(scratch('a', 'b'))
    const inEditor = (): boolean => document.activeElement === app.one('.fake-editor')
    // The press gives it to the tab first, as a browser does.
    tabOf(app, 'a').focus()
    await app.click(tabOf(app, 'a'))
    expect(inEditor()).toBe(true)
    tabOf(app, 'b').focus()
    await app.click(tabOf(app, 'b'))
    expect(app.active()).toBe('b')
    expect(inEditor()).toBe(true)
    tabOf(app, 'b').focus()
    await app.press('Home')
    expect(app.active()).toBe('a')
    expect(document.activeElement).toBe(tabOf(app, 'a'))
    // At the first tab already.
    await app.press('Home')
    expect(document.activeElement).toBe(tabOf(app, 'a'))
  })

  it('with the middle button leaves the keyboard where it is', async () => {
    const app = await withTabs(scratch('a', 'b'))
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 1 })
    tabOf(app, 'b').dispatchEvent(press)
    expect(press.defaultPrevented).toBe(true)
  })
})

describe('the right-click menu of a query tab', () => {
  it('has Rename for a query without a file, and the path and folder of one with a file', async () => {
    const copyText = vi.fn()
    const showInFolder = vi.fn(async () => undefined)
    const path = 'C:\\work\\report.sql'
    const app = await withTabs([...scratch('a'), { id: 'b', title: 'report.sql', path }], { copyText, showInFolder })
    await openMenu(app, 'a')
    expect(items(app)).toEqual(['Save', 'Rename', 'Close', 'Close Others', 'Close All'])
    await app.press('Escape')
    await openMenu(app, 'b')
    expect(items(app)).toEqual(['Save', 'Close', 'Close Others', 'Close All', 'Copy Full Path', 'Open Containing Folder'])
    await choose(app, 'Copy Full Path')
    expect(copyText).toHaveBeenCalledWith(path)
    await openMenu(app, 'b')
    await choose(app, 'Open Containing Folder')
    expect(showInFolder).toHaveBeenCalledWith(path)
    // It is another window's menu, and that window stays where it is.
    expect(app.active()).toBe('a')
  })

  it('opens with the keys for the tab that has the keyboard, and says why a folder could not be opened', async () => {
    const showInFolder = async (): Promise<void> => {
      throw new Error('The folder is not there.')
    }
    const app = await withTabs([{ id: 'a', title: 'a.sql', path: 'C:\\x\\a.sql' }], { showInFolder })
    tabOf(app, 'a').focus()
    await app.press('F10', { shiftKey: true })
    // Nothing else to close.
    expect(items(app)).not.toContain('Close Others')
    await choose(app, 'Open Containing Folder')
    expect(app.notice()).toMatchObject({ text: 'Could not open the folder of "a.sql": The folder is not there.', error: true })
  })
})

describe('a right-click menu', () => {
  const focused = (): string | null => document.activeElement!.textContent
  const byKeys = (app: StartedPage): boolean => app.one('.context-menu').classList.contains('is-by-keys')

  it('has a letter go to the next item that begins with it, round again, which runs nothing', async () => {
    const app = await withTabs(scratch('a', 'b'))
    await openMenu(app, 'a')
    expect(items(app).filter((item) => /^c/i.test(item))).toEqual(['Close', 'Close Others', 'Close All'])
    const heard = vi.fn()
    app.host.addEventListener('keydown', heard)
    for (const [key, item] of [['r', 'Rename'], ['c', 'Close'], ['C', 'Close Others'], ['c', 'Close All'], ['c', 'Close'], ['q', 'Close']]) {
      await app.press(key)
      expect(focused(), key).toBe(item)
    }
    expect(titles(app)).toEqual(['a.sql', 'b.sql'])
    // Not even one that no item begins with is for what is behind the menu.
    expect(heard.mock.calls.filter(([event]) => !(event as KeyboardEvent).defaultPrevented)).toEqual([])
    await app.press('Enter')
    expect(await app.press('r', { ctrlKey: true })).toBe(false)
  })

  it('marks the item that has the keyboard more clearly for the keys than for the mouse', async () => {
    const app = await withTabs(scratch('a', 'b'))
    window.dispatchEvent(new Event('pointerdown'))
    await openMenu(app, 'a')
    expect(byKeys(app)).toBe(false)
    await app.press('ArrowDown')
    expect(byKeys(app)).toBe(true)
    app.host.querySelectorAll('[role="menuitem"]')[2].dispatchEvent(new Event('pointermove', { bubbles: true }))
    await settle()
    expect(byKeys(app)).toBe(false)
    await app.press('Escape')
    // Opened with the keys, it is so from the start.
    tabOf(app, 'a').focus()
    await app.press('F10', { shiftKey: true })
    expect(byKeys(app)).toBe(true)
  })
})

it('the wheel’s button on a tab is not for the browser, which would scroll the strip with it and close nothing', async () => {
  const app = await withTabs(scratch('a', 'b'))
  const left = (on: Element, button: number): boolean =>
    on.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button }))
  expect(left(tabOf(app, 'b'), 1)).toBe(false)
  expect(left(app.one('.doc-tabs'), 1)).toBe(false)
  expect(left(tabOf(app, 'b'), 0)).toBe(true)
  tabOf(app, 'a').focus()
  await app.press('F2')
  // On Linux it pastes there.
  expect(left(renameBox(app)!, 1)).toBe(true)
})

describe('closing several queries', () => {
  it('keeps all of them for Reopen Closed Query, however many, and says so', async () => {
    const ids = Array.from({ length: 30 }, (_each, at) => `q${at}`)
    const app = await withTabs(scratch(...ids))
    await openMenu(app, 'q3')
    await choose(app, 'Close Others')
    await settle()
    expect(titles(app)).toEqual(['q3.sql'])
    expect(app.notice()?.text).toBe('Closed 29 queries. Ctrl+Shift+T brings them back, one at a time.')
    // Another closed after them does not take them with it.
    await app.command('closeQuery')
    for (let each = 0; each < 30; each++) await app.command('reopenQuery')
    expect(new Set(titles(app).filter((title) => title.startsWith('q')))).toEqual(new Set(ids.map((id) => `${id}.sql`)))
  })

  it('asks about each at risk, and stops at the first that is called off', async () => {
    const confirmSave = vi.fn(async (name: string): Promise<'discard' | 'cancel'> => (name === 'c.sql' ? 'cancel' : 'discard'))
    const file = (id: string): Kept => ({ id, title: `${id}.sql`, path: `C:\\${id}.sql`, sql: 'x', dirty: true })
    const app = await withTabs([file('a'), file('b'), file('c'), file('d')], { confirmSave })
    await openMenu(app, 'd')
    await choose(app, 'Close All')
    // The one in front, a, is the last to go, so that no other comes in front meanwhile.
    expect(confirmSave.mock.calls.map(([name]) => name)).toEqual(['b.sql', 'c.sql'])
    expect(titles(app)).toEqual(['a.sql', 'c.sql', 'd.sql'])
    expect(app.active()).toBe('a')
  })

  it('asks by the names the tabs had, also once the other window of that name is gone', async () => {
    const confirmSave = vi.fn(async (_name: string) => 'discard' as const)
    const confirmClose = vi.fn(async (_name: string) => 'close' as const)
    const report = (id: string): Kept => ({ id, title: 'r.sql', path: `C:\\${id}\\r.sql`, sql: 'x', dirty: true })
    const app = await withTabs([...scratch('a'), report('n'), report('s')], { confirmSave, confirmClose })
    await app.goTo('s')
    await app.command('execute')
    await app.goTo('a')
    await openMenu(app, 'a')
    await choose(app, 'Close All')
    await settle()
    expect(confirmSave.mock.calls.map(([name]) => name)).toEqual(['r.sql (n)', 'r.sql (s)'])
    expect(confirmClose.mock.calls.map(([name]) => name)).toEqual(['r.sql (s)'])
  })

  it('has the window in front that is asked about, and then the one again that was', async () => {
    const seen: string[] = []
    let app: StartedPage | undefined
    const confirmSave = async (name: string): Promise<'discard'> => (seen.push(`${name}: ${app!.active()}`), 'discard')
    const file = (id: string): Kept => ({ id, title: `${id}.sql`, path: `C:\\${id}.sql`, sql: 'x', dirty: true })
    app = await withTabs([...scratch('a'), file('b'), file('c')], { confirmSave })
    // With the button on its tab, which does not go to it.
    await app.click(closeButton(app, 'b'))
    expect([app.active(), seen]).toEqual(['a', ['b.sql: b']])
    await openMenu(app, 'a')
    await choose(app, 'Close Others')
    expect([app.active(), seen]).toEqual(['a', ['b.sql: b', 'c.sql: c']])
  })

  it('brings them back in the order they were in, each with its cursor', async () => {
    const app = await withTabs(scratch('a', 'b', 'c', 'd'))
    await app.goTo('b')
    app.editor.views.set('b', { cursor: 3 })
    await openMenu(app, 'c')
    await choose(app, 'Close Others')
    for (let each = 0; each < 3; each++) await app.command('reopenQuery')
    expect(titles(app)).toEqual(['a.sql', 'b.sql', 'c.sql', 'd.sql'])
    expect(app.editor.views.get(app.tabs()[1].id)).toEqual({ cursor: 3 })
  })

  it('leaves an empty query when all are closed', async () => {
    const app = await withTabs(scratch('a', 'b'))
    await openMenu(app, 'a')
    await choose(app, 'Close All')
    expect(titles(app)).toEqual(['SQLQuery9.sql'])
  })
})

describe('renaming a query', () => {
  it('is done in its tab with a double-click, and is kept for the next launch', async () => {
    const app = await withTabs(scratch('a', 'b'))
    await doubleClick(app, 'a')
    const box = renameBox(app)!
    expect(document.activeElement).toBe(box)
    expect(box.value.slice(box.selectionStart!, box.selectionEnd!)).toBe('a')
    box.value = '  monthly load '
    // These are the box's: none goes to another tab or closes this one.
    for (const key of ['ArrowRight', 'Delete', 'Home']) await app.press(key)
    await app.press('Enter')
    expect(titles(app)).toEqual(['monthly load', 'b.sql'])
    expect(document.activeElement?.className).toBe('fake-editor')
    expect(JSON.parse(app.kept.get('queryworkshop.tabs')!).tabs[0].title).toBe('monthly load')
  })

  it('leaves the old name with Escape and with nothing typed, and takes the new one on going elsewhere', async () => {
    const app = await withTabs(scratch('a', 'b'))
    for (const [typed, key] of [['x', 'Escape'], ['  ', 'Enter']]) {
      await doubleClick(app, 'a')
      renameBox(app)!.value = typed
      await app.press(key)
      expect(renameBox(app)).toBeNull()
      expect(titles(app)).toEqual(['a.sql', 'b.sql'])
    }
    await doubleClick(app, 'a')
    renameBox(app)!.value = 'c'
    app.editor.handle.focus()
    await settle()
    expect(titles(app)).toEqual(['c', 'b.sql'])
  })

  it('begins also when the first click has put the close button under the pointer, which closes nothing then', async () => {
    const app = await withTabs([...scratch('a', 'b'), { id: 'c', title: 'c.sql', path: 'C:\\c.sql' }])
    await doubleClick(app, 'b', closeButton(app, 'b'))
    expect(renameBox(app)?.value).toBe('b.sql')
    await app.press('Escape')
    // One on a file is not renamed, nor closed.
    await doubleClick(app, 'c', closeButton(app, 'c'))
    expect(renameBox(app)).toBeNull()
    expect(titles(app)).toEqual(['a.sql', 'b.sql', 'c.sql'])
  })

  it.each(['close button', 'name'])('is of the tab pressed first when the second click is on the %s of another', async (landed) => {
    const app = await withTabs([...scratch('a', 'b', 'c'), { id: 'd', title: 'd.sql', path: 'C:\\d.sql' }])
    const other = (): Element => (landed === 'name' ? tabOf(app, 'c') : closeButton(app, 'c'))
    await doubleClick(app, 'b', other())
    expect(renameBox(app)?.value).toBe('b.sql')
    await app.press('Escape')
    expect(app.active()).toBe('b')
    // One on a file is gone to and not renamed, and nor is the other.
    await doubleClick(app, 'd', other())
    expect(renameBox(app)).toBeNull()
    expect(app.active()).toBe('d')
    expect(titles(app)).toEqual(['a.sql', 'b.sql', 'c.sql', 'd.sql'])
  })

  it('goes to the tab that was pressed also when the button is let go beside it, as the press moved the tabs', async () => {
    const app = await withTabs(scratch('a', 'b', 'c'))
    tabOf(app, 'b').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail: 1 }))
    // The browser gives the click to what holds both the place pressed and the one let go at.
    app.one('.doc-tabs').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    await settle()
    expect(app.active()).toBe('b')
  })

  it('closes no tab with the second click where the first was on neither a name nor a close button', async () => {
    const app = await withTabs(scratch('a', 'b'))
    for (const [detail, target] of [[1, tabOf(app, 'a').parentElement!], [2, closeButton(app, 'b')]] as const) {
      for (const type of ['mousedown', 'click']) target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail }))
      await settle()
    }
    expect(titles(app)).toEqual(['a.sql', 'b.sql'])
  })

  it('does not keep quick clicks on the close buttons from closing one query after the other', async () => {
    const app = await withTabs(scratch('a', 'b', 'c'))
    for (const [id, detail] of [['a', 1], ['b', 2]] as const) {
      const button = closeButton(app, id)
      for (const type of ['mousedown', 'click']) button.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail }))
      await settle()
    }
    expect(titles(app)).toEqual(['c.sql'])
  })

  it('takes the name as it is typed when the query is saved, and the keyboard is in the editor after that', async () => {
    const chooseSavePath = vi.fn(async (_suggested: string) => 'C:\\monthly.sql')
    const writeTextFile = vi.fn(async () => ({ written: true as const, stamp: { mtimeMs: 2, size: 1 } }))
    const app = await withTabs(scratch('a'), { chooseSavePath, writeTextFile })
    await doubleClick(app, 'a')
    renameBox(app)!.value = 'monthly'
    await app.command('saveFile')
    expect(chooseSavePath).toHaveBeenCalledWith('monthly.sql')
    expect(titles(app)).toEqual(['monthly.sql'])
    expect(document.activeElement?.className).toBe('fake-editor')
  })

  it('ends when a save that was under way gives the query a file, with the keyboard in the editor', async () => {
    let choose = (_path: string): void => undefined
    const chooseSavePath = (): Promise<string> => new Promise((resolve) => (choose = resolve))
    const writeTextFile = vi.fn(async () => ({ written: true as const, stamp: { mtimeMs: 2, size: 1 } }))
    const app = await withTabs(scratch('a'), { chooseSavePath, writeTextFile })
    await app.command('saveFile')
    await doubleClick(app, 'a')
    expect(document.activeElement).toBe(renameBox(app))
    choose('C:\\monthly.sql')
    await settle()
    expect(titles(app)).toEqual(['monthly.sql'])
    expect(renameBox(app)).toBeNull()
    expect(document.activeElement?.className).toBe('fake-editor')
  })

  it('begins with F2 too, after which the keyboard is on the tab again', async () => {
    const app = await withTabs(scratch('a', 'b'))
    tabOf(app, 'a').focus()
    await app.press('F2')
    renameBox(app)!.value = 'c'
    await app.press('Enter')
    expect(document.activeElement).toBe(tabOf(app, 'a'))
  })

  it('gives a name that another query has a number, and a new query one that no query has', async () => {
    const app = await withTabs(scratch('a', 'b'))
    const rename = async (id: string, name: string): Promise<void> => {
      tabOf(app, id).focus()
      await app.press('F2')
      renameBox(app)!.value = name
      await app.press('Enter')
    }
    await rename('a', 'work.sql')
    await rename('b', 'work.sql')
    expect(titles(app)).toEqual(['work.sql', 'work (2).sql'])
    // Its own name is not another's.
    await rename('a', 'work.sql')
    expect(titles(app)).toEqual(['work.sql', 'work (2).sql'])
    await rename('a', 'SQLQuery9.sql')
    await app.command('newQuery')
    await app.command('newQuery')
    expect(titles(app)).toEqual(['SQLQuery9.sql', 'work (2).sql', 'SQLQuery10.sql', 'SQLQuery11.sql'])
  })

  it('is not for a query on a file, which has the name of that', async () => {
    const app = await withTabs([{ id: 'a', title: 'a.sql', path: 'C:\\a.sql' }])
    await doubleClick(app, 'a')
    tabOf(app, 'a').focus()
    await app.press('F2')
    expect(renameBox(app)).toBeNull()
  })
})

describe('moving a query tab with the keys', () => {
  it('goes one place at a time, no further than the end, with the keyboard still on it', async () => {
    const app = await withTabs(scratch('a', 'b', 'c'))
    tabOf(app, 'a').focus()
    for (let each = 0; each < 3; each++) await app.press('ArrowRight', { altKey: true })
    expect(titles(app)).toEqual(['b.sql', 'c.sql', 'a.sql'])
    expect(document.activeElement).toBe(tabOf(app, 'a'))
    await app.press('ArrowLeft', { altKey: true })
    expect(titles(app)).toEqual(['b.sql', 'a.sql', 'c.sql'])
    expect(app.active()).toBe('a')
    // Kept for the next launch in this order.
    const kept = JSON.parse(app.kept.get('queryworkshop.tabs')!) as { tabs: { id: string }[] }
    expect(kept.tabs.map(({ id }) => id)).toEqual(['b', 'a', 'c'])
  })
})

describe('a run that ended while another query was in front', () => {
  const mark = (app: StartedPage, id: string): string | null | undefined =>
    tabOf(app, id).querySelector('.doc-tab-ended')?.getAttribute('aria-label')

  it.each([
    ['ok', 'Finished'],
    ['error', 'Finished with errors']
  ] as const)('leaves a mark for %s until the query is gone to', async (status, said) => {
    const app = await withTabs(scratch('a', 'b'))
    await app.command('execute')
    await app.goTo('b')
    await app.end({ status })
    expect(mark(app, 'a')).toBe(said)
    expect(tabOf(app, 'a').title).toBe(`a.sql\n${said}`)
    await app.click(app.one('.doc-tab-list'))
    expect(items(app)).toEqual([`a.sql (${said.toLowerCase()})`, 'b.sql'])
    await app.press('Escape')
    // To a screen reader too, once, and not of what is in front.
    const announced = (): string => app.one('.doc-tabs-announced').textContent!
    expect(app.one('.doc-tabs-announced').getAttribute('role')).toBe('status')
    expect(announced()).toBe(`a.sql: ${said.toLowerCase()}`)
    // Nothing of it is kept for the next launch.
    expect(app.kept.get('queryworkshop.tabs')).not.toContain('unseen')
    await app.goTo('a')
    expect(announced()).toBe('')
    await app.goTo('b')
    expect(mark(app, 'a')).toBeUndefined()
  })

  it('leaves none for the query in front, nor for one that was cancelled', async () => {
    const app = await withTabs(scratch('a', 'b'))
    await app.command('execute')
    await app.end({ status: 'error' })
    expect(mark(app, 'a')).toBeUndefined()
    await app.command('execute')
    await app.goTo('b')
    await app.end({ status: 'cancelled' })
    expect(mark(app, 'a')).toBeUndefined()
  })

  it('is seen when its query comes in front as another closes, and is said of one the engine stopped with', async () => {
    const app = await withTabs(scratch('a', 'b'))
    await app.command('execute')
    await app.goTo('b')
    await app.say({ type: 'fatal', text: 'The database engine stopped.' })
    expect(mark(app, 'a')).toBe('Finished with errors')
    await app.command('closeQuery')
    expect(app.active()).toBe('a')
    expect(mark(app, 'a')).toBeUndefined()
  })
})

describe('the name of a preview', () => {
  it('is that of its data file, told from another of that name by the folder, and from one of the same file by a number', async () => {
    const app = await startPage()
    await app.drop('C:\\x\\orders.csv')
    await app.end()
    expect(titles(app)).toEqual(['SQLQuery1.sql', 'orders.csv'])
    await app.drop('C:\\x\\orders.csv')
    await app.drop('C:\\y\\orders.csv')
    expect(titles(app)).toEqual(['SQLQuery1.sql', 'orders.csv (x)', 'orders.csv (2)', 'orders.csv (y)'])
    // No number is used up by them.
    await app.command('newQuery')
    expect(titles(app).at(-1)).toBe('SQLQuery2.sql')
  })

  it('has a number where no folder tells two apart: for several files, and for one opened again', async () => {
    const app = await startPage()
    await app.drop('C:\\n\\orders.csv', 'C:\\n\\b.csv')
    await app.end()
    await app.drop('C:\\s\\orders.csv', 'C:\\s\\b.csv')
    await app.end()
    expect(titles(app).slice(1)).toEqual(['orders.csv and 1 more', 'orders.csv and 1 more (2)'])
    for (let each = 0; each < 2; each++) {
      await app.drop('C:\\n\\orders.csv')
      await app.end()
    }
    // The second of the two is closed, its name is given to another, and it comes back.
    await app.command('closeQuery')
    await app.drop('C:\\n\\orders.csv')
    await app.end()
    await app.command('reopenQuery')
    // At the place it had.
    expect(titles(app).slice(3)).toEqual(['orders.csv', 'orders.csv (3)', 'orders.csv (2)'])
  })

  it('is not the name of a file it is saved to, nor that of the window once it is saved or renamed', async () => {
    const chooseSavePath = vi.fn(async (_suggested: string) => 'C:\\x\\mine.sql')
    const writeTextFile = vi.fn(async () => ({ written: true as const, stamp: { mtimeMs: 2, size: 1 } }))
    const app = await startPage({ main: { chooseSavePath, writeTextFile } })
    await app.drop('C:\\x\\orders.csv')
    await app.end()
    expect(app.tabs().at(-1)).toMatchObject({ file: null, previewOf: 'C:\\x\\orders.csv' })
    await app.command('saveFile')
    expect(chooseSavePath).toHaveBeenCalledWith('orders.sql')
    expect(writeTextFile).toHaveBeenCalledWith('C:\\x\\mine.sql', expect.anything(), 'utf8', undefined)
    expect(app.tabs().at(-1)).toMatchObject({ title: 'mine.sql' })
    expect(app.tabs().at(-1)).not.toHaveProperty('previewOf')
  })

  it('is there again after closing, without the window being on that file', async () => {
    const readTextFile = vi.fn()
    const app = await startPage({ main: { readTextFile } })
    await app.drop('C:\\x\\orders.csv')
    await app.end()
    await app.command('closeQuery')
    expect(app.notice()?.text).toBe('Closed orders.csv. Ctrl+Shift+T brings it back.')
    await app.command('reopenQuery')
    expect(app.tabs().at(-1)).toMatchObject({ title: 'orders.csv', file: null, previewOf: 'C:\\x\\orders.csv' })
    expect(readTextFile).not.toHaveBeenCalled()
  })
})

it('a file of a kind that is not known gets a query to try', async () => {
  const app = await startPage()
  await app.drop('C:\\x\\app.log')
  expect(app.notice()).toMatchObject({
    text: expect.stringMatching(/^Cannot open "app\.log": .* Click here for a query to try\.$/),
    detail: "C:\\x\\app.log\nTry in a query window: SELECT * FROM read_csv('C:\\x\\app.log');"
  })
})

it('the list of queries says the first line of each and its database', async () => {
  const app = await withTabs([{ id: 'a', title: 'a.sql', sql: '-- note\nselect 1\nfrom t' }, { id: 'b', title: 'b.sql' }])
  await app.click(app.one('.doc-tab-list'))
  const all = [...app.host.querySelectorAll('[role="menuitem"]')]
  expect(all.map((each) => each.getAttribute('aria-description'))).toEqual(['select 1, memory', 'memory'])
  expect([...all[0].querySelectorAll('.context-menu-detail')].map((each) => each.getAttribute('data-text'))).toEqual(['select 1', 'memory'])
})

describe('an empty query that has never run', () => {
  const said = (app: StartedPage): string => app.one('.results-empty').textContent!

  it('says how to begin, with a way to open a file and its key', async () => {
    const chooseFiles = vi.fn(async () => [])
    const app = await startPage({ main: { chooseFiles } })
    expect(said(app)).toMatch(/press F5 .*CSV, Parquet, JSON or database file, drop it on this window or choose Open… \(Ctrl\+O\)/)
    await app.click(app.one('.results-open'))
    expect(chooseFiles).toHaveBeenCalledTimes(1)
  })

  it('says so with the keys of a Mac there', async () => {
    const app = await startPage({ main: { platform: 'darwin' } })
    expect(said(app)).toContain('(⌘O)')
  })

  it('says only how to execute once there is something to, and nothing of beginning after a run', async () => {
    const app = await startPage()
    app.editor.type(app.active(), 'select 1')
    await settle()
    expect(said(app)).toBe('Press F5 to execute the query.')
    app.editor.type(app.active(), '')
    await app.command('execute')
    expect(said(app)).toBe('Executing query…')
    await app.end()
    expect(app.host.querySelector('.results-open')).toBeNull()
  })
})
