/** What the status bar of the real app says of a failure and of an open transaction, and F6 between the panes above it. */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, END_OF_SCRIPT, launchApp, runToEnd, succeeded } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string
let dir: string
/** A file with the name of a database that is none, in folders whose names alone are longer than the bar has room for. */
let broken: string

const said = () => page.locator('.status-bar .status-text')
const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const transaction = () => page.locator('.status-bar .status-item', { hasText: 'Open transaction' })

/** Whether what has the keyboard is, or is in, an element that matches. */
const keyboardIn = (selector: string): Promise<boolean> =>
  page.evaluate((within) => document.activeElement?.closest(within) != null, selector)

async function run(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press(END_OF_SCRIPT)
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(sql)
  await runToEnd(page)
  await succeeded(page)
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-bar-')))
  const deep = join(dir, 'Quarterly sales reporting for the northern region', 'Drafts that are not yet final')
  mkdirSync(deep, { recursive: true })
  broken = join(deep, 'broken.duckdb')
  writeFileSync(broken, 'This is a text and not a database, and it is long enough to be looked at as one. '.repeat(100))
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

describe('a file that is not a database, in a folder with a long path', () => {
  /**
   * Lays the page out as wide as in the window the app opens with, 1280 by 800, also on a screen too small for that
   * window, as those of CI are: there the page is made smaller instead, so that it has as many pixels across.
   */
  async function asInTheWindowTheAppOpensWith(): Promise<void> {
    const across = await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.setSize(1280, 800)
      const [width] = window.getSize()
      const [inside] = window.getContentSize()
      // What the window's frame takes is the same at either size.
      const wanted = 1280 - (width - inside)
      window.webContents.setZoomFactor(Math.min(1, inside / wanted))
      return wanted
    })
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeGreaterThanOrEqual(across - 1)
  }

  afterAll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1)))

  it('is said with why, all of it in view, and not with where it is', async () => {
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, broken)
    await page.keyboard.press('ControlOrMeta+O')
    await status('Could not open "broken.duckdb"')
    const text = await said().innerText()
    expect(text).toMatch(/^Could not open "broken\.duckdb": .*not a valid DuckDB database file/)
    expect(text).not.toContain('Quarterly')
    await asInTheWindowTheAppOpensWith()
    const room = await said()
      .locator('button')
      .evaluate((button) => ({ shown: button.clientWidth, needed: button.scrollWidth }))
    expect(room.needed).toBeLessThanOrEqual(room.shown)
  })

  it('has the whole message in a panel over the bar, which Escape closes', async () => {
    await page.locator('.monaco-editor').first().click()
    await said().locator('button').click()
    const panel = page.locator('dialog.notice-detail')
    await panel.waitFor()
    expect(await panel.locator('pre').innerText()).toContain(broken)
    const [over, bar] = await Promise.all([panel.boundingBox(), page.locator('.status-bar').boundingBox()])
    expect(over!.y).toBeGreaterThanOrEqual(0)
    expect(over!.y + over!.height).toBeLessThanOrEqual(bar!.y)
    await page.keyboard.press('ControlOrMeta+A')
    expect(await page.evaluate(() => String(window.getSelection()))).toBe(await panel.locator('pre').innerText())
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'detached' })
    // A click on the bar leaves the keyboard in the editor, and so it is there again.
    expect(await keyboardIn('.monaco-editor')).toBe(true)
  })
})

describe('an open transaction', () => {
  it('is in the status bar and on the tab from BEGIN to ROLLBACK, also after a reload of the page', async () => {
    await run('begin; create table t(a integer);')
    await transaction().waitFor()
    expect(await transaction().getAttribute('title')).toContain('ROLLBACK')
    const tab = page.locator('.doc-tabs [role="tab"][aria-selected="true"]')
    expect(await tab.getAttribute('title')).toContain('Open transaction')
    expect(await tab.locator('.doc-tab-transaction').isVisible()).toBe(true)

    await page.reload()
    await transaction().waitFor()
    await run('rollback;')
    await transaction().waitFor({ state: 'detached' })
    expect(await tab.getAttribute('title')).not.toContain('Open transaction')
  })
})

describe('a status bar with little room', () => {
  /** A database whose name alone is longer than the bar has room for. */
  const LONG = 'quarterly_sales_reporting_for_the_northern_region'

  /** Makes the window this size, and its text this much larger, and waits for the page to be laid out anew. */
  async function view(width: number, height: number, zoom: number): Promise<void> {
    await app.evaluate(
      ({ BrowserWindow }, [w, h, z]) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setSize(w, h)
        window.webContents.setZoomFactor(z)
      },
      [width, height, zoom]
    )
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(width / zoom)
    // That is so already where the page was smaller before, so it is to be as wide as the window has room for as well.
    await expect
      .poll(async () => {
        const inside = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize()[0])
        return Math.abs((await page.evaluate(() => window.innerWidth)) - inside / zoom)
      })
      .toBeLessThanOrEqual(1)
  }

  /** Where the bar's message and its items are, in the bar, and the size of its text. */
  const measured = () =>
    page.locator('.status-bar').evaluate((bar) => {
      const box = bar.getBoundingClientRect()
      const text = bar.querySelector('.status-text')!.getBoundingClientRect()
      const items = [...bar.querySelectorAll<HTMLElement>('.status-item')]
      return {
        em: parseFloat(getComputedStyle(bar).fontSize),
        bar: { left: box.left, right: box.right },
        text: text.width,
        button: bar.querySelector('.status-more')?.getBoundingClientRect().width ?? 0,
        items: items.map((item) => {
          const { left, right } = item.getBoundingClientRect()
          // What can be seen of it: a part that is only read out is taken out of the flow of the text.
          const shown = [...item.childNodes]
            .filter((part) => !(part instanceof HTMLElement) || getComputedStyle(part).position !== 'absolute')
            .map((part) => part.textContent)
            .join('')
          return { left, right, title: item.title, text: item.innerText, shown, cut: item.scrollWidth > item.clientWidth }
        })
      }
    })

  // As the other tests have it, also when this one fails.
  afterAll(() =>
    app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.setSize(1280, 800)
      window.webContents.setZoomFactor(1)
    })
  )

  it('keeps the message and its button in view beside an open transaction, a long database name and a cut-off count', async () => {
    await run(`attach ':memory:' as ${LONG}; use ${LONG};`)
    await page.locator('.status-bar .status-item', { hasText: LONG }).waitFor()
    await run('begin; select * from range(300000);')
    await page.locator('.status-bar .status-item.is-cut-off').waitFor()
    await transaction().waitFor()
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, broken)
    await page.keyboard.press('ControlOrMeta+O')
    await status('Could not open "broken.duckdb"')

    for (const [width, height, zoom] of [
      [720, 400, 1],
      [720, 400, 1.5],
      [720, 400, 2],
      [1280, 800, 2]
    ]) {
      await view(width, height, zoom)
      const at = await measured()
      const where = `${width}x${height} at ${zoom * 100}%`
      // Room for a few words of the message, and the button they are on is as wide.
      expect(at.text, where).toBeGreaterThanOrEqual(8 * at.em)
      expect(at.button, where).toBeGreaterThanOrEqual(8 * at.em)
      // Nothing is past the edge of the bar, and each item says all of itself in its tooltip.
      for (const item of at.items) {
        expect(item.right, `${where}: ${item.text}`).toBeLessThanOrEqual(at.bar.right + 0.5)
        expect(item.title, `${where}: ${item.text}`).toMatch(/\S/)
      }
      expect(at.items.find((item) => item.title.includes(LONG))).toBeDefined()
      // The time and the row count are given way to, not cut off. The count may be the number alone, with the + that
      // says there are more, and has all of itself in its tooltip.
      const timeAndCount = at.items.filter((item) => /^[\d.]+ m?s$|200,000\+/.test(item.text))
      expect(timeAndCount.map((item) => [item.shown, item.cut, item.right <= at.bar.right + 0.5]), where).toEqual([
        [expect.stringMatching(/^[\d.]+ m?s$/), false, true],
        [expect.stringMatching(zoom === 1 ? /^200,000\+ rows$/ : /^200,000\+( rows)?$/), false, true]
      ])
      expect(timeAndCount[1].title, where).toMatch(/^200,000\+ rows \(cut off\)/)
      expect(at.items.find((item) => item.title.includes('transaction'))).toBeDefined()
      expect(await said().getAttribute('title')).toContain('Could not open "broken.duckdb"')
      await said().locator('button').click()
      const panel = page.locator('dialog.notice-detail')
      await panel.waitFor()
      expect(await panel.locator('pre').innerText()).toContain('not a valid DuckDB database file')
      await page.keyboard.press('Escape')
      await panel.waitFor({ state: 'detached' })
    }
    await view(1280, 800, 1)
    await run('rollback;')
    await transaction().waitFor({ state: 'detached' })
  })

  it('says the count of the grid used last only where that cuts off nothing else, and an open transaction is never cut off', async () => {
    const own = page.locator('.status-bar .status-own').first()
    // Two counts of six figures with the most to say of them, and as the last statement one that fails.
    await run('use memory;')
    const script = 'begin; select * from range(200001); select * from range(300000);'
    for (const [state, sql] of [
      ['Open transaction', script],
      ['Failed transaction', `${script} select no_such_column;`]
    ]) {
      await page.locator('.monaco-editor').first().click()
      await page.keyboard.press('ControlOrMeta+A')
      await page.keyboard.insertText(sql)
      await runToEnd(page)
      await page.locator('.status-bar .status-item', { hasText: state }).waitFor()
      await page.getByRole('tab', { name: 'Results' }).click()
      await page.locator('.grid').nth(1).locator('.grid-cell').first().click()
      // Its words are there wherever the bar has no room for them, and are then not shown.
      await expect.poll(() => own.textContent()).toBe('Result 2: 200,000+ rows, ')
      const shown: boolean[] = []
      // The widest is of a much smaller text, so that the bar has room for everything with whatever font and screen.
      for (const [width, zoom] of [[1280, 0.5], [1280, 1], [1200, 1], [1120, 1], [1040, 1], [960, 1], [880, 1], [800, 1], [720, 1]]) {
        await view(width, 800, zoom)
        const isShown = await own.isVisible()
        const { items } = await measured()
        expect(items.find((item) => item.title.startsWith(state))!.cut, `${state}, ${width} at ${zoom * 100}%`).toBe(false)
        shown.push(isShown)
        if (!isShown) continue
        const cut = await page
          .locator('.status-bar')
          .evaluate((bar) => [...bar.querySelectorAll('.status-text, .status-item')].filter((item) => item.scrollWidth > item.clientWidth).map((item) => item.textContent))
        expect(cut, `${state}, ${width} at ${zoom * 100}%`).toEqual([])
      }
      expect([shown[0], shown.at(-1)]).toEqual([true, false])
      await view(1280, 800, 1)
      await run('rollback;')
      await page.locator('.status-bar .status-item.is-transaction').waitFor({ state: 'detached' })
    }
  })

  it('says where the cursor is and how much is selected, but as the first item not where it is narrow', async () => {
    const place = page.locator('.status-bar .status-item.is-place')
    await view(1280, 800, 1)
    await run('select 1 as one;')
    await expect.poll(() => place.innerText()).toBe('Ln 1, Col 17')
    await page.keyboard.press('Enter')
    await page.keyboard.insertText('from')
    await expect.poll(() => place.innerText()).toBe('Ln 2, Col 5')
    // A line break is one character, as in the file or not.
    await page.keyboard.press('ControlOrMeta+A')
    await expect.poll(() => place.innerText()).toBe('Ln 2, Col 5 (21 selected)')
    expect(await place.getAttribute('title')).toContain('Line 2, column 5 (21 selected)')
    // Nothing of it is read out as it changes.
    expect(await place.evaluate((item) => item.closest('[role="status"], [aria-live]'))).toBeNull()
    await place.locator('button').click()
    const box = page.locator('.quick-input-widget input')
    await box.waitFor()
    await expect.poll(() => keyboardIn('.quick-input-widget')).toBe(true)
    await page.keyboard.type('1:8')
    await page.keyboard.press('Enter')
    await expect.poll(() => place.innerText()).toBe('Ln 1, Col 8')
    expect(await keyboardIn('.monaco-editor')).toBe(true)
    await view(720, 400, 1)
    await expect.poll(() => place.isVisible()).toBe(false)
    expect(await page.locator('.status-bar .status-item.is-database').isVisible()).toBe(true)
    await view(1280, 800, 1)
  })

  it('leaves it its room when Object Explorer is made as wide as it goes, and says how wide that is', async () => {
    const splitter = page.getByRole('separator', { name: 'Object Explorer width' })
    const before = Number(await splitter.getAttribute('aria-valuenow'))
    try {
      for (const zoom of [1, 1.5, 2]) {
        await view(720, 400, zoom)
        await splitter.focus()
        await page.keyboard.press('End')
        const drawn = await page.evaluate(() => ({
          explorer: document.querySelector('.explorer-wrap')!.getBoundingClientRect().width,
          column: document.querySelector('.document')!.getBoundingClientRect().width,
          narrowest: parseFloat(getComputedStyle(document.querySelector('.document')!).minWidth)
        }))
        // What a screen reader is told is what is drawn, where the window has room for both panes at their narrowest
        // (at twice the size it has not, and Object Explorer is squeezed), and the query window keeps the room its
        // status bar needs.
        if (drawn.explorer >= 120) {
          // The page measures the room again when the window's size or zoom has changed, which comes a moment later.
          await expect
            .poll(async () => {
              await page.keyboard.press('End')
              const explorer = await page.evaluate(() => document.querySelector('.explorer-wrap')!.getBoundingClientRect().width)
              return Math.abs(Number(await splitter.getAttribute('aria-valuenow')) - explorer) <= 1
            }, { message: `the width said at ${zoom * 100}%` })
            .toBe(true)
        }
        expect([zoom, drawn.column >= drawn.narrowest - 1]).toEqual([zoom, true])
      }
    } finally {
      await view(1280, 800, 1)
      // The page measures the room again a moment after that, and the arrows go no further than it.
      await expect.poll(async () => Number(await splitter.getAttribute('aria-valuemax'))).toBeGreaterThanOrEqual(before)
      await splitter.focus()
      await page.keyboard.press('Home')
      for (let width = Number(await splitter.getAttribute('aria-valuenow')); width < before; width += 10) await page.keyboard.press('ArrowRight')
    }
  })
})

describe('F6', () => {
  it('goes from inside the editor to the grid, Object Explorer and back to the editor, and Shift+F6 the other way', async () => {
    await run('select 1 as a')
    await page.locator('.grid').waitFor()
    await page.locator('.monaco-editor').first().click()
    for (const place of ['.grid', '.explorer-tree', '.monaco-editor']) {
      await page.keyboard.press('F6')
      expect([place, await keyboardIn(place)]).toEqual([place, true])
    }
    for (const place of ['.explorer-tree', '.grid', '.monaco-editor']) {
      await page.keyboard.press('Shift+F6')
      expect([place, await keyboardIn(place)]).toEqual([place, true])
    }
    // The key is not typed, nor does the editor do something of its own with it.
    await page.keyboard.insertText('x')
    await expect.poll(() => page.locator('.monaco-editor .view-lines').first().innerText()).toContain('x')
  })

  it('passes over the results while they are hidden', async () => {
    await page.keyboard.press('ControlOrMeta+R')
    await page.locator('.results-pane').waitFor({ state: 'detached' })
    await page.keyboard.press('F6')
    expect(await keyboardIn('.explorer-tree')).toBe(true)
    await page.keyboard.press('F6')
    expect(await keyboardIn('.monaco-editor')).toBe(true)
    await page.keyboard.press('ControlOrMeta+R')
  })
})
