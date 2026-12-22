/** Object Explorer's right-click scripts for tables, views and macros, in the real app. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Locator, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, expectMenuUnder, launchApp, MENU_KEYS, runToEnd, succeeded } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const tabCount = (): Promise<number> => page.locator('.doc-tabs [role="tab"]').count()
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ')

/**
 * Passes if the query window in front has not been run. A window is running
 * from the moment it opens if it is run at all, and says how the run went from
 * then on, so this cannot be met by looking too early.
 */
async function neverRan(): Promise<void> {
  await expect.poll(() => page.locator('.status-bar .status-text').innerText()).toBe('Connected.')
}

async function choose(rowText: string, item: string): Promise<void> {
  await page.locator('.tree-row', { hasText: rowText }).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: item, exact: true }).click()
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
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.insertText(
    'create table people(id integer, name varchar); insert into people values (1, $$ann$$), (2, $$bob$$); ' +
      'create view adults as select * from people where id > 1; ' +
      'create macro add_tax(x, rate := 0.2) as x * (1 + rate); create macro first_n(n) as table select * from people limit n;'
  )
  await page.keyboard.press('F5')
  await succeeded(page)
  await page.locator('.tree-row', { hasText: 'main.people' }).waitFor()
})

afterAll(() => closeAndRemove(app, userData))

describe('right-click scripting', () => {
  it('Select Top 1000 Rows opens a new query window and shows the rows', async () => {
    const before = await tabCount()
    await choose('main.people', 'Select Top 1000 Rows')
    await expect.poll(tabCount).toBe(before + 1)
    await expect.poll(editorText).toContain('SELECT * FROM memory.main.people LIMIT 1000;')
    await status(/Query executed successfully\..*2 rows/s)
  })

  it('Summarize runs the query SUMMARIZE runs, written out, on the table', async () => {
    await choose('main.people', 'Summarize')
    // The query is longer than the window shows, and only the lines shown can be read.
    await expect.poll(editorText).toContain('-- What SUMMARIZE gives')
    expect(await editorText()).toContain('SELECT summary.*')
    await page.locator('.grid-hcell-text', { hasText: 'column_name' }).waitFor()
  })

  it('Script as CREATE writes the statement without running it', async () => {
    const before = await tabCount()
    await choose('main.people', 'Script as CREATE')
    await expect.poll(tabCount).toBe(before + 1)
    await expect.poll(editorText).toContain('CREATE TABLE people(')
    // Nothing ran. Run against the table that is there, the statement would fail and
    // leave no results either, so it is the window's state that tells: one that has
    // been run never says Connected again.
    await neverRan()
    expect(await page.locator('.grid').count()).toBe(0)
  })

  it('Script as SELECT, INSERT and DROP write their statements', async () => {
    await choose('main.people', 'Script as SELECT')
    await expect.poll(editorText).toContain('FROM memory.main.people;')
    await neverRan()
    await choose('main.people', 'Script as INSERT')
    await expect.poll(editorText).toContain('INSERT INTO memory.main.people (id, name)')
    await neverRan()
    await choose('main.people', 'Script as DROP')
    await expect.poll(editorText).toContain('DROP TABLE memory.main.people;')
    // The table is in the tree either way at this moment; that the window never ran is what keeps it there.
    await neverRan()
    await page.locator('.tree-row', { hasText: 'main.people' }).waitFor()
  })

  it('offers a view everything but INSERT', async () => {
    await page.locator('.tree-row', { hasText: 'main.adults' }).first().click({ button: 'right' })
    await page.getByRole('menu').waitFor()
    const items = await page.getByRole('menuitem').allInnerTexts()
    expect(items).toEqual([
      'Select Top 1000 Rows',
      'Summarize',
      'Script as CREATE',
      'Script as CREATE OR REPLACE',
      'Script as SELECT',
      'Script as DROP',
      'Copy Name'
    ])
    await page.getByRole('menuitem', { name: 'Script as DROP', exact: true }).click()
    await expect.poll(editorText).toContain('DROP VIEW memory.main.adults;')
    await neverRan()
  })

  it('Script as CREATE OR REPLACE changes a view and a macro that are there', async () => {
    await choose('main.adults', 'Script as CREATE OR REPLACE')
    await expect.poll(editorText).toContain('CREATE OR REPLACE VIEW adults AS')
    await neverRan()
    await runToEnd(page)
    await succeeded(page)
    await choose('main.add_tax', 'Script as CREATE OR REPLACE')
    await expect.poll(editorText).toContain('CREATE OR REPLACE MACRO main.add_tax(x, rate := 0.2) AS (x * (1 + rate));')
    await neverRan()
    await runToEnd(page)
    await succeeded(page)
  })

  it('lists macros under Macros, and writes their scripts without running them', async () => {
    // The folder starts open, as Tables and Views do.
    await page.locator('.tree-row', { hasText: 'Macros' }).first().waitFor()
    await page.locator('.tree-row', { hasText: 'main.first_n' }).first().click({ button: 'right' })
    await page.getByRole('menu').waitFor()
    const items = await page.getByRole('menuitem').allInnerTexts()
    expect(items).toEqual(['Script as CREATE', 'Script as CREATE OR REPLACE', 'Script as SELECT', 'Script as DROP', 'Copy Name'])
    await page.getByRole('menuitem', { name: 'Script as SELECT', exact: true }).click()
    await expect.poll(editorText).toContain('FROM memory.main.first_n(<n>);')
    await neverRan()
    await choose('main.add_tax', 'Script as CREATE')
    await expect.poll(editorText).toContain('CREATE MACRO main.add_tax(x, rate := 0.2) AS (x * (1 + rate));')
    await neverRan()
    await choose('main.add_tax', 'Script as DROP')
    await expect.poll(editorText).toContain('DROP MACRO memory.main.add_tax;')
    await neverRan()
    // Opened, a macro shows how it is called.
    await page.locator('.tree-row', { hasText: 'main.add_tax' }).first().click()
    await page.locator('.tree-row', { hasText: 'add_tax(x, rate)' }).waitFor()
  })

  it.each(MENU_KEYS)('opens the menu from the keyboard as well, with %s', async (key) => {
    const row = page.locator('.tree-row', { hasText: 'main.people' }).first()
    await row.focus()
    await page.keyboard.press(key)
    await page.getByRole('menuitem', { name: 'Select Top 1000 Rows', exact: true }).waitFor()
    await expectMenuUnder(page, row, 24)
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByRole('menu').count()).toBe(0)
  })
})

describe('the keyboard in Object Explorer', () => {
  const row = (text: string): Locator => page.locator('.tree-row', { hasText: text }).first()
  /** The name of the row that has the keyboard, or null when none has. */
  const focused = (): Promise<string | null> =>
    page.evaluate(() => document.activeElement?.closest('.tree-row')?.querySelector('.tree-label')?.textContent ?? null)

  it('goes to the row in place of one that Detach takes away', async () => {
    const file = join(userData, 'one.duckdb').replaceAll('\\', '/')
    await page.keyboard.press('ControlOrMeta+N')
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.insertText(`attach '${file}' as one;`)
    await runToEnd(page)
    await row('one').waitFor()
    await row('one').focus()
    await page.keyboard.press('Shift+F10')
    await page.getByRole('menuitem', { name: 'Detach (Release File)', exact: true }).focus()
    await page.keyboard.press('Enter')
    await status('Detached "one".')
    // It was the last database, so the one before it.
    await expect.poll(focused).toBe('memory')
    await page.keyboard.press('ArrowDown')
    expect(await focused()).toBe('Tables')
  })

  it('goes to the row in place of one that went while its menu was open', async () => {
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText('create table a_table(a integer); create table b_table(b integer);')
    // To its end: F5 runs nothing while a query is running.
    await runToEnd(page)
    await row('main.b_table').waitFor()
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText('drop table a_table;')
    await row('main.a_table').focus()
    await page.keyboard.press('Shift+F10')
    await page.getByRole('menu').waitFor()
    // Not F5, which refreshes Object Explorer from there.
    await runToEnd(page, () => page.keyboard.press('ControlOrMeta+E'))
    await row('main.a_table').waitFor({ state: 'detached' })
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByRole('menu').count()).toBe(0)
    expect(await focused()).toBe('main.b_table')
  })

  it('stays in the editor when a row goes', async () => {
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText('drop table b_table;')
    await runToEnd(page)
    await row('main.b_table').waitFor({ state: 'detached' })
    expect(await page.evaluate(() => document.activeElement?.closest('.monaco-editor') !== null)).toBe(true)
  })
})
