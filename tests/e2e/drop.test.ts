/**
 * Dropping files on the window of the real app. The drops are real browser
 * drag events carrying files on disk, sent through the DevTools protocol.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { CDPSession, ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clickInScript, closeAndRemove, END_OF_SCRIPT, launchApp, runToEnd, succeeded } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let cdp: CDPSession
let userData: string
let dataDir: string

const file = (name: string): string => join(dataDir, name)

async function drag(type: 'dragEnter' | 'dragOver' | 'drop', files: string[], x: number, y: number): Promise<void> {
  await cdp.send('Input.dispatchDragEvent', {
    type,
    x,
    y,
    data: { items: [], files, dragOperationsMask: 1 }
  })
}

/** Drags files to a point in the window and lets go. */
async function dropFiles(files: string[], x = 600, y = 200): Promise<void> {
  await drag('dragEnter', files, x, y)
  await drag('dragOver', files, x, y)
  await drag('drop', files, x, y)
}

/** Puts the cursor in the last line of the script but the empty one, which is not drawn while it is out of view, in a low window. */
async function toLastLine(): Promise<void> {
  await clickInScript(page)
  await page.keyboard.press(END_OF_SCRIPT)
  await page.keyboard.press('ArrowUp')
}

/** Runs the line the cursor is in from CREATE to its end, as the script says. */
async function runCreate(): Promise<void> {
  await page.keyboard.press('Home')
  for (let each = 0; each < '-- '.length; each++) await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Shift+End')
  await page.keyboard.press('F5')
}

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const tabCount = (): Promise<number> => page.locator('.doc-tabs [role="tab"]').count()
const tabTitles = (): Promise<string[]> => page.locator('.doc-tabs [role="tab"]').allInnerTexts()
const activeTitle = (): Promise<string> => page.locator('.doc-tabs [role="tab"][aria-selected="true"]').innerText()
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ')

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  dataDir = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-drop-'))
  writeFileSync(file('people.csv'), 'id,name\n1,ann\n2,bob\n3,cy\n')
  writeFileSync(file('long.csv'), 'id,name\n1,ann\n2,bob\n3,cy,extra\n')
  // More rows than DuckDB looks at for the types of the columns, and then one of another type.
  writeFileSync(file('bare.csv'), `${Array.from({ length: 30_000 }, (_each, at) => `${at + 1},n`).join('\n')}\nA12,last\n`)
  writeFileSync(file('events.jsonl'), '{"kind":"click"}\n{"kind":"view"}\n')
  writeFileSync(file('notes.log'), 'not data')
  writeFileSync(file('report.sql'), 'select 1 as one;\n')
  writeFileSync(file('other.sql'), 'select 3 as three;\n')
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  cdp = await page.context().newCDPSession(page)
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
})

afterAll(() => closeAndRemove(app, userData, dataDir))

describe('dropping files', () => {
  it('shows where the files will land while they are dragged over the window', async () => {
    await drag('dragEnter', [file('people.csv')], 600, 200)
    await drag('dragOver', [file('people.csv')], 600, 200)
    await page.locator('.drop-overlay').waitFor()
    await cdp.send('Input.dispatchDragEvent', {
      type: 'dragCancel',
      x: 600,
      y: 200,
      data: { items: [], files: [file('people.csv')], dragOperationsMask: 1 }
    })
  })

  it('opens a CSV file dropped on the editor in a new query window and shows its rows', async () => {
    const before = await tabCount()
    await dropFiles([file('people.csv')])
    await succeeded(page)
    await page.locator('.drop-overlay').waitFor({ state: 'detached' })
    expect(await tabCount()).toBe(before + 1)
    // The run is sent with the new window, so its result can come before the editor has drawn its text.
    await expect.poll(editorText).toContain('-- people.csv')
    const text = await editorText()
    expect(text).toContain(`SELECT * FROM system.main.read_csv('${file('people.csv')}')`)
    expect(text).toContain('LIMIT 1000;')
    await expect(page.locator('.status-bar').innerText()).resolves.toContain('3 rows')
    await expect.poll(() => page.locator('.grid-hcell-text').allInnerTexts()).toEqual(expect.arrayContaining(['id', 'name']))
  })

  it('says that the first rows of a CSV file were left out, with a query that shows them', async () => {
    await dropFiles([file('long.csv')])
    await status('The first 3 rows of "long.csv" were left out: its rows differ in length.')
    await page.locator('.status-text button').click()
    await page.locator('.notice-detail button', { hasText: 'Open in New Query' }).click()
    await expect.poll(activeTitle).toBe('long.csv (2)')
    await expect.poll(editorText).toMatch(/read_csv\('[^\n]*', null_padding = true\)\nLIMIT/)
    await page.keyboard.press('F5')
    await succeeded(page)
    await page.locator('.status-bar .status-item', { hasText: /^3 rows$/ }).waitFor()
  })

  it('keeps all rows of such a file with the statement under its preview, once it is known that some were left out', async () => {
    await page.locator('.doc-tabs [role="tab"]', { hasText: /^long\.csv$/ }).click()
    await expect.poll(editorText).toMatch(/-- DuckDB left out its first 3 rows/)
    await toLastLine()
    // In quotes while the page has not heard yet which names need them.
    await expect.poll(editorText).toMatch(/CREATE TABLE "?long"? AS/)
    await runCreate()
    await page.locator('.message', { hasText: '(3 rows affected)' }).waitFor()
  })

  it('keeps all rows of a file without names for its columns, in which a text comes among the numbers far down', async () => {
    await dropFiles([file('bare.csv')])
    await expect.poll(activeTitle).toBe('bare.csv')
    await succeeded(page)
    await toLastLine()
    // What the rows behind the preview need is written once they have been gone through.
    await expect.poll(editorText, { timeout: 30_000 }).toMatch(/CREATE TABLE "?bare"? [^\n]*header = false\);/)
    await toLastLine()
    await runCreate()
    await page.locator('.message', { hasText: '(30,001 rows affected)' }).waitFor()
  })

  it('writes one query per file when several are dropped, and reports files it cannot open', async () => {
    const before = await tabCount()
    await dropFiles([file('people.csv'), file('notes.log'), file('events.jsonl')], 120, 300)
    await status(/Cannot open "notes.log"/)
    expect(await tabCount()).toBe(before + 1)
    // The notice comes with the new window, before the editor has drawn its text.
    await expect.poll(editorText).toContain('read_csv(')
    const text = await editorText()
    expect(text).toContain('read_json(')
    expect(text).not.toContain('notes.log')
    await page.locator('.grid').nth(1).waitFor()
    // The grids are there before the run is over, and F5 does nothing in this window until it is.
    await page.locator('.doc-tab-running').waitFor({ state: 'detached' })
  })

  it('opens nothing for a file it does not know', async () => {
    // The drop before this one left the same notice behind. Going to a query window
    // clears it, so that the one waited for below is this drop's own.
    await page.locator('.doc-tabs [role="tab"][aria-selected="true"]').click()
    await page.locator('.status-bar', { hasText: 'Cannot open' }).waitFor({ state: 'detached' })
    const before = await tabCount()
    await dropFiles([file('notes.log')])
    await status(/Cannot open "notes.log"/)
    expect(await tabCount()).toBe(before)
  })

  it('attaches a database file dropped on the window', async () => {
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText(`attach '${file('made.duckdb')}' as made; create table made.main.t(a int); detach made;`)
    await runToEnd(page)
    await status(/Query (executed|completed)/)
    const before = await tabCount()
    await dropFiles([file('made.duckdb')])
    await status('Opened "made".')
    expect(await tabCount()).toBe(before)
    await expect(page.getByLabel('Current database').inputValue()).resolves.toBe('made')
    await page.locator('.tree-row', { hasText: 'main.t' }).waitFor()
  })

  it('puts the preview window in a database dropped together with a data file, and reports one that fails', async () => {
    await page.getByLabel('Current database').selectOption('memory')
    await expect.poll(() => page.getByLabel('Current database').inputValue()).toBe('memory')
    writeFileSync(file('broken.db'), 'not a database')
    const before = await tabCount()
    await dropFiles([file('made.duckdb'), file('broken.db'), file('people.csv')])
    await status(/Could not open "broken.db"/)
    expect(await tabCount()).toBe(before + 1)
    await expect.poll(() => page.getByLabel('Current database').inputValue()).toBe('made')
    // The notice is there as soon as the preview is sent off, before its rows are back.
    await page.locator('.status-bar .status-item', { hasText: /^3 rows$/ }).waitFor()
  })

  it('opens a .sql file dropped on the window in a query window on that file', async () => {
    const before = await tabCount()
    await dropFiles([file('report.sql')])
    await expect.poll(activeTitle).toBe('report.sql')
    expect(await tabCount()).toBe(before + 1)
    await expect.poll(editorText).toContain('select 1 as one;')
    // It is the file that is open, not a copy of its text: Ctrl+S writes back to it.
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press(END_OF_SCRIPT)
    await page.keyboard.insertText('select 2 as two;')
    await expect.poll(activeTitle).toBe('report.sql*')
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(activeTitle).toBe('report.sql')
    expect(readFileSync(file('report.sql'), 'utf8')).toBe('select 1 as one;\nselect 2 as two;')

    // Dropped again, it is gone to rather than opened twice.
    await page.locator('.doc-tabs [role="tab"]').first().click()
    await expect.poll(activeTitle).not.toBe('report.sql')
    await dropFiles([file('report.sql')])
    await expect.poll(activeTitle).toBe('report.sql')
    expect(await tabCount()).toBe(before + 1)
  })

  it('takes a file let go just as it comes over another part of the window', async () => {
    // The browser asks once more as the file is let go. Over an element it had not asked about yet, it
    // asks with a dragenter alone, and there is no drop unless that is answered. The editor drawing
    // itself anew under a pointer held still makes for a new element too.
    writeFileSync(file('moved.sql'), 'select 4 as four;\n')
    const before = await tabCount()
    await drag('dragEnter', [file('moved.sql')], 600, 200)
    await drag('dragOver', [file('moved.sql')], 600, 200)
    await drag('drop', [file('moved.sql')], 100, 300)
    await expect.poll(activeTitle).toBe('moved.sql')
    expect(await tabCount()).toBe(before + 1)
  })

  it('opens the script and previews the data file of one drop', async () => {
    const before = await tabCount()
    await dropFiles([file('other.sql'), file('people.csv')])
    await expect.poll(tabCount).toBe(before + 2)
    // The preview is the window in front, and has run.
    await succeeded(page)
    await expect.poll(editorText).toContain('read_csv(')
    expect(await editorText()).not.toContain('select 3 as three;')
    await expect(page.locator('.status-bar').innerText()).resolves.toContain('3 rows')
    // The script is in a window of its own.
    expect(await tabTitles()).toContain('other.sql')
    await page.locator('.doc-tabs [role="tab"]', { hasText: 'other.sql' }).click()
    await expect.poll(activeTitle).toBe('other.sql')
    await expect.poll(editorText).toContain('select 3 as three;')
  })
})
