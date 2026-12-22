/**
 * A query window with a transaction open in the real app: closing it with a commit, and what is said where the commit
 * fails, which window is in the way of detaching a file, and the title of the window, which goes with the tab in front.
 * The dialogs are stubs that keep what was asked and give a prepared answer.
 */
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, launchApp, runToEnd, succeeded } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string
let dir: string

interface Asked {
  asked?: { detail: string; buttons: string[] }[]
  answer?: string
}

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const tab = (title: string) => page.locator('.doc-tab', { has: page.locator('.doc-tab-name', { hasText: title }) })
const activeTitle = (): Promise<string> => page.locator('.doc-tabs [aria-selected="true"] .doc-tab-name').innerText()
const cells = (): Promise<string[]> => page.locator('.grid-row .grid-cell').allInnerTexts()
const windowTitle = (): Promise<string> => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle())
const asked = () => app.evaluate(() => (globalThis as Asked).asked!)
/** The button that questions asked from now on are answered with. */
const answerWith = (label: string): Promise<void> =>
  app.evaluate((_electron, label) => {
    Object.assign(globalThis as Asked, { answer: label, asked: [] })
  }, label)

async function type(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(sql)
}

async function run(sql: string): Promise<void> {
  await type(sql)
  await runToEnd(page)
  await succeeded(page)
}

/** Goes to a new query window, which is in the database of the one before it. Gives its name. */
async function newQuery(): Promise<string> {
  const before = await activeTitle()
  await page.keyboard.press('ControlOrMeta+N')
  await expect.poll(activeTitle).not.toBe(before)
  return activeTitle()
}

const close = (title: string): Promise<void> => tab(title).locator('.doc-tab-close').click()

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-open-')))
  writeFileSync(join(dir, 'report.sql'), 'select 1;\n')
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  await app.evaluate(({ dialog }) => {
    const state = globalThis as Asked
    Object.assign(state, { asked: [], answer: 'Cancel' })
    dialog.showMessageBox = (async (_window: unknown, { detail = '', buttons = [] }: { detail?: string; buttons?: string[] }) => {
      state.asked!.push({ detail, buttons })
      return { response: buttons.indexOf(state.answer!), checkboxChecked: false }
    }) as unknown as typeof dialog.showMessageBox
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
  await run(
    `attach '${join(dir, 'bank.duckdb').replaceAll("'", "''")}' as bank; attach '${join(dir, 'small.duckdb').replaceAll("'", "''")}' as small; ` +
      'use bank; create table paid(id int primary key);'
  )
  await page.locator('.explorer-tree .tree-label', { hasText: /^small$/ }).waitFor()
})

afterAll(() => closeAndRemove(app, userData, dir))

describe('closing a query window with an open transaction', () => {
  it('stays open on Cancel, and with Commit and Close has what it did in the file', async () => {
    const reader = await activeTitle()
    const writer = await newQuery()
    await run('begin; insert into paid values (1);')
    // Not run by the close, though it is what the window has now.
    await type('drop table paid')
    await close(writer)
    await expect.poll(async () => (await asked()).length).toBe(1)
    expect(await asked()).toEqual([
      {
        detail: 'This query window has an open transaction. Closing rolls it back.',
        buttons: ['Commit and Close', 'Roll Back and Close', 'Cancel']
      }
    ])
    await tab(writer).locator('.doc-tab-transaction').waitFor()

    await answerWith('Commit and Close')
    await close(writer)
    await tab(writer).waitFor({ state: 'detached' })
    await expect.poll(activeTitle).toBe(reader)
    await run('select id as committed from paid')
    await expect.poll(cells).toEqual(['1'])
  })

  it('has it rolled back with Roll Back and Close', async () => {
    const writer = await newQuery()
    await run('begin; insert into paid values (2);')
    await answerWith('Roll Back and Close')
    await close(writer)
    await tab(writer).waitFor({ state: 'detached' })
    await run('select count(*) as rolled_back from paid')
    await page.locator('.grid-hcell-text', { hasText: 'rolled_back' }).waitFor()
    await expect.poll(cells).toEqual(['1'])
  })

  it('stays open and says why where the commit fails', async () => {
    const other = await activeTitle()
    const writer = await newQuery()
    await run('begin; insert into paid values (3);')
    // Another window takes the key first, which DuckDB finds as the transaction is committed.
    await tab(other).locator('.doc-tab-name').click()
    await expect.poll(activeTitle).toBe(other)
    await run('insert into paid values (3)')
    await answerWith('Commit and Close')
    await close(writer)
    await status(`${writer} was not closed: the commit failed and the changes were rolled back: `)
    expect(await activeTitle()).toBe(writer)
    await page.getByTestId('messages').filter({ hasText: /constraint/i }).waitFor()
    await tab(writer).locator('.doc-tab-transaction').waitFor({ state: 'detached' })
    // Nothing is left to be asked about.
    await answerWith('Cancel')
    await close(writer)
    await tab(writer).waitFor({ state: 'detached' })
    expect(await asked()).toEqual([])
  })
})

describe('detaching a file while a query window has a transaction open', () => {
  it('names the window, which need not have used the file nor be in front', async () => {
    const writer = await newQuery()
    await run('begin; select count(*) from paid;')
    await newQuery()
    await page.locator('.tree-row', { hasText: 'small' }).first().click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Detach (Release File)', exact: true }).click()
    await status(`Could not detach "small": ${writer} has an open transaction. Commit it or roll it back before detaching "small".`)
    await page.locator('.tree-row', { hasText: 'small' }).first().click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Reopen Read-Only', exact: true }).click()
    await status(`${writer} has an open transaction. Commit it or roll it back before reopening "small".`)
    await answerWith('Roll Back and Close')
    await close(writer)
    await tab(writer).waitFor({ state: 'detached' })
  })
})

describe('the title of the window', () => {
  it('has the script in front, whether it has changes, and its database', async () => {
    const scratch = await activeTitle()
    await expect.poll(windowTitle).toBe(`${scratch} - bank - Query Workshop`)
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, join(dir, 'report.sql'))
    await page.keyboard.press('ControlOrMeta+O')
    await expect.poll(windowTitle).toBe('report.sql - bank - Query Workshop')
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.insertText('-- ')
    await expect.poll(windowTitle).toBe('report.sql* - bank - Query Workshop')
    await page.getByLabel('Current database').selectOption('small')
    await expect.poll(windowTitle).toBe('report.sql* - small - Query Workshop')
    await tab(scratch).locator('.doc-tab-name').click()
    await expect.poll(windowTitle).toBe(`${scratch} - bank - Query Workshop`)
  })
})
