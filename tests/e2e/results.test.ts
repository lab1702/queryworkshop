/** Selecting and copying cells, the value viewer and Save Results As, in the real app. */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Locator, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, expectMenuUnder, launchApp, MENU_KEYS, runToEnd, succeeded } from './app'

const root = resolve(__dirname, '../..')
const eol = process.platform === 'win32' ? '\r\n' : '\n'

let app: ElectronApplication
let page: Page
let userData: string
let outDir: string

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const cell = (row: number, column: number, grid = 0): Locator =>
  page.locator('.grid').nth(grid).locator(`.grid-row[data-row="${row}"] .grid-cell[data-column="${column}"]`)

async function run(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(sql)
  await runToEnd(page)
  await succeeded(page)
}

/** What the app last put on the clipboard. The real clipboard is left alone. */
const copied = (): Promise<string | null> =>
  app.evaluate(() => (globalThis as { copiedText?: string }).copiedText ?? null)

async function expectCopied(text: string): Promise<void> {
  await expect.poll(copied).toBe(text)
  await app.evaluate(() => delete (globalThis as { copiedText?: string }).copiedText)
}

/** How many times the app has put something on the clipboard. */
const copyCount = (): Promise<number> => app.evaluate(() => (globalThis as { copies?: number }).copies ?? 0)

/** Resolves once the page has drawn what the events sent so far led to. */
const drawn = (): Promise<void> =>
  page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))

/** Picks an item of the application menu, as the user's click does. `path` is the labels on the way to it. */
async function appMenu(...path: string[]): Promise<void> {
  await app.evaluate(({ Menu, BrowserWindow }, labels) => {
    let items = Menu.getApplicationMenu()!.items
    let item: (typeof items)[number] | undefined
    for (const label of labels) {
      item = items.find((entry) => entry.label.replace('&', '') === label)
      if (!item) throw new Error(`No menu item ${labels.join(' > ')}`)
      items = item.submenu?.items ?? []
    }
    item!.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
  }, path)
}

/** The next Save dialog "picks" this file. The formats it offered are kept for `offered`. */
async function saveTo(path: string): Promise<void> {
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = (async (_window: unknown, options: { title?: string; filters?: { name: string }[] }) => {
      ;(globalThis as { savedTitle?: string }).savedTitle = options.title
      ;(globalThis as { savedFilters?: string[] }).savedFilters = (options.filters ?? []).map((filter) => filter.name)
      return { canceled: false, filePath }
    }) as unknown as typeof dialog.showSaveDialog
  }, path)
}

const offered = (): Promise<string[]> => app.evaluate(() => (globalThis as { savedFilters?: string[] }).savedFilters ?? [])

async function menu(target: Locator, item: string): Promise<void> {
  await target.click({ button: 'right' })
  await page.getByRole('menuitem', { name: item, exact: true }).click()
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  outDir = mkdtempSync(join(tmpdir(), 'queryworkshop-out-'))
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  await app.evaluate(({ clipboard }) => {
    const state = globalThis as {
      copiedText?: string
      copies?: number
      realWriteText?: (text: string) => void
      realReadText?: () => Promise<string>
    }
    // Kept for the one test that touches the real clipboard, to put back what was on it.
    const { writeText, readText } = clipboard
    state.realWriteText = (text) => void writeText.call(clipboard, text)
    state.realReadText = () => readText.call(clipboard)
    // Read back by the app on Windows, to see that it got there. Kept apart, as a test takes the other away once it has seen it.
    let last = ''
    clipboard.readText = async () => last
    clipboard.writeText = ((text: string) => {
      state.copiedText = last = text
      state.copies = (state.copies ?? 0) + 1
    }) as typeof clipboard.writeText
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
})

afterAll(() => closeAndRemove(app, userData, outDir))

describe('copying from the grid', () => {
  const people = "select * from (values (1, 'ann', null), (2, 'bob', 'x'), (3, 'cy', 'y')) t(id, name, note) order by id"

  beforeAll(async () => {
    await run(people)
  })

  it('copies the clicked cell with Ctrl+C', async () => {
    await cell(0, 1).click()
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('ann')
  })

  it('extends the selection with Shift+click and copies the block', async () => {
    await cell(0, 0).click()
    await cell(1, 1).click({ modifiers: ['Shift'] })
    expect(await page.locator('.grid-cell.is-selected').count()).toBe(4)
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(`1\tann${eol}2\tbob`)
  })

  it('copies with the column names on Ctrl+Shift+C', async () => {
    await page.keyboard.press('ControlOrMeta+Shift+C')
    await expectCopied(`id\tname${eol}1\tann${eol}2\tbob`)
  })

  it('selects by dragging', async () => {
    await cell(1, 1).hover()
    await page.mouse.down()
    await cell(2, 2).hover()
    await page.mouse.up()
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(`bob\tx${eol}cy\ty`)
  })

  it('selects columns by dragging along their headers, and adds them with Ctrl', async () => {
    const header = (column: number): Locator => page.locator(`.grid-hcell[data-column="${column}"]`)
    const drag = async (from: number, to: number): Promise<void> => {
      await header(from).hover()
      await page.mouse.down()
      await header(to).hover()
      await page.mouse.up()
    }
    await drag(0, 1)
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(`1\tann${eol}2\tbob${eol}3\tcy`)
    // Backwards as well.
    await drag(2, 1)
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(`ann\tNULL${eol}bob\tx${eol}cy\ty`)
    // With Shift it goes on from where the selection starts.
    await header(0).click()
    await page.keyboard.down('Shift')
    await drag(1, 2)
    await page.keyboard.up('Shift')
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(`1\tann\tNULL${eol}2\tbob\tx${eol}3\tcy\ty`)

    // With Ctrl held the columns dragged over are added to those there are.
    await run('select 1 as a, 2 as b, 3 as c, 4 as d')
    await header(0).click()
    await page.keyboard.down('ControlOrMeta')
    await drag(2, 3)
    await page.keyboard.up('ControlOrMeta')
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('1\t3\t4')
    await run(people)
  })

  it('scrolls sideways when a drag along the headers is held past the edge, and not down', async () => {
    await run(`select ${Array.from({ length: 60 }, (_, at) => `x + ${at} as col_${at}`).join(', ')} from range(500) t(x)`)
    const grid = page.locator('.grid')
    const box = (await grid.boundingBox())!
    const place = (): Promise<number[]> => grid.evaluate((element) => [element.scrollLeft, element.scrollTop])
    await page.locator('.grid-hcell[data-column="1"]').hover()
    await page.mouse.down()
    // Off to the right and below the grid, where a drag over the cells would scroll down too.
    await page.mouse.move(box.x + box.width + 6, box.y + box.height + 6, { steps: 4 })
    await expect.poll(async () => (await place())[0], { timeout: 20_000 }).toBeGreaterThan(300)
    await page.locator('.grid-hcell.is-selected[data-column="12"]').waitFor()
    await page.mouse.up()
    expect((await place())[1]).toBe(0)
    // However far it went, the first columns are drawn again once it is back.
    await grid.evaluate((element) => (element.scrollLeft = 0))
    await page.locator('.grid-hcell[data-column="1"].is-selected').waitFor()
    expect(await page.locator('.grid-hcell[data-column="0"].is-selected').count()).toBe(0)
    await run(people)
  })

  it('still sizes a column by the edge of its header, and selects nothing by that', async () => {
    await cell(1, 1).click()
    const first = page.locator('.grid-hcell[data-column="0"]')
    const width = (): Promise<number> => first.evaluate((element) => element.getBoundingClientRect().width)
    const before = await width()
    const edge = (await first.locator('.grid-resizer').boundingBox())!
    const [x, y] = [edge.x + edge.width / 2, edge.y + edge.height / 2]
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 60, y, { steps: 4 })
    await page.mouse.up()
    await expect.poll(width).toBeCloseTo(before + 60, 0)
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('bob')
    await run(people)
  })

  it('runs the item of the menu that is pointed at on Enter, which is the only one marked', async () => {
    await cell(1, 1).click({ button: 'right' })
    const view = page.getByRole('menuitem', { name: 'View Value', exact: true })
    await view.hover()
    const marked = (): Promise<string[]> =>
      page.getByRole('menuitem').evaluateAll((items) =>
        items.filter((item) => getComputedStyle(item).backgroundColor !== 'rgba(0, 0, 0, 0)').map((item) => item.firstChild!.textContent!)
      )
    await expect.poll(marked).toEqual(['View Value'])
    await page.keyboard.press('ArrowUp')
    await expect.poll(marked).toEqual(['Find in Results…'])
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await page.locator('dialog.value-viewer').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('dialog.value-viewer').waitFor({ state: 'detached' })
  })

  it('scrolls when a drag is held past the edge, and keeps selecting', async () => {
    await run('select x as a, x * 2 as b, x * 3 as c from range(3000) t(x)')
    const grid = page.locator('.grid')
    const box = (await grid.boundingBox())!
    await cell(1, 0).hover()
    await page.mouse.down()
    // Held still below the grid: it scrolls on its own.
    await page.mouse.move(box.x + box.width / 2, box.y + box.height + 12, { steps: 4 })
    await expect.poll(() => grid.evaluate((element) => element.scrollTop), { timeout: 20_000 }).toBeGreaterThan(22 * 60)
    // Back inside, the selection ends on the cell under the pointer.
    await page.mouse.move(box.x + box.width / 2, box.y + box.height - 30, { steps: 2 })
    // The scrolling has stopped: the grid stays where it is for long enough to have moved again.
    await expect
      .poll(async () => {
        const scrollTop = await grid.evaluate((element) => element.scrollTop)
        await page.waitForTimeout(150)
        return (await grid.evaluate((element) => element.scrollTop)) - scrollTop
      })
      .toBe(0)
    await page.mouse.up()
    await page.keyboard.press('ControlOrMeta+C')
    await expect.poll(copied).not.toBeNull()
    const lines = (await copied())!.split(eol)
    const last = lines.length
    expect(last).toBeGreaterThan(60)
    // What is copied is what is marked, which the page may draw a moment after the drag.
    const focusRow = (): Promise<string | undefined> =>
      page.locator('.grid-cell.is-focus').evaluate((element) => element.parentElement!.dataset.row)
    await expect.poll(focusRow).toBe(String(last))
    expect(lines[0].split('\t')[0]).toBe('1')
    expect(lines.at(-1)!.split('\t')[0]).toBe(String(last))
    await app.evaluate(() => delete (globalThis as { copiedText?: string }).copiedText)

    // Dragging back up past the header scrolls to the top again.
    await page.locator('.grid-cell.is-focus').hover()
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2, box.y - 20, { steps: 4 })
    await expect.poll(() => grid.evaluate((element) => element.scrollTop), { timeout: 20_000 }).toBe(0)
    await expect.poll(focusRow).toBe('0')
    await page.mouse.up()
    // Once the button is up, moving the pointer changes nothing.
    await cell(5, 2).hover()
    await drawn()
    expect(await focusRow()).toBe('0')
    await run(people)
  })

  it('selects a column from its header, a row from its number, and everything from the corner', async () => {
    await page.locator('.grid-hcell', { hasText: 'name' }).click()
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(['ann', 'bob', 'cy'].join(eol))

    await page.locator('.grid-rownum', { hasText: /^2$/ }).click()
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('2\tbob\tx')

    await page.locator('.grid-corner').click()
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(`1\tann\tNULL${eol}2\tbob\tx${eol}3\tcy\ty`)
  })

  it('adds rows and columns with Ctrl+click, takes them away again, and copies them in the order of the grid', async () => {
    const number = (row: number): Locator => page.locator(`.grid-row[data-row="${row}"] .grid-rownum`)
    const header = (column: number): Locator => page.locator(`.grid-hcell[data-column="${column}"]`)
    const more = { modifiers: ['ControlOrMeta' as const] }
    await number(2).click()
    await number(0).click(more)
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(`1\tann\tNULL${eol}3\tcy\ty`)
    // A right-click on one of them keeps them all.
    await menu(cell(2, 1), 'Copy with Headers')
    await expectCopied(`id\tname\tnote${eol}1\tann\tNULL${eol}3\tcy\ty`)
    await number(0).click(more)
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('3\tcy\ty')

    await header(2).click()
    await header(0).click(more)
    await page.keyboard.press('ControlOrMeta+Shift+C')
    await expectCopied(`id\tnote${eol}1\tNULL${eol}2\tx${eol}3\ty`)
    expect(await page.locator('.grid-hcell.is-selected').allInnerTexts()).toEqual(['id', 'note'])
    // The arrow keys go on from the one clicked last.
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('2')
  })

  it('extends a column, and everything, from the top with Shift+click', async () => {
    await page.locator('.grid-hcell', { hasText: 'id' }).click()
    await cell(1, 1).click({ modifiers: ['Shift'] })
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(`1\tann${eol}2\tbob`)

    await page.locator('.grid-corner').click()
    await cell(1, 1).click({ modifiers: ['Shift'] })
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(`1\tann${eol}2\tbob`)

    // The arrow keys carry on from the top of a column, not from its end.
    await page.locator('.grid-hcell', { hasText: 'name' }).click()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('bob')
  })

  it('adds the next column with Shift and an arrow key, and stays at the top', async () => {
    await page.locator('.grid-hcell', { hasText: 'id' }).click()
    await page.keyboard.press('Shift+ArrowRight')
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(`1\tann${eol}2\tbob${eol}3\tcy`)
    // The keyboard is on the first row of the column added, not on the last.
    const focus = page.locator('.grid-cell.is-focus')
    expect(await focus.evaluate((element) => element.parentElement!.dataset.row)).toBe('0')
    expect(await focus.getAttribute('data-column')).toBe('1')
    // From there the arrow keys carry on as they do after a click on the header.
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('bob')
  })

  it('copies all of a column picked while rows were still arriving', async () => {
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+A')
    // DuckDB works a small result out in one go, and it is all here before a click can land.
    // With next to no room to keep rows in, it works them out as they are asked for, and
    // the MD5 of a long text for each row makes that take seconds.
    await page.keyboard.insertText(
      "set streaming_buffer_size = '10KB'; select x from range(150000) t(x) where md5(repeat(x::varchar, 5000)) <> ''"
    )
    // Noted by the page as the click lands: asked for afterwards, the run may have ended in between.
    await page.evaluate(() => {
      const note = (event: MouseEvent): void => {
        if (!(event.target as Element).closest('.grid-hcell')) return
        document.removeEventListener('mousedown', note, true)
        ;(globalThis as { atClick?: unknown }).atClick = {
          status: document.querySelector<HTMLElement>('.status-bar .status-text')!.innerText,
          rows: Number(document.querySelector('.grid')!.getAttribute('aria-rowcount'))
        }
      }
      document.addEventListener('mousedown', note, true)
    })
    await page.keyboard.press('F5')
    // A click on a header does nothing until there are rows under it.
    const header = page.locator('.grid-hcell', { hasText: 'x' })
    await header.waitFor()
    await cell(0, 0).waitFor()
    await header.click()
    // Still running at the click, so rows were still arriving when it landed.
    const atClick = await page.evaluate(() => (globalThis as { atClick?: { status: string; rows: number } }).atClick!)
    expect(atClick.status).toBe('Executing query…')
    expect(atClick.rows).toBeLessThan(150001)
    await succeeded(page)
    await page.keyboard.press('ControlOrMeta+C')
    await expect.poll(async () => (await copied())?.split(eol).length).toBe(150000)
    await app.evaluate(() => delete (globalThis as { copiedText?: string }).copiedText)
    await run(
      'reset streaming_buffer_size; ' +
        people
    )
  })

  it('moves and extends the selection with the keyboard', async () => {
    await cell(0, 0).click()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('bob')
    await page.keyboard.press('Shift+ArrowDown')
    await page.keyboard.press('Shift+ArrowRight')
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(`bob\tx${eol}cy\ty`)
    await page.keyboard.press('ControlOrMeta+A')
    expect(await page.locator('.grid-cell.is-selected').count()).toBe(9)
  })

  it('selects the row and the column of the active cell with Shift+Space and Ctrl+Space', async () => {
    await cell(1, 1).click()
    await page.keyboard.press('Shift+Space')
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(`2\tbob\tx`)
    await cell(1, 1).click()
    await page.keyboard.press('Control+Space')
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied(`ann${eol}bob${eol}cy`)
  })

  it('copies from the right-click menu, keeping a selection that was clicked inside', async () => {
    await cell(0, 0).click()
    await cell(1, 1).click({ modifiers: ['Shift'] })
    await menu(cell(1, 0), 'Copy with Headers')
    await expectCopied(`id\tname${eol}1\tann${eol}2\tbob`)
    // A right-click outside the selection moves it to that cell.
    await menu(cell(2, 2), 'Copy')
    await expectCopied('y')
  })

  it.each(MENU_KEYS)('opens the menu at the active cell with %s, for the selection there is', async (key) => {
    await cell(0, 0).click()
    await cell(1, 1).click({ modifiers: ['Shift'] })
    await page.keyboard.press(key)
    await expectMenuUnder(page, cell(1, 1), 0)
    // The menu has the keyboard, on its first item, and View Value is there for the active cell.
    expect(await page.getByRole('menuitem').allInnerTexts()).toEqual([
      'Copy',
      'Copy with Headers',
      'Select All',
      'Find in Results…',
      'View Value',
      'Save Results As…'
    ])
    await page.keyboard.press('Enter')
    await expectCopied(`1\tann${eol}2\tbob`)
    // The grid has the keyboard again.
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('cy')
  })

  it('copies through Edit > Copy as well', async () => {
    await cell(2, 1).click()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.copy())
    await expectCopied('cy')
  })

  it('selects every cell with Edit > Select All, which Edit > Copy then copies', async () => {
    await cell(1, 1).click()
    await appMenu('Edit', 'Select All')
    await expect.poll(() => page.locator('.grid-cell.is-selected').count()).toBe(9)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.copy())
    await expectCopied(`1\tann\tNULL${eol}2\tbob\tx${eol}3\tcy\ty`)
    // The grid still has the keyboard, at the first cell.
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('2')
  })

  it('still copies text from the editor the usual way', async () => {
    await page.locator('.monaco-editor').first().click()
    // The editor uses the real clipboard, so what was on it is put back afterwards.
    const onClipboard = (): Promise<string> =>
      app.evaluate(() => (globalThis as unknown as { realReadText(): Promise<string> }).realReadText())
    const before = await onClipboard()
    const copies = await copyCount()
    // Text that cannot already be on the clipboard, so that finding it there shows the editor copied it.
    const text = `select ${Date.now()} as copied_from_the_editor`
    try {
      await page.keyboard.press('ControlOrMeta+A')
      await page.keyboard.insertText(text)
      await page.keyboard.press('ControlOrMeta+A')
      await page.keyboard.press('ControlOrMeta+C')
      await expect.poll(onClipboard).toBe(text)
      // Nothing may have come through the grid's path. A copy from the grid after it is
      // the only one counted, which shows that the editor's went another way.
      await cell(2, 1).click()
      await page.keyboard.press('ControlOrMeta+C')
      await expectCopied('cy')
      expect(await copyCount()).toBe(copies + 1)
    } finally {
      // Only text can be put back; a clipboard that held none is left as the editor made it.
      if (before !== '') {
        await app.evaluate(
          (_electron, text) => (globalThis as { realWriteText?: (text: string) => void }).realWriteText?.(text),
          before
        )
      }
    }
  })
})

describe('a grid with nothing selected', () => {
  beforeAll(async () => {
    await run("select * from (values (1, 'ann'), (2, 'bob')) t(id, name) order by id")
  })

  it('says so when asked to copy, and leaves the clipboard alone', async () => {
    const copies = await copyCount()
    await page.locator('.grid').focus()
    for (const keys of ['ControlOrMeta+C', 'ControlOrMeta+Shift+C']) {
      await page.keyboard.press(keys)
      await status('Nothing was copied: no cells are selected.')
      expect(await copyCount()).toBe(copies)
      // Takes the note out of the status bar again.
      await run("select * from (values (1, 'ann'), (2, 'bob')) t(id, name) order by id")
      await page.locator('.grid').focus()
    }
  })

  it('has a column selected by a right-click on its header, unless the selection reaches it', async () => {
    const header = page.locator('.grid-hcell', { hasText: 'name' })
    await menu(header, 'Copy with Headers')
    await expectCopied(`name${eol}ann${eol}bob`)
    await cell(1, 0).click()
    await cell(1, 1).click({ modifiers: ['Shift'] })
    await menu(header, 'Copy with Headers')
    await expectCopied(`id\tname${eol}2\tbob`)
    await menu(page.locator('.grid-corner'), 'Copy')
    await expectCopied('2\tbob')
  })
})

describe('a copy that fails', () => {
  it('is said in the status bar, until one gets through', async () => {
    await run("select 'ann' as name")
    // The clipboard refuses, as where the system does; what was there is put back below.
    await app.evaluate(({ clipboard }) => {
      const state = globalThis as unknown as { workingWriteText: typeof clipboard.writeText }
      state.workingWriteText = clipboard.writeText
      clipboard.writeText = () => Promise.reject(new Error('it is held'))
    })
    await cell(0, 0).click()
    await page.keyboard.press('ControlOrMeta+C')
    await status('Nothing was copied: it is held. The clipboard is as it was. Try again.')
    await app.evaluate(({ clipboard }) => {
      clipboard.writeText = (globalThis as unknown as { workingWriteText: typeof clipboard.writeText }).workingWriteText
    })
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('ann')
    await status('Query executed successfully.')
  })
})

describe('the results pane', () => {
  const body = (): Locator => page.locator('.results-body')
  const scrollTop = (locator: Locator): Promise<number> => locator.evaluate((element) => element.scrollTop)
  const pane = (name: string): Locator => page.locator('.pane-tabs').getByRole('tab', { name })

  it('comes back scrolled as it was left, after Messages and after another query', async () => {
    await run(Array.from({ length: 12 }, (_, at) => `select x as x${at} from range(100) t(x);`).join(' '))
    await expect.poll(() => page.locator('.grid').count()).toBe(12)
    await body().evaluate((element) => (element.scrollTop = 900))
    // A grid scrolled inside the pane is not the pane scrolled.
    await page.locator('.grid').nth(4).evaluate((element) => (element.scrollTop = 200))
    await drawn()
    await pane('Messages').click()
    await page.getByTestId('messages').waitFor()
    await pane('Results').click()
    await body().waitFor()
    expect(await scrollTop(body())).toBe(900)
    expect(await scrollTop(page.locator('.grid').nth(4))).toBe(200)

    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(() => page.locator('.grid').count()).toBe(0)
    await page.keyboard.press('Control+Tab')
    await expect.poll(() => page.locator('.grid').count()).toBe(12)
    expect(await scrollTop(body())).toBe(900)

    // A pane that was not scrolled is at its top, wherever the one before it was.
    await run(Array.from({ length: 40 }, (_, at) => `select ${at} as a;`).join(' '))
    await expect.poll(() => page.locator('.grid').count()).toBe(40)
    await body().evaluate((element) => (element.scrollTop = 900))
    await drawn()
    await pane('Messages').click()
    const messages = page.getByTestId('messages')
    await messages.waitFor()
    expect(await scrollTop(messages)).toBe(0)
    expect(await messages.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(100)

    // The next run's results start at the top.
    await run('select 1 as a; select 2 as b;')
    await expect.poll(() => page.locator('.grid').count()).toBe(2)
    expect(await scrollTop(body())).toBe(0)
  })
})

describe('the Messages pane', () => {
  const selected = (): Promise<string> => page.evaluate(() => window.getSelection()?.toString() ?? '')

  it('has all its messages selected by Ctrl+A and by Edit > Select All, and nothing else', async () => {
    await run('select 1 as a; create or replace table messages_t as select 1 as a;')
    await page.locator('.pane-tabs').getByRole('tab', { name: 'Messages' }).click()
    const messages = page.getByTestId('messages')
    for (const selectAll of [() => page.keyboard.press('ControlOrMeta+A'), () => appMenu('Edit', 'Select All')]) {
      await messages.focus()
      await selectAll()
      await expect.poll(selected).toMatch(/^\(1 row\) line 1\s+\(1 row affected\) line 1\s+Total time: [\d.]+ m?s\s*$/)
      await page.evaluate(() => window.getSelection()?.removeAllRanges())
    }
  })
})

describe('the value viewer', () => {
  const sql =
    "select {'name': 'ann', 'tags': ['a', 'b', 'c'], 'home': {'city': 'Oslo'}} as person, " +
    "repeat('x', 3000) as long_text, null as nothing, '{\"k\": [1, 2]}'::json as doc, range(450) as many"
  beforeAll(() => run(sql))

  const dialog = (): Locator => page.locator('dialog.value-viewer')

  it('opens a struct as a tree on double-click', async () => {
    await cell(0, 0).dblclick()
    await dialog().waitFor()
    // The first two levels start open.
    const all = ['person', 'name', 'tags', '1', '2', '3', 'home', 'city']
    expect(await dialog().locator('.value-key').allInnerTexts()).toEqual(all)
    await expect(dialog().innerText()).resolves.toContain('Oslo')
    await dialog().getByRole('button', { name: 'Collapse tags' }).click()
    expect(await dialog().locator('.value-key').allInnerTexts()).toEqual(['person', 'name', 'tags', 'home', 'city'])
    await expect(dialog().innerText()).resolves.toContain('[ 3 items ]')
    await dialog().getByRole('button', { name: 'Expand tags' }).click()
    expect(await dialog().locator('.value-key').allInnerTexts()).toEqual(all)
    await dialog().getByRole('button', { name: 'Copy' }).click()
    await expect
      .poll(async () => JSON.parse((await copied()) ?? 'null') as unknown)
      .toEqual({ name: 'ann', tags: ['a', 'b', 'c'], home: { city: 'Oslo' } })
    await app.evaluate(() => delete (globalThis as { copiedText?: string }).copiedText)
    await page.keyboard.press('Escape')
    await dialog().waitFor({ state: 'detached' })
  })

  it('shows a long text in full, where the cell cuts it off', async () => {
    expect((await cell(0, 1).innerText()).length).toBeLessThan(1100)
    await cell(0, 1).click()
    await page.keyboard.press('Enter')
    await dialog().waitFor()
    expect((await dialog().locator('.value-text').innerText()).length).toBe(3000)
    await dialog().getByRole('button', { name: 'Close' }).click()
    await dialog().waitFor({ state: 'detached' })
    // The grid has the keyboard again.
    await page.keyboard.press('ControlOrMeta+C')
    await expect.poll(async () => (await copied())?.length).toBe(3000)
  })

  it('shows NULL, and a JSON column as a tree', async () => {
    await menu(cell(0, 2), 'View Value')
    await expect(dialog().locator('.value-viewer-body').innerText()).resolves.toBe('NULL')
    await page.keyboard.press('Escape')
    await dialog().waitFor({ state: 'detached' })

    await cell(0, 3).dblclick()
    await dialog().waitFor()
    expect(await dialog().locator('.value-key').allInnerTexts()).toEqual(['doc', 'k', '0', '1'])
    await page.keyboard.press('Escape')
    await dialog().waitFor({ state: 'detached' })
  })

  it('has only the value selected by Ctrl+A and by Edit > Select All, wherever the keyboard is', async () => {
    const selected = (): Promise<string> => page.evaluate(() => window.getSelection()?.toString() ?? '')
    const clear = (): Promise<void> => page.evaluate(() => window.getSelection()?.removeAllRanges())
    await cell(0, 1).dblclick()
    await dialog().waitFor()
    for (const selectAll of [() => page.keyboard.press('ControlOrMeta+A'), () => appMenu('Edit', 'Select All')]) {
      for (const part of [dialog().locator('.value-viewer-body'), dialog().getByRole('button', { name: 'Close' })]) {
        await clear()
        await part.focus()
        await selectAll()
        await expect.poll(selected).toBe('x'.repeat(3000))
      }
    }
    await page.keyboard.press('Escape')
    await dialog().waitFor({ state: 'detached' })
  })

  it('says that a text is empty, and how long one is', async () => {
    await run("select '' as nothing_in_it, '   ' as spaces")
    await cell(0, 0).dblclick()
    await dialog().waitFor()
    expect(await dialog().locator('.value-viewer-body').innerText()).toBe('(empty text)')
    expect(await dialog().locator('.value-viewer-type').innerText()).toBe('VARCHAR, 0 characters')
    // It is not the value: a copy of what is selected has none of it.
    await page.keyboard.press('ControlOrMeta+A')
    await drawn()
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('')
    // The key then copies the value, which is empty, as it does with nothing selected and as the button does.
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('')
    // Edit > Copy.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.copy())
    await expectCopied('')
    await page.keyboard.press('Escape')
    await dialog().waitFor({ state: 'detached' })
    await cell(0, 1).dblclick()
    await dialog().waitFor()
    expect(await dialog().locator('.value-viewer-type').innerText()).toBe('VARCHAR, 3 characters')
    await page.keyboard.press('Escape')
    await dialog().waitFor({ state: 'detached' })
    await run(sql)
  })

  it('views the cell that was right-clicked, not the one the selection ends on', async () => {
    await cell(0, 0).click()
    await cell(0, 2).click({ modifiers: ['Shift'] })
    await menu(cell(0, 0), 'View Value')
    await expect(dialog().locator('.value-viewer-name').innerText()).resolves.toBe('person')
    await page.keyboard.press('Escape')
    await dialog().waitFor({ state: 'detached' })
  })

  it('keeps the app shortcuts away while it is open', async () => {
    await cell(0, 1).dblclick()
    await dialog().waitFor()
    const tabs = await page.locator('.doc-tabs [role="tab"]').count()
    await page.keyboard.press('ControlOrMeta+N')
    await page.keyboard.press('F5')
    await expect(dialog().locator('.value-viewer-name').innerText()).resolves.toBe('long_text')
    await page.keyboard.press('Escape')
    await dialog().waitFor({ state: 'detached' })
    // Escape came after the other keys, so a query window they opened would be here by now.
    expect(await page.locator('.doc-tabs [role="tab"]').count()).toBe(tabs)
  })

  const closed = async (): Promise<void> => {
    await page.keyboard.press('Escape')
    await dialog().waitFor({ state: 'detached' })
  }
  const size = async (): Promise<{ width: number; height: number }> => {
    const { width, height } = (await dialog().boundingBox())!
    return { width: Math.round(width), height: Math.round(height) }
  }

  it('copies the value with the key as with the button, and only a part when a part is selected', async () => {
    const person = '{"name":"ann","tags":["a","b","c"],"home":{"city":"Oslo"}}'
    await cell(0, 0).dblclick()
    await dialog().waitFor()
    const all = async (): Promise<void> => {
      await expect.poll(async () => JSON.stringify(JSON.parse((await copied()) ?? 'null'))).toBe(person)
      await app.evaluate(() => delete (globalThis as { copiedText?: string }).copiedText)
    }
    await page.keyboard.press('ControlOrMeta+C')
    await all()
    // What is closed is in it too.
    await dialog().getByRole('button', { name: 'Collapse tags' }).click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.press('ControlOrMeta+C')
    await all()
    // The browser copies a part, as it is drawn: nothing keeps it from that.
    const kept = await dialog().evaluate((element) => {
      window.getSelection()!.selectAllChildren(element.querySelector('.value-string')!)
      return document.activeElement!.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true }))
    })
    expect(kept).toBe(true)
    await closed()
  })

  it('has room for the name and the row beside a long type', async () => {
    await run(`select {${Array.from({ length: 30 }, (_, i) => `'field_${i}': ${i}`).join(', ')}} as wide`)
    await cell(0, 0).dblclick()
    await dialog().waitFor()
    const row = dialog().locator('.value-viewer-row')
    expect(await dialog().evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0)
    const [box, all] = [(await row.boundingBox())!, (await dialog().boundingBox())!]
    expect(box.x + box.width).toBeLessThanOrEqual(all.x + all.width)
    expect(await dialog().locator('.value-viewer-name').innerText()).toBe('wide')
    expect(await dialog().locator('.value-viewer-type').getAttribute('title')).toContain('"field_29" INTEGER')
    await closed()
    await run(sql)
  })

  it('is sized by its corner, with the pointer and with the keys, and is as large the next time', async () => {
    await cell(0, 1).dblclick()
    await dialog().waitFor()
    const usual = await size()
    const corner = dialog().getByRole('separator', { name: 'Size of the value viewer' })
    const at = (await corner.boundingBox())!
    await page.mouse.move(at.x + 8, at.y + 8)
    await page.mouse.down()
    await page.mouse.move(at.x - 42, at.y - 22)
    await page.mouse.up()
    // It stays in the middle, so it is smaller by as much on the other side.
    const near = (value: number, wanted: number): boolean => Math.abs(value - wanted) <= 3
    await expect.poll(async () => near((await size()).width, usual.width - 100) && near((await size()).height, usual.height - 60)).toBe(true)
    const dragged = await size()
    await corner.press('ArrowRight')
    await expect.poll(async () => near((await size()).width, dragged.width + 40)).toBe(true)
    const keyed = await size()
    await closed()
    await cell(0, 0).dblclick()
    await dialog().waitFor()
    await expect.poll(size).toEqual(keyed)
    await corner.dblclick()
    await expect.poll(size).toEqual(usual)
    await closed()
  })

  it('wraps long lines or not, as it was last asked to, and never those of a plan to begin with', async () => {
    const wrap = dialog().getByRole('checkbox', { name: 'Wrap' })
    const goesOn = (): Promise<boolean> => dialog().locator('.value-viewer-body').evaluate((element) => element.scrollWidth > element.clientWidth)
    await cell(0, 1).dblclick()
    await dialog().waitFor()
    expect([await wrap.isChecked(), await goesOn()]).toEqual([true, false])
    await wrap.uncheck()
    await expect.poll(goesOn).toBe(true)
    await closed()
    await cell(0, 1).dblclick()
    await dialog().waitFor()
    expect(await wrap.isChecked()).toBe(false)
    await wrap.check()
    await closed()
    // A tree has nothing to choose.
    await cell(0, 0).dblclick()
    await dialog().waitFor()
    expect(await wrap.count()).toBe(0)
    await closed()
    await run('explain select 1')
    // Messages shows first, with the plan as it is printed.
    await page.getByRole('tab', { name: 'Results' }).click()
    await cell(0, 1).dblclick()
    await dialog().waitFor()
    expect(await wrap.isChecked()).toBe(false)
    await closed()
    await run(sql)
  })

  it('has each line of a text go the way it is read, and a very long line too, wrapped or not', async () => {
    await run(`select e'שלום, עולם!\\nplain' as lines, repeat('שלום ', 2500) || 'סוף' as from_right, {'a': 'שלום, עולם!', 'b': 'plain'} as both_ways`)
    /** Whether the character at `index` is at the left or the right of what the text is in, give or take the letters that a width of thousands is rounded by. */
    const side = (selector: string, index: number): Promise<string> =>
      dialog().locator(selector).evaluate((element, at) => {
        const range = document.createRange()
        range.setStart(element.firstChild!, at)
        range.setEnd(element.firstChild!, at + 1)
        const [box, letter] = [element.getBoundingClientRect(), range.getBoundingClientRect()]
        return box.right - letter.right < 20 ? 'right' : letter.left - box.left < 20 ? 'left' : 'between'
      }, index)
    await cell(0, 0).dblclick()
    await dialog().waitFor()
    expect([await side('pre', 0), await side('pre', 12)]).toEqual(['right', 'left'])
    await closed()
    await cell(0, 1).dblclick()
    await dialog().waitFor()
    expect(await side('pre', 0)).toBe('right')
    await dialog().getByRole('checkbox', { name: 'Wrap' }).uncheck()
    await expect.poll(() => dialog().locator('.value-viewer-body').evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true)
    expect(await side('pre', 0)).toBe('right')
    await dialog().getByRole('checkbox', { name: 'Wrap' }).check()
    await closed()
    await cell(0, 2).dblclick()
    await dialog().waitFor()
    // The quote it is in is its first character.
    expect([await side('.value-string >> nth=0', 0), await side('.value-string >> nth=1', 0)]).toEqual(['right', 'left'])
    await closed()
    await run(sql)
  })

  it('shows a long list a page at a time', async () => {
    await cell(0, 4).dblclick()
    await dialog().waitFor()
    expect(await dialog().locator('.value-key').count()).toBe(201)
    await dialog().getByRole('button', { name: /^Show 200 more of 250$/ }).click()
    expect(await dialog().locator('.value-key').count()).toBe(401)
    await dialog().getByRole('button', { name: /^Show 50 more of 50$/ }).click()
    expect(await dialog().locator('.value-key').count()).toBe(451)
    await page.keyboard.press('Escape')
    await dialog().waitFor({ state: 'detached' })
  })

  it('keeps the keyboard when the last page takes its button away', async () => {
    await cell(0, 4).dblclick()
    await dialog().getByRole('button', { name: /^Show 200 more of 250$/ }).press('Enter')
    // There is more to show, and the button keeps the keyboard.
    await dialog().getByRole('button', { name: /^Show 50 more of 50$/ }).waitFor()
    await page.keyboard.press('Enter')
    await expect.poll(() => dialog().locator('.value-key').count()).toBe(451)
    const body = dialog().locator('.value-viewer-body')
    expect(await body.evaluate((element) => element === document.activeElement)).toBe(true)
    const before = await body.evaluate((element) => element.scrollTop)
    await page.keyboard.press('PageUp')
    await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBeLessThan(before)
    await page.keyboard.press('Enter')
    await dialog().waitFor({ state: 'detached' })
  })
})

describe('Save Results As', () => {
  it('saves the grid as CSV', async () => {
    await run("select 1 as id, 'a,b' as name, null as nothing, [1, 2] as list union all select 2, '', 'x', []")
    const path = join(outDir, 'out.csv')
    await saveTo(path)
    await menu(cell(0, 0), 'Save Results As…')
    await status('out.csv')
    expect(readFileSync(path, 'utf8')).toBe('\uFEFFid,name,nothing,list\n1,"a,b",,"[1,2]"\n2,"",x,[]\n')
    expect(readdirSync(outDir)).toEqual(['out.csv'])
  })

  it('saves as JSON when the file is named .json, from the File menu too', async () => {
    const path = join(outDir, 'out.json')
    await saveTo(path)
    await appMenu('File', 'Save Results As…')
    await status('out.json')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual([
      { id: 1, name: 'a,b', nothing: null, list: [1, 2] },
      { id: 2, name: '', nothing: 'x', list: [] }
    ])
  })

  it('saves the result that was right-clicked when there are several', async () => {
    await run('select 1 as first_result; select x as second_result from range(12000) t(x);')
    const path = join(outDir, 'second.tsv')
    await saveTo(path)
    await menu(cell(0, 0, 1), 'Save Results As…')
    await status('Saved result 2 of 2 (12,000 rows) to')
    expect(await app.evaluate(() => (globalThis as { savedTitle?: string }).savedTitle)).toBe('Save Results As - result 2 of 2')
    const lines = readFileSync(path, 'utf8').split('\n')
    expect(lines.slice(0, 3)).toEqual(['\uFEFFsecond_result', '0', '1'])
    expect(lines).toHaveLength(12002)
    expect(lines.at(-2)).toBe('11999')
  })

  it('says so and leaves nothing behind when the file cannot be written', async () => {
    // A folder with something in it stands where the file should go: the rows are written, then cannot be put in place.
    const path = join(outDir, 'blocked.csv')
    mkdirSync(path)
    writeFileSync(join(path, 'keep.txt'), 'x')
    await saveTo(path)
    await menu(cell(0, 0), 'Save Results As…')
    await status('Could not save result 1 of 2')
    expect(readdirSync(outDir).filter((name) => name.endsWith('.part'))).toEqual([])
    expect(readdirSync(path)).toEqual(['keep.txt'])
    rmSync(path, { recursive: true })
  })

  it('does nothing when the dialog is cancelled', async () => {
    await app.evaluate(({ dialog }) => {
      dialog.showSaveDialog = async () => {
        ;(globalThis as { saveAsked?: boolean }).saveAsked = true
        return { canceled: true, filePath: '' }
      }
    })
    const before = readdirSync(outDir).sort()
    await menu(cell(0, 0), 'Save Results As…')
    // The dialog was shown and cancelled, and the page has heard of it.
    await expect.poll(() => app.evaluate(() => (globalThis as { saveAsked?: boolean }).saveAsked ?? false)).toBe(true)
    await drawn()
    expect(readdirSync(outDir).sort()).toEqual(before)
  })

  it('saves as Parquet by running the query again, with every row and type', async () => {
    await run("select x as id, x::decimal(10,2) as amount, [x] as list from range(3) t(x)")
    const path = join(outDir, 'out.parquet')
    await saveTo(path)
    await menu(cell(0, 0), 'Save Results As…')
    await status('Ran the query again and saved 3 rows to')
    expect(await offered()).toContain('Parquet')
    expect(readdirSync(outDir).filter((name) => name.includes('.parquet'))).toEqual(['out.parquet'])
    // Read back by DuckDB: the types are those of the query.
    await run(`select typeof(amount) as t, typeof(list) as l, sum(amount)::varchar as total from '${path.replaceAll('\\', '/')}' group by all`)
    expect(await cell(0, 0).innerText()).toBe('DECIMAL(10,2)')
    expect(await cell(0, 1).innerText()).toBe('BIGINT[]')
    expect(await cell(0, 2).innerText()).toBe('3.00')
  })

  it('does not save a result that is not of a query as Parquet, and says why when it is asked for', async () => {
    await run('create or replace table saved_t (a integer); insert into saved_t values (1), (2) returning a')
    const path = join(outDir, 'returning.parquet')
    await saveTo(path)
    await menu(cell(0, 0), 'Save Results As…')
    await status('Only the result of a query can be saved as Parquet')
    // Offered all the same: Windows would add .csv to a name whose own ending is not offered, and save it as CSV.
    expect(await offered()).toContain('Parquet')
    expect(readdirSync(outDir).filter((name) => name.startsWith('returning'))).toEqual([])
  })

  it('says there is nothing to save before any query has run', async () => {
    await page.keyboard.press('ControlOrMeta+N')
    await appMenu('File', 'Save Results As…')
    await status('There are no results to save.')
  })
})
