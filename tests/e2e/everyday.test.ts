/** What makes writing and running queries smooth, in the real app: going to an error, the Edit menu, grids and tabs. */
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EDIT_EVENT } from '../../src/renderer/src/keys'
import { closeAndRemove, launchApp, runToEnd, START_OF_SCRIPT, succeeded } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string
let dir: string

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
/** The lines of the script from the top, which is not the order the editor has them in the page in. */
const editorText = async (): Promise<string> => {
  const lines = await page
    .locator('.monaco-editor .view-lines .view-line')
    .evaluateAll((all) => all.map((line) => ({ top: line.getBoundingClientRect().top, text: line.textContent ?? '' })))
  return lines
    .sort((a, b) => a.top - b.top)
    .map(({ text }) => text.replaceAll('\u00a0', ' '))
    .join('\n')
}
const messages = () => page.getByTestId('messages')

async function type(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(sql)
}

async function run(sql: string, outcome = 'Query executed successfully.'): Promise<void> {
  await type(sql)
  await runToEnd(page)
  await status(outcome)
}

/**
 * Picks Undo, Redo or Delete of the Edit menu, as the user's click does, and waits until the page has done it. It gets
 * there through the main process, and a key pressed meanwhile would be ahead of it.
 */
async function editMenu(label: 'Undo' | 'Redo' | 'Delete'): Promise<void> {
  await page.evaluate((event) => {
    const kept = globalThis as { edited?: boolean }
    kept.edited = false
    document.addEventListener(event, () => (kept.edited = true), { once: true })
  }, EDIT_EVENT)
  await app.evaluate(({ Menu, BrowserWindow }, wanted) => {
    const edit = Menu.getApplicationMenu()!.items.find((item) => item.role?.toLowerCase() === 'editmenu')!
    edit.submenu!.items.find((item) => item.label.replace('&', '') === wanted)!.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
  }, label)
  await expect.poll(() => page.evaluate(() => (globalThis as { edited?: boolean }).edited), { message: `the page to do ${label}` }).toBe(true)
}

/** The tabs whose names are cut short, among those that start with `start`. */
async function cutShort(start: string): Promise<string[]> {
  const all = await page.locator('.doc-tab-name').evaluateAll((elements) =>
    elements.map((element) => ({ name: element.textContent ?? '', cut: element.scrollWidth > element.clientWidth }))
  )
  return all.filter(({ name, cut }) => cut && name.startsWith(start)).map(({ name }) => name)
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  // By its full name, as the app shows it: the temporary folder can be a link, or a short name on Windows.
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-everyday-')))
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
})

afterAll(() => closeAndRemove(app, userData, dir))

describe('F5 after a comment was made', () => {
  const cells = (): Promise<string[]> => page.locator('.grid-row .grid-cell').allInnerTexts()
  const succeeded = 'Query executed successfully.'
  /** How many scripts `shows` has run: each shows its own number, so that no result of an earlier one is taken for it. */
  let shown = 0

  /** Runs `sql`, then a query of `value`, and waits until its result is there and the run has ended. */
  async function shows(sql: string, value: string, expected: string): Promise<void> {
    const mark = `${expected} in ${++shown}`
    await type(`${sql}select ${value} || ' in ${shown}' as mark`)
    await page.keyboard.press('F5')
    await expect.poll(cells).toEqual([mark])
    await status(succeeded)
  }
  const makeKept = (): Promise<void> => shows('create or replace table kept as select 1 as i; ', "'made'", 'made')
  const expectKept = (): Promise<void> => shows('', '(select count(*) from kept)', '1')

  /** Presses F5 and waits for what Messages says of a run with no statement in it. A DELETE says how many rows it took. */
  async function runsNothing(): Promise<void> {
    await page.keyboard.press('F5')
    await expect.poll(() => messages().innerText()).toContain('Nothing was executed: there are only comments here.')
    await status('Nothing was executed: there are only comments here.')
    await expectKept()
  }

  it.each([
    ['with the whole script selected', 'ControlOrMeta+A', 'ControlOrMeta+/'],
    ['with the first line selected', 'Shift+End', 'ControlOrMeta+/'],
    ['as a block', 'Shift+End', process.platform === 'linux' ? 'Control+Shift+A' : 'Shift+Alt+A']
  ])('does not run what it is of, %s', async (_how, select, comment) => {
    await makeKept()
    await type('delete from kept;')
    await page.keyboard.press(START_OF_SCRIPT)
    await page.keyboard.press(select)
    await page.keyboard.press(comment)
    await expect.poll(editorText).toMatch(/^(-- delete from kept;|\/\* delete from kept; \*\/)$/)
    await runsNothing()
  })

  it('runs no more than was selected once the comment is taken away', async () => {
    await makeKept()
    await type("delete from kept; select 'only this'")
    for (let i = 0; i < "select 'only this'".length; i++) await page.keyboard.press('Shift+ArrowLeft')
    await page.keyboard.press('ControlOrMeta+/')
    await expect.poll(editorText).toBe("-- delete from kept; select 'only this'")
    await page.keyboard.press('ControlOrMeta+/')
    await expect.poll(editorText).toBe("delete from kept; select 'only this'")
    await page.keyboard.press('F5')
    await expect.poll(cells).toEqual(['only this'])
    await status(succeeded)
    await expectKept()
  })

  /** Makes a comment of a DELETE, and makes it again with Redo. */
  async function redoComment(): Promise<void> {
    await makeKept()
    await type('delete from kept;')
    await page.keyboard.press('Shift+Home')
    await page.keyboard.press('ControlOrMeta+/')
    await expect.poll(editorText).toBe('-- delete from kept;')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(editorText).toBe('delete from kept;')
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+Z' : 'Control+Y')
    await expect.poll(editorText).toBe('-- delete from kept;')
  }

  it('does not run what Redo made a comment again', async () => {
    await redoComment()
    await runsNothing()
  })

  it('does not run it either once another query window was looked at', async () => {
    await redoComment()
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(editorText).toBe('')
    await page.keyboard.press('Control+Shift+Tab')
    await expect.poll(editorText).toBe('-- delete from kept;')
    await runsNothing()
    // The tests after this one count the query windows.
    await page.keyboard.press('Control+Tab')
    await expect.poll(editorText).toBe('')
    await page.keyboard.press('ControlOrMeta+F4')
    await expect.poll(() => page.locator('.doc-tabs [role="tab"]').count()).toBe(1)
    // The editor goes to the window that is left only after its tab is drawn, and the next test types there.
    await expect.poll(editorText).toContain('as mark')
  })
})

describe('an error', () => {
  const failed = 'Query completed with errors.'

  it("is gone to from its line, which is the script's own though only a part was run", async () => {
    await type('-- one\n-- two\nselect *\nfrom nosuch')
    await page.keyboard.press('Shift+ArrowUp')
    await page.keyboard.press('Shift+Home')
    await page.keyboard.press('F5')
    await status(failed)
    expect(await messages().innerText()).toContain('LINE 4: from nosuch')
    // The script has changed since: the line it goes to is still the one that is wrong.
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press(START_OF_SCRIPT)
    await page.keyboard.insertText('-- zero\n')
    await messages().getByRole('link', { name: 'LINE 4' }).click()
    await page.keyboard.insertText('really_')
    await expect.poll(editorText).toBe('-- zero\n-- one\n-- two\nselect *\nfrom really_nosuch')
  })

  it('is gone to with the keyboard and by a double click too, with nothing selected there', async () => {
    await run('select 1;\nselect nope', failed)
    await messages().getByRole('link').focus()
    await page.keyboard.press('Enter')
    await page.keyboard.insertText('a.')
    await expect.poll(editorText).toBe('select 1;\nselect a.nope')
    await run('select 1;\nselect nope', failed)
    await messages().getByText('Binder Error').dblclick({ position: { x: 20, y: 5 } })
    await page.keyboard.insertText('b.')
    await expect.poll(editorText).toBe('select 1;\nselect b.nope')
  })

  it('that names no line is gone to from the line of its statement', async () => {
    await run('create or replace table once(i integer primary key);\ninsert into once values (1);\ninsert into once values (1);\nselect 1', failed)
    await expect.poll(() => messages().innerText()).toContain('Statement starting at line 3:\nConstraint Error')
    await messages().getByRole('link', { name: 'line 3' }).click()
    await page.keyboard.insertText('-- ')
    await expect.poll(editorText).toContain('\n-- insert into once values (1);\nselect 1')
  })

  it('is brought into view after a long script, and left alone once the user has scrolled', async () => {
    await run(`create or replace table many(i integer);\n${'insert into many values (1);\n'.repeat(120)}insert into nosuch values (1)`, failed)
    const body = messages()
    const inView = (): Promise<boolean> =>
      body.evaluate((element) => {
        const box = element.getBoundingClientRect()
        const error = element.querySelector('.message.is-error')!.getBoundingClientRect()
        return error.top >= box.top - 1 && error.bottom <= box.bottom + 1
      })
    await expect.poll(inView).toBe(true)
    expect(await body.evaluate((element) => element.scrollTop)).toBeGreaterThan(500)

    await body.evaluate((element) => void (element.scrollTop = 0))
    await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBe(0)
    await page.getByRole('tab', { name: 'Results' }).click()
    await page.getByRole('tab', { name: 'Messages' }).click()
    expect(await body.evaluate((element) => element.scrollTop)).toBe(0)
  })
})

describe('the Edit menu', () => {
  it('undoes, redoes and deletes in the editor', async () => {
    await type('select 1')
    await page.keyboard.insertText(' as gone')
    await expect.poll(editorText).toBe('select 1 as gone')
    // Delete takes away what is selected, and nothing where nothing is.
    await editMenu('Delete')
    for (let key = 0; key < 8; key++) await page.keyboard.press('Shift+ArrowLeft')
    await editMenu('Delete')
    await expect.poll(editorText).toBe('select 1')
    await editMenu('Undo')
    await expect.poll(editorText).toBe('select 1 as gone')
    await editMenu('Redo')
    await expect.poll(editorText).toBe('select 1')
  })

  it('shows where it has deleted a selection that began out of view', async () => {
    await type(Array.from({ length: 200 }, (_, i) => `select ${i + 1};`).join('\n'))
    await page.keyboard.press(START_OF_SCRIPT)
    for (let line = 0; line < 60; line++) await page.keyboard.press('Shift+ArrowDown')
    await editMenu('Delete')
    await expect.poll(async () => (await editorText()).split('\n')[0]).toBe('select 61;')
  })

  it('does so in the box of Find for what is typed there, and not for the script', async () => {
    await type('select 1')
    await page.keyboard.press('ControlOrMeta+F')
    const box = page.locator('.find-widget textarea').first()
    await box.waitFor()
    await box.fill('')
    await page.keyboard.type('sel')
    await expect.poll(() => box.inputValue()).toBe('sel')
    await editMenu('Undo')
    await expect.poll(() => box.inputValue()).not.toBe('sel')
    await editMenu('Redo')
    await expect.poll(() => box.inputValue()).toBe('sel')
    await editMenu('Delete')
    await page.keyboard.press('ControlOrMeta+A')
    expect(await box.inputValue()).toBe('sel')
    await editMenu('Delete')
    await expect.poll(() => box.inputValue()).toBe('')
    await page.keyboard.press('Escape')
    await expect.poll(editorText).toBe('select 1')
  })
})

describe('several results', () => {
  const slots = (): Promise<number[]> =>
    page.locator('.result-slot').evaluateAll((all) => all.map((slot) => Math.round(slot.getBoundingClientRect().height)))
  const body = (): Promise<{ shown: number; whole: number }> =>
    page.locator('.results-body').evaluate((element) => ({ shown: element.clientHeight, whole: element.scrollHeight }))
  const resize = async (key: 'Home' | 'End'): Promise<void> => {
    await page.getByRole('separator', { name: 'Results height' }).focus()
    await page.keyboard.press(key)
  }

  it('share the room of the pane, a small one taking no more than it needs', async () => {
    // As much room as the window has, which on a small screen is not a lot.
    await resize('End')
    await run('select * from range(1000); select * from range(2)')
    await expect.poll(() => page.locator('.result-slot').count()).toBe(2)
    const [large, small] = await slots()
    expect(small).toBeLessThan(120)
    expect(Math.abs(large - Math.max(90, (await body()).shown - small))).toBeLessThanOrEqual(1)

    await run('select * from range(1000); select * from range(1000)')
    await expect.poll(async () => (await slots())[1]).toBeGreaterThan(small)
    const [first, second] = await slots()
    expect(Math.abs(first - second)).toBeLessThanOrEqual(1)
    expect(Math.abs(first - Math.max(90, (await body()).shown / 2))).toBeLessThanOrEqual(1)
  })

  it('all show their header and some rows, a large one before a small one too', async () => {
    // The height the pane has as the app starts: 300, less the tabs.
    const splitter = page.getByRole('separator', { name: 'Results height' })
    await resize('Home')
    await expect.poll(() => splitter.getAttribute('aria-valuenow')).toBe('60')
    for (let step = 0; step < 24; step++) await page.keyboard.press('ArrowUp')
    await run('select * from range(1000); select count(*) as total, 5 as five from range(1000); select 1 as one')
    await expect.poll(() => page.locator('.result-slot').count()).toBe(3)
    const { shown, whole } = await body()
    expect(whole).toBe(shown)
    const [large, ...small] = await slots()
    expect(large).toBeGreaterThanOrEqual(90)
    expect(small).toEqual([64, 64])
    const bottom = await page.locator('.results-body').evaluate((element) => element.getBoundingClientRect().bottom)
    for (const slot of await page.locator('.result-slot').all()) {
      expect(await slot.locator('.grid-row').first().evaluate((row) => row.getBoundingClientRect().bottom)).toBeLessThan(bottom)
    }
  })

  it('scroll in a pane without room, each with 90 pixels', async () => {
    await run('select * from range(1000); select * from range(1000)')
    await resize('Home')
    await expect.poll(slots).toEqual([90, 90])
    const { shown, whole } = await body()
    expect(whole).toBeGreaterThan(shown)
    for (let step = 0; step < 25; step++) await page.keyboard.press('ArrowUp')
  })
})

describe('query tabs', () => {
  it('show a long name whole while there is room for it', async () => {
    const path = join(dir, 'quarterly-revenue-by-region-and-product-line-2026.sql')
    writeFileSync(path, 'select 1')
    await app.evaluate(({ BrowserWindow }, file) => BrowserWindow.getAllWindows()[0].webContents.send('app:openRecent', file, false), path)
    await expect.poll(() => page.locator('.doc-tab.is-active .doc-tab-name').innerText()).toContain('2026.sql')
    // The tab is drawn before the editor has its text and the keyboard.
    await expect.poll(editorText).toBe('select 1')
    await page.keyboard.insertText('-- ')
    await page.locator('.doc-tab.is-active .is-changed').waitFor()
    expect(await cutShort('quarterly')).toEqual([])
    await page.keyboard.press('ControlOrMeta+S')
    await status(/^Saved .*2026\.sql/)
    await page.locator('.doc-tab.is-active .is-changed').waitFor({ state: 'detached' })
    await page.locator('.doc-tab.is-active .doc-tab-close').click()
    await expect.poll(() => page.locator('.doc-tab').count()).toBe(1)
  })
})

describe('many query tabs', () => {
  it('keep names that can be told apart, and their marks', async () => {
    const path = join(dir, 'a report with quite a long name for a tab, on quarterly revenue in the north.sql')
    writeFileSync(path, 'select 1')
    for (let i = 0; i < 12; i++) await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(() => page.locator('.doc-tab').count()).toBe(13)
    expect(await cutShort('SQLQuery')).toEqual([])
    // The strip scrolls to the one that is showing.
    const strip = page.locator('.doc-tabs')
    await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)

    await app.evaluate(({ BrowserWindow }, file) => BrowserWindow.getAllWindows()[0].webContents.send('app:openRecent', file, false), path)
    const tab = page.locator('.doc-tab.is-active [role="tab"]')
    await expect.poll(() => tab.innerText()).toMatch(/^a report with/)
    await expect.poll(editorText).toBe('select 1')
    await page.keyboard.insertText('-- ')
    await expect.poll(() => tab.innerText()).toMatch(/\*$/)
    // The name is cut short where there is no room for it, and the star after it is not.
    const { name, end } = await tab.evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element.lastChild!)
      const name = element.querySelector('.doc-tab-name')!
      return { name: name.scrollWidth - name.clientWidth, end: element.getBoundingClientRect().right - range.getBoundingClientRect().right }
    })
    expect(name).toBeGreaterThan(0)
    expect(end).toBeGreaterThanOrEqual(0)
    expect(await tab.getAttribute('title')).toBe(`${path}\nUnsaved changes`)
  })

  it('do not scroll by themselves when a query ends', async () => {
    const strip = page.locator('.doc-tabs')
    await type('select sum(hash(range)) from range(300000000)')
    await page.keyboard.press('F5')
    await strip.evaluate((element) => void (element.scrollLeft = 0))
    await succeeded(page)
    expect(await strip.evaluate((element) => element.scrollLeft)).toBe(0)
  })

  it('are all in the list beside the strip, from the mouse and the keyboard', async () => {
    const list = page.getByRole('button', { name: 'Open queries' })
    await list.click()
    const items = page.getByRole('menuitem')
    expect(await items.count()).toBe(14)
    expect(await items.last().innerText()).toMatch(/^a report with.*\*$/)
    expect(await items.last().getAttribute('title')).toMatch(/in the north\.sql$/)
    // It opens at the one that is showing, and a second click closes it.
    expect(await items.last().evaluate((element) => element === document.activeElement)).toBe(true)
    await list.click()
    await expect.poll(() => page.getByRole('menu').count()).toBe(0)
    await list.click()
    await page.keyboard.press('Home')
    await page.keyboard.press('Enter')
    await expect.poll(() => page.locator('.doc-tab.is-active').innerText()).toContain('SQLQuery1.sql')
    // The strip has scrolled to it, and the editor has the keyboard.
    await expect
      .poll(() => page.locator('.doc-tab.is-active').evaluate((element) => element.getBoundingClientRect().left))
      .toBeGreaterThan(200)
    // What is typed is for this window once the editor no longer shows the text of the one before.
    await expect.poll(editorText).not.toContain('sum(hash')
    await type('select 7')
    await expect.poll(editorText).toBe('select 7')
  })
})
