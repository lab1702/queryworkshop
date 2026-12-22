/**
 * Files the real app is started with: on its own command line, and on that of
 * a second start while it is running, which hands them over and ends.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import electronPath from 'electron'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, launchApp, succeeded } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string
let dir: string
let second: ChildProcess | undefined

const file = (name: string): string => join(dir, name)
const env = (): Record<string, string> => ({ ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData })
const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const activeTitle = (): Promise<string> => page.locator('.doc-tabs [role="tab"][aria-selected="true"]').innerText()
const tabTitles = (): Promise<string[]> => page.locator('.doc-tabs [role="tab"]').allInnerTexts()
const currentDatabase = (): Promise<string> => page.getByLabel('Current database').inputValue()
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ')

/**
 * Starts the app a second time with a file, by a name relative to the folder it is started in, which is not the one the
 * app is in. It ends once it has handed the file over, and only starting it may take a slow machine a long while.
 */
async function startAgain(name: string): Promise<void> {
  const child = spawn(electronPath as unknown as string, [root, name], { cwd: dir, env: env(), stdio: 'ignore' })
  second = child
  const ended = new Promise<number | null>((done) => child.once('exit', (code) => done(code)))
  expect(await Promise.race([ended, new Promise((done) => setTimeout(() => done('still running'), 30_000))])).toBe(0)
}

/** The files under File > Open Recent, the one opened last first. */
const recent = (): Promise<string[]> =>
  app.evaluate(({ Menu }) => {
    const fileMenu = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'File')!
    const submenu = fileMenu.submenu!.items.find((item) => item.label.replace('&', '') === 'Open Recent')!
    return submenu.submenu!.items
      .filter((item) => item.type === 'normal' && /^&\d {2}/.test(item.label))
      .map((item) => item.label.replace(/^&\d {2}/, ''))
  })

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  // As the app itself resolves them: the temporary folder is often reached through a link or a short name.
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-launch-')))
  writeFileSync(file('report.sql'), 'select count(*) as n from items;\n')
    writeFileSync(file('third.sql'), 'select 3 as third;\n')
  writeFileSync(file('data.csv'), 'a\n1\n')
  writeFileSync(file('notes.log'), 'not data')
  writeFileSync(file('broken.duckdb'), 'This is not a database.\n'.repeat(400))
  const instance = await DuckDBInstance.create(file('shop.duckdb'))
  const connection = await instance.connect()
  await connection.run('create table items(id int); insert into items values (1), (2);')
  connection.closeSync()
  instance.closeSync()

  app = await launchApp({
    // The script before the databases, and a data file among them.
    args: [root, file('report.sql'), file('data.csv'), file('broken.duckdb'), file('shop.duckdb')],
    cwd: root,
    env: env()
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
})

afterAll(async () => {
  // Only if it did not end by itself, which is what its test is about.
  if (second && second.exitCode === null && second.signalCode === null) second.kill()
  await closeAndRemove(app, userData, dir)
})

describe('files the app is started with', () => {
  it('shows the rows of a data file, as it does of one that is dropped', async () => {
    await expect.poll(activeTitle).toBe('data.csv')
    expect(await tabTitles()).toEqual(['SQLQuery1.sql', 'report.sql', 'data.csv'])
    await expect.poll(() => page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['1'])
    await expect.poll(editorText).toContain('-- data.csv: its first 1,000 rows at most.')
    expect(await currentDatabase()).toBe('shop')
  })

  it('still says what went wrong with one file after the files behind it have opened', async () => {
    await expect.poll(activeTitle).toBe('data.csv')
    await status('Could not open "broken.duckdb"')
  })

  it('opens the scripts and databases on the command line, the databases first', async () => {
    await page.locator('.doc-tabs [role="tab"]', { hasText: 'report.sql' }).click()
    await expect.poll(activeTitle).toBe('report.sql')
    await expect.poll(editorText).toContain('select count(*) as n from items;')
    await page.locator('.explorer-tree .tree-label', { hasText: /^shop$/ }).waitFor()
    // The script was given first and opened after the databases: its window is in the last of them.
    await expect.poll(recent).toEqual([file('data.csv'), file('report.sql'), file('shop.duckdb')])
    expect(await currentDatabase()).toBe('shop')
  })

  it('goes on without a file that could not be opened', async () => {
    expect(await page.locator('.explorer-tree').innerText()).not.toContain('broken')
    // And the window of the script is in a database that works.
    await page.keyboard.press('F5')
    await succeeded(page)
    expect(await page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['2'])
  })

  it('takes the files of a second start in the window that is open, and the second start ends', async () => {
    const before = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
    await startAgain('third.sql')
    await expect.poll(activeTitle).toBe('third.sql')
    await expect.poll(editorText).toContain('select 3 as third;')
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(before)
    expect(await tabTitles()).toEqual(['SQLQuery1.sql', 'report.sql', 'data.csv', 'third.sql'])
  })

  it('says that it does not open a file of another kind, and nothing of its own program or folder', async () => {
    await startAgain('notes.log')
    await status('Cannot open "notes.log"')
    expect(await page.locator('.status-text').innerText()).not.toContain('more)')
    expect(await tabTitles()).toEqual(['SQLQuery1.sql', 'report.sql', 'data.csv', 'third.sql'])
  })
})

it('says of a file that is not there that it was not found, and where it was looked for', async () => {
  const before = await tabTitles()
  await startAgain('nosuch.sql')
  await status('"nosuch.sql" was not found.')
  expect(await page.locator('.status-text').getAttribute('title')).toContain(file('nosuch.sql'))
  expect(await tabTitles()).toEqual(before)
})

describe('the page of the app as it is built', () => {
  it('has its Content-Security-Policy, and runs no script put into it', async () => {
    const policy = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')
    expect(policy).toContain("script-src 'self'")
    const ran = await page.evaluate(() => {
      const script = document.createElement('script')
      script.textContent = 'window.inlineScriptRan = true'
      document.head.append(script)
      script.remove()
      return 'inlineScriptRan' in window
    })
    expect(ran).toBe(false)
  })
})

describe('query windows running side by side', () => {
  it('has a fifth one answer while four run long queries', async () => {
    const newQuery = async (sql: string): Promise<void> => {
      const count = (await tabTitles()).length
      await page.keyboard.press('ControlOrMeta+N')
      await expect.poll(async () => (await tabTitles()).length).toBe(count + 1)
      await page.locator('.monaco-editor').first().click()
      await page.keyboard.insertText(sql)
      await page.keyboard.press('F5')
    }
    const long: string[] = []
    try {
      for (let window = 0; window < 4; window++) {
        await newQuery('select count(*) from range(100000000000) t(i) where i % 7 = 3')
        await status('Executing query…')
        long.push((await activeTitle()).trim())
      }
      await newQuery('select 42 as answer')
      // Each long query holds a thread of the engine's, which had only four: this one never began.
      await succeeded(page)
      expect(await page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['42'])
    } finally {
      // The app would ask before it closes with these still running.
      for (const title of long) {
        await page.locator('.doc-tabs [role="tab"]', { hasText: title }).click()
        await page.getByRole('button', { name: /^Cancel/ }).click()
        await status(/cancelled/i)
      }
    }
  })
})
