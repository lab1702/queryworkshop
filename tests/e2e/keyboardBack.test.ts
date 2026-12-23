/**
 * Copying, cutting and pasting in the editor of the real app after a dialog over it has closed, whichever way it was
 * closed. Where the page's selection is then is only so in a real browser, and with the real clipboard.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, launchApp } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string
let dir: string

const dialog = () => page.locator('dialog[open]')
/**
 * Waits until the dialog is off the page. It is no longer open a moment before the page is told so, which only then sees
 * to the keyboard, and takes the dialog away.
 */
const dialogGone = (): Promise<void> => page.locator('dialog').waitFor({ state: 'detached' })
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ').trim()
const clipboard = (): Promise<string> => app.evaluate(({ clipboard }) => clipboard.readText())

/** Chooses from the menu of the app, as with the mouse. */
const menu = (...labels: string[]): Promise<void> =>
  app.evaluate(({ BrowserWindow, Menu }, path) => {
    let items = Menu.getApplicationMenu()!.items
    for (const [index, label] of path.entries()) {
      const item = items.find((each) => each.label.replaceAll('&', '') === label)!
      if (index === path.length - 1) item.click(undefined, BrowserWindow.getAllWindows()[0], {})
      else items = item.submenu!.items
    }
  }, labels)

const openShortcuts = async (): Promise<void> => {
  await menu('Help', 'Keyboard Shortcuts')
  await dialog().waitFor()
}
/** The whole of the message there is all along: it is of a file of a kind that is not opened. */
const openNotice = async (): Promise<void> => {
  await page.locator('.status-text button', { hasText: 'Cannot open "app.log"' }).click()
  await dialog().waitFor()
}

/** Checks that what is pasted, copied and cut goes to the editor and comes from it, with no click in it first. */
async function editsWithTheClipboard(): Promise<void> {
  await dialogGone()
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('.monaco-editor') != null)).toBe(true)
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText('select 1')
  await expect.poll(editorText).toBe('select 1')
  await app.evaluate(({ clipboard }) => clipboard.writeText(' as pasted'))
  await page.keyboard.press('ControlOrMeta+V')
  await expect.poll(editorText).toBe('select 1 as pasted')
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('ControlOrMeta+C')
  await expect.poll(clipboard).toBe('select 1 as pasted')
  await app.evaluate(({ clipboard }) => clipboard.writeText(''))
  await page.keyboard.press('ControlOrMeta+X')
  await expect.poll(clipboard).toBe('select 1 as pasted')
  await expect.poll(editorText).toBe('')
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-keyboard-'))
  writeFileSync(join(dir, 'app.log'), 'a,b\n1,2\n')
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await page.locator('.status-bar', { hasText: 'DuckDB v' }).waitFor()
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, join(dir, 'app.log'))
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+O')
  await page.locator('.status-bar', { hasText: 'Cannot open "app.log"' }).waitFor()
})

afterAll(() => closeAndRemove(app, userData, dir))

describe.each([
  ['Keyboard Shortcuts', openShortcuts, '.shortcuts-title'],
  ['the whole of a message', openNotice, '.notice-detail-text']
])('the clipboard in the editor after %s', (_what, open, text) => {
  it('works when it was closed with its button', async () => {
    await open()
    await dialog().getByRole('button', { name: 'Close', exact: true }).click()
    await editsWithTheClipboard()
  })

  it('works when it was closed with Escape, after a click on its text', async () => {
    await open()
    await dialog().locator(text).click()
    await page.keyboard.press('Escape')
    await editsWithTheClipboard()
  })

  it('works when it was closed with a click beside it, after one on its text', async () => {
    await open()
    await dialog().locator(text).click()
    // The top left corner of the window has neither dialog over it.
    await page.mouse.click(2, 2)
    await editsWithTheClipboard()
  })
})

it('the filter of Object Explorer takes what is typed and pasted after Keyboard Shortcuts was closed', async () => {
  const filter = page.getByLabel('Filter objects')
  await filter.click()
  await openShortcuts()
  await dialog().getByRole('button', { name: 'Close', exact: true }).click()
  await dialogGone()
  await page.keyboard.type('no')
  await expect.poll(() => filter.inputValue()).toBe('no')
  await app.evaluate(({ clipboard }) => clipboard.writeText('thing'))
  await page.keyboard.press('ControlOrMeta+V')
  await expect.poll(() => filter.inputValue()).toBe('nothing')
  await filter.fill('')
})

it('the clipboard works in the query window that Open in New Query opens', async () => {
  await openNotice()
  await dialog().getByRole('button', { name: 'Open in New Query', exact: true }).click()
  await expect.poll(editorText).toMatch(/^SELECT \* FROM read_csv\('.*app\.log'\);$/)
  await editsWithTheClipboard()
})

// These keys are the menu's on macOS, or are not there.
it.skipIf(process.platform === 'darwin')('has Ctrl+U go to the database dropdown from the editor, but not after Ctrl+K, and Ctrl+W close the query', async () => {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText('-- select 1')
  await expect.poll(editorText).toBe('-- select 1')
  await page.keyboard.press('Control+K')
  await page.keyboard.press('Control+U')
  await expect.poll(editorText).toBe('select 1')
  const inBox = (): Promise<boolean> => page.evaluate(() => document.activeElement?.classList.contains('database-box') === true)
  expect(await inBox()).toBe(false)
  await page.keyboard.press('Control+U')
  await expect.poll(inBox).toBe(true)
  await page.keyboard.press('F6')
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('.monaco-editor') != null)).toBe(true)
  const tabs = page.locator('.doc-tab')
  const count = await tabs.count()
  await page.keyboard.press('Control+N')
  await expect.poll(() => tabs.count()).toBe(count + 1)
  await page.keyboard.press('Control+W')
  await expect.poll(() => tabs.count()).toBe(count)
})
