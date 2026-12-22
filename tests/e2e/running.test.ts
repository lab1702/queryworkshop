/** Running a script in the real app: one statement of it, the list of suggestions, transactions that fail, and what is said of errors. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, END_OF_SCRIPT, launchApp, runToEnd, START_OF_SCRIPT } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const messages = () => page.getByTestId('messages')
const cell = (text: string): Promise<void> => page.locator('.grid-cell', { hasText: text }).first().waitFor()
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ')
const runStatement = (): Promise<void> => runToEnd(page, () => page.keyboard.press('ControlOrMeta+Enter'))

/** Puts a script in the editor, with the cursor at its end, and waits until it is there: `last` is on its last line. */
async function put(sql: string, last: string): Promise<void> {
  await page.locator('.monaco-editor .view-lines').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(sql)
  await expect.poll(editorText).toContain(last)
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
})

afterAll(() => closeAndRemove(app, userData))

describe('Execute Statement', () => {
  it('runs the statement the cursor is in and marks it, with the cursor left where it is', async () => {
    await put("select 'first' as a;\n\nselect\n  'second' as b;\nselect 'third' as c", 'third')
    await page.keyboard.press(START_OF_SCRIPT)
    for (let down = 0; down < 3; down++) await page.keyboard.press('ArrowDown')
    // The mark goes after a moment, which a slow machine may not look in: it is watched for from before the run.
    await page.evaluate(() => {
      const kept = globalThis as { marked?: number }
      kept.marked = 0
      new MutationObserver(() => {
        kept.marked = Math.max(kept.marked!, document.querySelectorAll('.monaco-editor .ran-statement').length)
      }).observe(document.querySelector('.monaco-editor')!, { subtree: true, childList: true, attributes: true })
    })
    await runStatement()
    await cell('second')
    expect(await page.locator('.grid').count()).toBe(1)
    // One mark on each of its two lines.
    await expect.poll(() => page.evaluate(() => (globalThis as { marked?: number }).marked)).toBeGreaterThanOrEqual(2)
    await expect.poll(() => page.locator('.ran-statement').count()).toBe(0)
    await page.keyboard.insertText('/*here*/')
    await expect.poll(editorText).toContain("/*here*/  'second' as b;")
  })

  it("has the script's own line in an error, and runs what is selected as F5 does", async () => {
    await put("select 'fine';\n\nselect *\nfrom nosuch_b", 'nosuch_b')
    await runStatement()
    await expect.poll(() => messages().innerText()).toContain('LINE 4: from nosuch_b')
    await put("select 'fine';\nselect 'whole', 'picked'", 'picked')
    await page.keyboard.press(START_OF_SCRIPT)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Shift+ArrowUp')
    await runStatement()
    await cell('fine')
    expect(await page.locator('.grid-cell', { hasText: 'picked' }).count()).toBe(0)
  })

  it('runs the statement that a semicolon on a line of its own ends, and not the next', async () => {
    await put("select 'kept' as a\n;\nselect 'next' as b\n;", 'next')
    await page.keyboard.press(START_OF_SCRIPT)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('End')
    await runStatement()
    await cell('kept')
    expect(await page.locator('.grid-cell', { hasText: 'next' }).count()).toBe(0)
  })

  it('runs the statement a semicolon stands in front of from the start of that line, and not the one above', async () => {
    await put("select 'above' as a\n\n;with x as (select 'below' as b) select * from x", 'below')
    await page.keyboard.press('Home')
    await runStatement()
    await cell('below')
    expect(await page.locator('.grid-cell', { hasText: 'above' }).count()).toBe(0)
  })

  it('is on the right-click menu under Execute, with its key', async () => {
    await put("select 'by the menu'", 'by the menu')
    await page.locator('.monaco-editor .view-lines').first().click({ button: 'right' })
    const item = page.locator('.monaco-menu .action-item:not(.disabled) .action-menu-item').nth(1)
    await item.waitFor()
    expect(await item.locator('.action-label').innerText()).toBe('Execute Statement')
    expect(await item.locator('.keybinding').innerText()).toMatch(/Enter|⏎|↩/)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowDown')
    await runToEnd(page, () => page.keyboard.press('Enter'))
    await cell('by the menu')
  })

  it('is not run from the box of Find, where the key is for a new line', async () => {
    await put('create table from_the_box(i integer)', 'from_the_box')
    await page.keyboard.press('ControlOrMeta+F')
    const box = page.locator('.find-widget.visible textarea').first()
    await box.waitFor()
    await box.fill('from')
    await box.press('ControlOrMeta+Enter')
    // On macOS that is on Ctrl+Enter, and Cmd+Enter does nothing in this box.
    if (process.platform !== 'darwin') await expect.poll(() => box.inputValue()).toContain('\n')
    await box.press('Escape')
    // Had it been run, the table would be there for the run after it, which waits for one still under way.
    await put("select 'tables: ' || count(*) from duckdb_tables() where table_name = 'from_the_box'", 'duckdb_tables')
    await runToEnd(page)
    await cell('tables: 0')
  })
})

describe('Ctrl+Enter in Find in Results', () => {
  it('runs nothing, and leaves the result and the search as they are', async () => {
    await put("select 'searched' as s", 'searched')
    await runToEnd(page)
    await put('create table from_the_find_bar(i integer)', 'from_the_find_bar')
    await page.locator('.grid-cell', { hasText: 'searched' }).first().click()
    await page.keyboard.press('ControlOrMeta+F')
    const box = page.locator('.find-bar input')
    await box.waitFor()
    await box.fill('sea')
    await box.press('ControlOrMeta+Enter')
    await box.press('Enter')
    await expect.poll(() => page.locator('.find-count').innerText()).toContain('1 of 1')
    expect(await box.inputValue()).toBe('sea')
    await cell('searched')
    await box.press('Escape')
    // Had it been run, the table would be there for the run after it, which waits for one still under way.
    await put("select 'found: ' || count(*) from duckdb_tables() where table_name = 'from_the_find_bar'", 'duckdb_tables')
    await runToEnd(page)
    await cell('found: 0')
  })
})

describe('the list of suggestions', () => {
  it('is closed by F5, so that the next keys are for the script', async () => {
    await put('', '')
    await page.keyboard.type('select 42 as answer ord', { delay: 15 })
    const list = page.locator('.suggest-widget.visible')
    await list.waitFor()
    await runToEnd(page)
    await list.waitFor({ state: 'hidden' })
    await page.keyboard.press('Tab')
    await page.keyboard.insertText('x')
    await expect.poll(editorText).toMatch(/ ord +x$/)
  })
})

describe('an error of a habit from SQL Server', () => {
  it('has a hint, and is shown from its start also when it is taller than the pane', async () => {
    await put("select 'a' + 'b'", "'b'")
    const top = (): Promise<number> =>
      messages().evaluate((pane) => pane.querySelector('.message.is-error')!.getBoundingClientRect().top - pane.getBoundingClientRect().top)
    // The second time the pane is there already, and has the error of the first.
    for (let time = 0; time < 2; time++) {
      await runToEnd(page)
      await messages().locator('.message.is-error').waitFor()
      const { tall, room } = await messages().evaluate((pane) => ({
        tall: pane.querySelector('.message.is-error')!.getBoundingClientRect().height,
        room: pane.clientHeight
      }))
      expect(tall).toBeGreaterThan(room)
      await expect.poll(async () => Math.abs(await top())).toBeLessThan(20)
    }
    expect(await messages().innerText()).toContain('Hint: DuckDB joins text with || and not with +.')
    await messages().getByRole('link', { name: 'LINE 1' }).click()
    await page.keyboard.insertText('/*here*/')
    await expect.poll(editorText).toContain("'a' /*here*/+ 'b'")
  })
})

describe('a transaction', () => {
  it('has an estimated plan refused with the results left, and is said to have failed once it has', async () => {
    await put("begin;\nselect 'kept' as k", 'kept')
    await runToEnd(page)
    await cell('kept')
    await page.locator('.status-item', { hasText: 'Open transaction' }).waitFor()
    await page.keyboard.press('ControlOrMeta+L')
    await status('No plan: this query window has an open transaction.')
    await cell('kept')

    await page.locator('.monaco-editor .view-lines').first().click()
    await put('select * from nosuch_t', 'nosuch_t')
    await runToEnd(page)
    await page.locator('.status-item', { hasText: 'Failed transaction' }).waitFor()
    await expect.poll(() => messages().innerText()).toContain('DuckDB has aborted the transaction')
    await expect.poll(() => messages().innerText()).toMatch(/Total time: [\d.]+ m?s$/)
    await expect.poll(() => page.locator('.status-bar [role="status"]').innerText()).toMatch(/^Query completed with errors\. Catalog Error: .*nosuch_t/)
    await page.keyboard.press(END_OF_SCRIPT)
    await put('rollback', 'rollback')
    await runToEnd(page)
    await page.locator('.status-item', { hasText: 'Failed transaction' }).waitFor({ state: 'detached' })
  })
})
