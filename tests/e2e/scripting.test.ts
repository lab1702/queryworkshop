/** Object Explorer's right-click scripts for tables and views, in the real app. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright-core'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const tabCount = (): Promise<number> => page.locator('.doc-tabs [role="tab"]').count()
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ')

async function choose(rowText: string, item: string): Promise<void> {
  await page.locator('.tree-row', { hasText: rowText }).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: item, exact: true }).click()
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'querywright-e2e-'))
  app = await electron.launch({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERYWRIGHT_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.insertText(
    'create table people(id integer, name varchar); insert into people values (1, $$ann$$), (2, $$bob$$); ' +
      'create view adults as select * from people where id > 1;'
  )
  await page.keyboard.press('F5')
  await status('Query executed successfully.')
  await page.locator('.tree-row', { hasText: 'main.people' }).waitFor()
})

afterAll(async () => {
  await app?.close()
  rmSync(userData, { recursive: true, force: true, maxRetries: 5 })
})

describe('right-click scripting', () => {
  it('Select Top 1000 Rows opens a new query window and shows the rows', async () => {
    const before = await tabCount()
    await choose('main.people', 'Select Top 1000 Rows')
    await expect.poll(tabCount).toBe(before + 1)
    await expect.poll(editorText).toContain('SELECT * FROM memory.main.people LIMIT 1000;')
    await status(/Query executed successfully\..*2 rows/s)
  })

  it('Summarize runs SUMMARIZE on the table', async () => {
    await choose('main.people', 'Summarize')
    await expect.poll(editorText).toContain('SUMMARIZE memory.main.people;')
    await page.locator('.grid-hcell-text', { hasText: 'column_name' }).waitFor()
  })

  it('Script as CREATE writes the statement without running it', async () => {
    const before = await tabCount()
    await choose('main.people', 'Script as CREATE')
    await expect.poll(tabCount).toBe(before + 1)
    await expect.poll(editorText).toContain('CREATE TABLE people(')
    // Nothing ran: the new window has no results and the table is still there once.
    expect(await page.locator('.grid').count()).toBe(0)
  })

  it('Script as SELECT, INSERT and DROP write their statements', async () => {
    await choose('main.people', 'Script as SELECT')
    await expect.poll(editorText).toContain('FROM memory.main.people;')
    await choose('main.people', 'Script as INSERT')
    await expect.poll(editorText).toContain('INSERT INTO memory.main.people (id, name)')
    await choose('main.people', 'Script as DROP')
    await expect.poll(editorText).toContain('DROP TABLE memory.main.people;')
    await page.locator('.tree-row', { hasText: 'main.people' }).waitFor()
  })

  it('offers a view everything but INSERT', async () => {
    await page.locator('.tree-row', { hasText: 'main.adults' }).first().click({ button: 'right' })
    const items = await page.getByRole('menuitem').allInnerTexts()
    expect(items).toEqual(['Select Top 1000 Rows', 'Summarize', 'Script as CREATE', 'Script as SELECT', 'Script as DROP'])
    await page.getByRole('menuitem', { name: 'Script as DROP', exact: true }).click()
    await expect.poll(editorText).toContain('DROP VIEW memory.main.adults;')
  })

  it('opens the menu from the keyboard as well', async () => {
    await page.locator('.tree-row', { hasText: 'main.people' }).first().focus()
    await page.keyboard.press('Shift+F10')
    await page.getByRole('menuitem', { name: 'Select Top 1000 Rows', exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByRole('menu').count()).toBe(0)
  })
})
