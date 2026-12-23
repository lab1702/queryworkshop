/** The columns of a grid, which grow and are fitted, Find in Results, and names results are not saved under, in the real app. */
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Locator, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, launchApp, runToEnd, succeeded } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string
let outDir: string

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const grid = (): Locator => page.locator('.grid').first()
const cell = (row: number, column: number): Locator => grid().locator(`.grid-row[data-row="${row}"] .grid-cell[data-column="${column}"]`)
const header = (column: number): Locator => grid().locator(`.grid-hcell[data-column="${column}"]`)
const width = (column: number): Promise<number> => header(column).evaluate((element) => element.getBoundingClientRect().width)
/** Whether all of the text of a cell shows. */
const whole = (what: Locator): Promise<boolean> => what.evaluate((element) => element.scrollWidth <= element.clientWidth)
const active = (): Promise<string | null> => grid().locator('.grid-cell.is-focus').textContent()

async function run(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(sql)
  await runToEnd(page)
  await succeeded(page)
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  outDir = mkdtempSync(join(tmpdir(), 'queryworkshop-out-'))
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
})

afterAll(() => closeAndRemove(app, userData, outDir))

describe('the columns of a grid', () => {
  it('are wide enough for what is scrolled into view, and stay as wide', async () => {
    // One long value among the rows, which only its own row coming into view can tell of.
    await run(
      `select x as id, 'C' || x as c, case when x = 12345 then 'a longer note than others' else 'n' end as note from range(20000) t(x)`
    )
    await grid().evaluate((element) => (element.scrollTop = 12_340 * 22))
    await cell(12_345, 0).waitFor()
    await expect.poll(() => whole(cell(12_345, 2))).toBe(true)
    expect([await whole(cell(12_345, 0)), await whole(cell(12_345, 1))]).toEqual([true, true])
    const wide = await width(2)
    await grid().evaluate((element) => (element.scrollTop = 0))
    await cell(0, 2).waitFor()
    expect(await width(2)).toBe(wide)
  })

  it('start wide enough for capitals, Chinese and Japanese, in the values and in the name', async () => {
    await run("select * from (values (1, '東京都', 'AMOUNT', 'MMMMWWWW'), (2, '名古屋市', 'M', 'W')) t(CUSTOMER_COMPANY_NAME, city, UOM, w)")
    await expect.poll(() => header(0).textContent()).toBe('CUSTOMER_COMPANY_NAME')
    expect(await whole(header(0).locator('.grid-hcell-text'))).toBe(true)
    for (const [row, column] of [[0, 1], [1, 1], [0, 2], [0, 3]]) expect(await whole(cell(row, column))).toBe(true)
    // A long one is still cut short.
    await run(`select repeat('WM ', 100) as long`)
    await expect.poll(() => header(0).textContent()).toBe('long')
    expect(await whole(cell(0, 0))).toBe(false)
    expect(await width(0)).toBeLessThan(500)
  })

  it('start and are fitted wide enough for emoji and half-width katakana made up of several characters', async () => {
    const values = ['⚠\ufe0f Late', '❤\ufe0f❤\ufe0f❤\ufe0f', '1\ufe0f\u20e32\ufe0f\u20e33\ufe0f\u20e3', 'ﾄﾞﾌﾞｶﾞﾜ ﾋﾞﾙﾃﾞﾝｸﾞ', '👩🏽\u200d💻🇩🇪👍🏽 ok']
    await run(`select ${values.map((value, at) => `'${value}' as e${at}`).join(', ')}`)
    await expect.poll(() => header(0).textContent()).toBe('e0')
    for (const [column, value] of values.entries()) {
      expect(await cell(0, column).textContent()).toBe(value)
      expect(await whole(cell(0, column)), value).toBe(true)
      const start = await width(column)
      await header(column).locator('.grid-resizer').dblclick()
      // A column that started at the least there is may be fitted to less, and one that was too narrow would have grown.
      expect(await width(column)).toBeLessThanOrEqual(start)
      expect(await whole(cell(0, column)), value).toBe(true)
    }
  })

  it('have the name of a number column over its numbers, clear of the edge that sizes it', async () => {
    await run('select 1000000 as a_much_longer_numeric_column_name, 2 as n')
    await expect.poll(() => header(1).textContent()).toBe('n')
    for (const column of [0, 1]) {
      const at = await header(column).evaluate((element) => {
        const range = document.createRange()
        range.selectNodeContents(element.querySelector('.grid-hcell-text')!)
        return {
          text: range.getBoundingClientRect().right,
          resizer: element.querySelector('.grid-resizer')!.getBoundingClientRect().left
        }
      })
      expect(at.text).toBeLessThanOrEqual(at.resizer)
      const value = await cell(0, column).evaluate((element) => {
        const range = document.createRange()
        range.selectNodeContents(element)
        return range.getBoundingClientRect().right
      })
      expect(Math.abs(at.text - value)).toBeLessThanOrEqual(1.5)
    }
  })

  it('show a value that is cut short as its tooltip, and none for one that is not', async () => {
    await run(`select repeat('long ', 40) as a, 'short' as b`)
    await cell(0, 0).hover()
    await expect.poll(() => cell(0, 0).getAttribute('title')).toBe('long '.repeat(40))
    await cell(0, 1).hover()
    expect(await cell(0, 1).getAttribute('title')).toBeNull()
  })

  it('show the beginning of a long text in Arabic or Hebrew, and leave JSON to be read from the left', async () => {
    await run(`select 'البداية ' || repeat('نص طويل ', 20) || 'النهاية' as ar, 'שלום, עולם!' as he, '["שלום"]'::json as j, 'plain' as p`)
    /** Where the first and the last character of a cell are, from its left edge, and whether the first is in view. */
    const ends = (column: number): Promise<{ first: number; last: number; shown: boolean }> =>
      cell(0, column).evaluate((element) => {
        const text = element.firstChild as Text
        const box = element.getBoundingClientRect()
        const at = (index: number): DOMRect => {
          const range = document.createRange()
          range.setStart(text, index)
          range.setEnd(text, index + 1)
          return range.getBoundingClientRect()
        }
        const first = at(0)
        return { first: first.left - box.left, last: at(text.length - 1).left - box.left, shown: first.left >= box.left && first.right <= box.right }
      })
    const arabic = await ends(0)
    expect(arabic.shown).toBe(true)
    expect(arabic.first).toBeGreaterThan(200)
    // The exclamation mark ends the sentence, on the left, and the text is at the left of its column all the same.
    const hebrew = await ends(1)
    expect(hebrew.first).toBeGreaterThan(hebrew.last)
    expect(hebrew.last).toBeLessThan(12)
    const json = await ends(2)
    expect(json.first).toBeLessThan(json.last)
    expect((await ends(3)).first).toBeLessThan(12)
  })

  it('are fitted by a double click on the edge and from the menu, and keep a width set by hand in the next run', async () => {
    const sql = `select repeat('WM', 24) as a, 'b' as b`
    await run(sql)
    expect(await whole(cell(0, 0))).toBe(false)
    await header(0).locator('.grid-resizer').dblclick()
    await expect.poll(() => whole(cell(0, 0))).toBe(true)
    const fitted = await width(0)

    // Dragged to be narrow, it is so again after a run, and Fit Column makes it whole.
    const edge = (await header(0).locator('.grid-resizer').boundingBox())!
    await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2)
    await page.mouse.down()
    await page.mouse.move(edge.x + edge.width / 2 - 150, edge.y + edge.height / 2, { steps: 3 })
    await page.mouse.up()
    await expect.poll(() => width(0)).toBeLessThan(fitted - 100)
    const narrow = await width(0)
    await run(`${sql} --again`)
    expect(await width(0)).toBe(narrow)
    await header(0).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Fit Column', exact: true }).click()
    await expect.poll(() => width(0)).toBe(fitted)
  })

  it('grow from what they were fitted to when the next run has longer values', async () => {
    await run('select x * 1000003 as fitted_id from range(5) t(x)')
    await header(0).locator('.grid-resizer').dblclick()
    await expect.poll(() => whole(cell(4, 0))).toBe(true)
    const fitted = await width(0)
    await run('select x * 1000003000000 as fitted_id from range(5) t(x)')
    await expect.poll(() => cell(4, 0).textContent()).toBe('4000012000000')
    await expect.poll(() => whole(cell(4, 0))).toBe(true)
    expect(await width(0)).toBeGreaterThan(fitted)
  })

  it('are fitted to values with tabs in them too, however near a tab is to its stop', async () => {
    const columns = Array.from({ length: 24 }, (_, at) => `repeat('i', ${at}) || chr(9) || 'b' || chr(9) || 'c' as t${at}`)
    await run(`select ${columns.join(', ')}`)
    for (let column = 0; column < columns.length; column++) {
      await cell(0, column).click()
      await page.keyboard.press('Alt+Enter')
    }
    /** How much wider each column is than its value, which is drawn apart from it to be measured. */
    const over = (): Promise<number[]> =>
      grid().evaluate((element) =>
        [...element.querySelectorAll<HTMLElement>('.grid-row[data-row="0"] .grid-cell')].map((each) => {
          const range = document.createRange()
          range.selectNodeContents(each)
          return each.clientWidth - 12 - range.getBoundingClientRect().width
        })
      )
    await expect.poll(async () => Math.min(...(await over()))).toBeGreaterThanOrEqual(0)
    expect(Math.max(...(await over()))).toBeLessThan(5)
  })
})

describe('results that were cut off', () => {
  it('each have rows in view in a small window, with the note on one line', async () => {
    const before = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize())
    const resize = (size: number[]): Promise<void> =>
      app.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0].setSize(width, height), size)
    await resize([700, 480])
    try {
      await run('select * from range(200001); select * from range(200001); select 1')
      const notes = page.locator('.result-cut-off')
      await expect.poll(() => notes.count()).toBe(2)
      // The header and two whole rows, with part of a third.
      const least = (): Promise<number> =>
        page.evaluate(() => Math.min(...[...document.querySelectorAll('.result-slot:has(.result-cut-off) .grid')].map((each) => each.clientHeight)))
      await expect.poll(least).toBeGreaterThanOrEqual(24 + 2 * 22)
      const note = await notes.first().evaluate((element) => ({
        cut: element.scrollWidth > element.clientWidth,
        height: element.getBoundingClientRect().height,
        all: element.getAttribute('title') === element.textContent
      }))
      expect(note).toMatchObject({ cut: true, all: true })
      expect(note.height).toBeLessThanOrEqual(25)
    } finally {
      await resize(before)
    }
  })
})

describe('Find in Results', () => {
  const bar = (): Locator => page.locator('.find-bar')
  /** What the bar says to those who see it. */
  const count = (): Promise<string | null> => page.locator('.find-count').evaluate((element) => element.firstChild?.textContent ?? null)

  it('goes from match to match in all the rows, and gives the grid the keyboard back', async () => {
    // Only the rows at the end match, and the name of a column out of view.
    const wide = Array.from({ length: 60 }, (_, at) => `x + ${at} as col_${at}`).join(', ')
    await run(`select x as id, md5(x::varchar) as hash, ${wide}, 'n' || x as needle_name from range(20000) t(x)`)
    await cell(0, 0).click()
    // What is typed right after the key is in the box already.
    await page.keyboard.press('ControlOrMeta+F')
    await page.keyboard.type('N1999')
    await expect.poll(count, { timeout: 30_000 }).toBe('1 of 11')
    expect(await active()).toBe('n1999')
    await page.keyboard.press('Enter')
    await expect.poll(active).toBe('n19990')
    await page.keyboard.press('F3')
    await expect.poll(active).toBe('n19991')
    expect(await count()).toBe('3 of 11')
    await page.keyboard.press('Shift+Enter')
    await expect.poll(active).toBe('n19990')
    // It is in view, whole.
    const shown = await grid().evaluate((element) => {
      const at = element.querySelector('.grid-cell.is-focus')!.getBoundingClientRect()
      const view = element.getBoundingClientRect()
      return at.left >= view.left && at.right <= view.right && at.top >= view.top && at.bottom <= view.bottom
    })
    expect(shown).toBe(true)

    await page.keyboard.press('ControlOrMeta+F')
    await page.keyboard.type('col_41')
    await expect.poll(count, { timeout: 30_000 }).toBe('1 of 1')
    await grid().locator('.grid-hcell.is-selected', { hasText: 'col_41' }).waitFor()

    await page.keyboard.press('Escape')
    await bar().waitFor({ state: 'detached' })
    await page.keyboard.press('ArrowDown')
    await expect.poll(active).toBe('42')
  })

  it('shows and marks a match that is far into a long value', async () => {
    await run(`select i, repeat('abc ', 400) || 'needle' || i as t, repeat('w', 50) as w from range(100) r(i)`)
    await cell(0, 0).click()
    await page.keyboard.press('ControlOrMeta+F')
    await page.keyboard.type('needle5')
    await expect.poll(count, { timeout: 30_000 }).toBe('1 of 11')
    const mark = grid().locator('mark')
    await expect.poll(() => mark.allTextContents()).toEqual(['needle5'])
    const inCell = await mark.evaluate((element) => {
      const [at, box] = [element.getBoundingClientRect(), element.closest('.grid-cell')!.getBoundingClientRect()]
      return at.width > 0 && at.left > box.left && at.right < box.right
    })
    expect(inCell).toBe(true)
    // And so does the viewer, opened from there: in a text, and far into a tree, which is opened as far as there.
    const viewer = page.locator('dialog.value-viewer')
    const marked = (): Promise<{ text: string; inView: boolean } | null> =>
      viewer.evaluate((element) => {
        const [range] = (CSS.highlights.get('value-found') ?? []) as Iterable<Range>
        if (!range) return null
        const [at, body] = [range.getBoundingClientRect(), element.querySelector('.value-viewer-body')!.getBoundingClientRect()]
        return { text: range.toString(), inView: at.top >= body.top && at.bottom <= body.bottom }
      })
    await mark.dblclick()
    await viewer.waitFor()
    await expect.poll(marked).toEqual({ text: 'needle5', inView: true })
    await page.keyboard.press('Escape')
    await viewer.waitFor({ state: 'detached' })
    expect(await page.evaluate(() => CSS.highlights.has('value-found'))).toBe(false)
    await page.keyboard.press('Escape')
    await bar().waitFor({ state: 'detached' })
    await run(`select {a: range(500), b: {c: {d: map(['key'], [['x', 'the needle5']])}}} as deep`)
    await cell(0, 0).click()
    await page.keyboard.press('ControlOrMeta+F')
    await page.keyboard.type('needle5')
    await expect.poll(count, { timeout: 30_000 }).toBe('1 of 1')
    await cell(0, 0).dblclick()
    await viewer.waitFor()
    await expect.poll(marked).toEqual({ text: 'needle5', inView: true })
    await page.keyboard.press('Escape')
    await viewer.waitFor({ state: 'detached' })
    await page.keyboard.press('ControlOrMeta+F')
    await page.keyboard.press('Escape')
    await bar().waitFor({ state: 'detached' })
  })

  it('finds what is far down in a large result, and says which rows it has searched when that was cut off', async () => {
    await run(`select x, case when x = 150000 then 'needle' end as last from range(200001) t(x)`)
    await cell(0, 0).click()
    await page.keyboard.press('ControlOrMeta+F')
    await page.keyboard.type('needle')
    await expect.poll(count, { timeout: 60_000 }).toBe('1 of 1 in the first 200,000 rows')
    await expect.poll(active).toBe('needle')
    await page.keyboard.press('Escape')
    await bar().waitFor({ state: 'detached' })
  })
})

describe('Save Results As with the name of an Excel workbook', () => {
  it('is refused, saying what Excel opens, and writes nothing', async () => {
    await run('select 1 as a')
    const path = join(outDir, 'results.xlsx')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as unknown as typeof dialog.showSaveDialog
    }, path)
    await cell(0, 0).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Save Results As…', exact: true }).click()
    await status('does not write Excel workbooks. Save the results under a name that ends in .csv, which Excel opens.')
    expect(existsSync(path)).toBe(false)
  })
})
