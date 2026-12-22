/** File > Open Recent in the real app. Menu items are clicked through Electron's menu, as the user's click does. */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, closeForRelaunch, launchApp, runToEnd, succeeded } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string
let dir: string

const file = (name: string): string => join(dir, name)
const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const activeTitle = (): Promise<string> => page.locator('.doc-tabs [role="tab"][aria-selected="true"]').innerText()
const tabTitles = (): Promise<string[]> => page.locator('.doc-tabs [role="tab"]').allInnerTexts()

async function launch(): Promise<void> {
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
}

/** The labels under File > Open Recent, without the number in front and with && read as &. */
const recent = (): Promise<string[]> =>
  app.evaluate(({ Menu }) => {
    const fileMenu = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'File')!
    const submenu = fileMenu.submenu!.items.find((item) => item.label.replace('&', '') === 'Open Recent')!
    return submenu.submenu!.items
      .filter((item) => item.type === 'normal')
      .map((item) => item.label.replace(/^&\d {2}/, '').replaceAll('&&', '\u0000').replace('&', '').replaceAll('\u0000', '&'))
  })

async function clickRecent(label: string): Promise<void> {
  await app.evaluate(({ Menu, BrowserWindow }, wanted) => {
    const fileMenu = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'File')!
    const submenu = fileMenu.submenu!.items.find((item) => item.label.replace('&', '') === 'Open Recent')!
    const item = submenu.submenu!.items.find((entry) => entry.label.replace(/^&\d {2}/, '').replaceAll('&&', '\u0000').replace('&', '').replaceAll('\u0000', '&') === wanted)
    if (!item) throw new Error(`No recent item ${wanted}`)
    item.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
  }, label)
}

/** Picks an item of the File menu itself, by its label without the & in it. */
async function clickFileMenu(label: string): Promise<void> {
  await app.evaluate(({ Menu, BrowserWindow }, wanted) => {
    const fileMenu = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'File')!
    const item = fileMenu.submenu!.items.find((entry) => entry.label.replace('&', '') === wanted)
    if (!item) throw new Error(`No File menu item ${wanted}`)
    item.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
  }, label)
}

/** Query > Include Actual Execution Plan, which the page acts on even while a dialog is open. */
async function toggleActualPlan(): Promise<void> {
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const query = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'Query')!
    const item = query.submenu!.items.find((entry) => entry.label.replace('&', '') === 'Include Actual Execution Plan')!
    item.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
  })
}

// By its class, not its role: while the viewer is open, the rest of the page is inert.
const actualPlanPressed = (): Promise<string | null> =>
  page.locator('.toolbar .tool-button', { hasText: 'Actual Plan' }).getAttribute('aria-pressed')

async function open(...paths: string[]): Promise<void> {
  await app.evaluate(({ dialog }, filePaths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: filePaths[0] })
  }, paths)
  await page.keyboard.press('ControlOrMeta+O')
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  // As a file dialog would give it. A database is listed by its real path, whatever link or short name it was opened by.
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-recent-')))
  writeFileSync(file('one.sql'), 'select 1;')
  writeFileSync(file('two & more.sql'), 'select 2;')
  writeFileSync(file('data.csv'), 'a\n1\n')
  await launch()
})

afterAll(() => closeAndRemove(app, userData, dir))

describe('Open Recent', () => {
  it('starts with nothing to offer', async () => {
    expect(await recent()).toEqual(['No Recent Files'])
  })

  it('lists scripts, data files and databases as they are opened, most recent first', async () => {
    await open(file('one.sql'))
    await expect.poll(recent).toEqual([file('one.sql'), 'Clear Recent Files'])
    await open(file('two & more.sql'), file('data.csv'))
    await expect.poll(recent).toEqual([file('data.csv'), file('two & more.sql'), file('one.sql'), 'Clear Recent Files'])
    // Its preview is run, and is over before the next file is opened, whose news would else be cleared by it.
    await succeeded(page)
    await open(file('made.duckdb'))
    // A database file that is not there is not opened by Open, so make one.
    await status('Could not open "made.duckdb"')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    }, file('made.duckdb'))
    await clickFileMenu('New Database…')
    await status('Opened "made"')
    await expect.poll(recent).toEqual([file('made.duckdb'), file('data.csv'), file('two & more.sql'), file('one.sql'), 'Clear Recent Files'])
  })

  it('moves a file to the top when it is opened again or saved under a new name', async () => {
    await open(file('one.sql'))
    await expect.poll(async () => (await recent())[0]).toBe(file('one.sql'))
    await expect.poll(activeTitle).toBe('one.sql')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    }, file('three.sql'))
    await page.keyboard.press('ControlOrMeta+Shift+S')
    await expect.poll(activeTitle).toBe('three.sql')
    // The menu is the main process's, which hears of the file from the page.
    await expect.poll(async () => (await recent()).slice(0, 2)).toEqual([file('three.sql'), file('one.sql')])
  })

  it('opens the file picked from the menu', async () => {
    await clickRecent(file('one.sql'))
    await expect.poll(activeTitle).toBe('one.sql')
    await expect.poll(async () => (await recent())[0]).toBe(file('one.sql'))
  })

  it('shows a data file picked from the menu, as opening it does', async () => {
    const before = await tabTitles()
    await runToEnd(page, () => clickRecent(file('data.csv')))
    await succeeded(page)
    await expect.poll(tabTitles).toEqual([...before, 'data.csv (2)'])
    expect(await activeTitle()).toBe('data.csv (2)')
    await expect.poll(() => page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['1'])
    await expect.poll(async () => (await recent())[0]).toBe(file('data.csv'))
    // The tests after this one go on from the script.
    await clickRecent(file('one.sql'))
    await expect.poll(activeTitle).toBe('one.sql')
    await expect.poll(async () => (await recent())[0]).toBe(file('one.sql'))
  })

  it('opens a file asked for while the value viewer is open once the viewer is closed', async () => {
    // A file given through "Open with" reaches the page the same way as one picked here.
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(activeTitle).toMatch(/^SQLQuery\d+\.sql$/)
    const scratch = await activeTitle()
    await page.keyboard.insertText('select 7 as n')
    await page.keyboard.press('F5')
    await succeeded(page)
    await page.locator('.grid-row[data-row="0"] .grid-cell[data-column="0"]').dblclick()
    await page.locator('dialog.value-viewer').waitFor()

    await clickRecent(file('one.sql'))
    // one.sql is open in a window already, so going to it takes no trip to the main process:
    // had the page not waited for the viewer, it would have gone there as the file reached it.
    // Include Actual Execution Plan is passed on after the file, and acted on with a dialog
    // open, so once it shows, the page has heard of the file and done all it was going to.
    await toggleActualPlan()
    await expect.poll(actualPlanPressed).toBe('true')
    expect(await activeTitle()).toBe(scratch)
    await page.keyboard.press('Escape')
    await expect.poll(activeTitle).toBe('one.sql')
    await toggleActualPlan()
    await expect.poll(actualPlanPressed).toBe('false')

    await page.locator('.doc-tabs [role="tab"]', { hasText: scratch }).click()
    await page.keyboard.press('ControlOrMeta+F4')
    await expect.poll(tabTitles).not.toContain(scratch)
  })

  it('is still there after a restart, and goes to a database that is open', async () => {
    await closeForRelaunch(app)
    await launch()
    const expected = ['one.sql', 'data.csv', 'three.sql', 'made.duckdb', 'two & more.sql'].map(file).concat('Clear Recent Files')
    await expect.poll(recent).toEqual(expected)
    // The database was open when the app closed, so it is open again; picking it says so.
    await page.locator('.explorer-tree .tree-label', { hasText: /^made$/ }).waitFor()
    await clickRecent(file('made.duckdb'))
    await status('"made" is already open')
    await expect.poll(async () => (await recent())[0]).toBe(file('made.duckdb'))
  })

  it('opens a database from the list again after it was detached', async () => {
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText('use memory; detach made;')
    await page.keyboard.press('F5')
    await succeeded(page)
    await page.locator('.explorer-tree .tree-label', { hasText: /^made$/ }).waitFor({ state: 'detached' })
    await clickRecent(file('made.duckdb'))
    await status('Opened "made".')
    await page.locator('.explorer-tree .tree-label', { hasText: /^made$/ }).waitFor()
  })

  it('opens a database read-only again that was open read-only when it was last used', async () => {
    const detach = async (): Promise<void> => {
      await page.locator('.tree-row', { hasText: 'made' }).first().click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Detach (Release File)', exact: true }).click()
      await status('Detached "made".')
      await page.locator('.explorer-tree .tree-label', { hasText: /^made$/ }).waitFor({ state: 'detached' })
    }
    const readOnlyRow = page.locator('.tree-row', { hasText: 'made' }).filter({ hasText: 'read-only' })

    // Opened read-only from the File menu.
    await detach()
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] })
    }, file('made.duckdb'))
    await clickFileMenu('Open Database Read-Only…')
    await status('Opened "made" read-only.')
    await detach()
    await clickRecent(file('made.duckdb'))
    await status('Opened "made" read-only.')
    await readOnlyRow.waitFor()

    // Made read-write where it is open, it is read-write the next time; made read-only there, read-only.
    await readOnlyRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Reopen Read-Write', exact: true }).click()
    await status('"made" is now open read-write.')
    await detach()
    await clickRecent(file('made.duckdb'))
    await status('Opened "made".')
    expect(await readOnlyRow.count()).toBe(0)
    await page.locator('.tree-row', { hasText: 'made' }).first().click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Reopen Read-Only', exact: true }).click()
    await status('"made" is now open read-only.')
    await detach()
    await clickRecent(file('made.duckdb'))
    await status('Opened "made" read-only.')
    await readOnlyRow.waitFor()

    // Read-write again, as the tests after this one found it before.
    await readOnlyRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Reopen Read-Write', exact: true }).click()
    await status('"made" is now open read-write.')
  })

  it('reopens a script saved under a name that does not end in .sql', async () => {
    await page.keyboard.press('ControlOrMeta+N')
    await page.keyboard.insertText('select 99 as odd_name;')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    }, file('notes.txt'))
    await page.keyboard.press('ControlOrMeta+S')
    // The tab has the file's name a little before the save is over.
    await status(/^Saved .*notes\.txt/)
    await expect.poll(activeTitle).toBe('notes.txt')
    await page.keyboard.press('ControlOrMeta+F4')
    await expect.poll(tabTitles).not.toContain('notes.txt')
    await expect.poll(recent).toContain(file('notes.txt'))
    await clickRecent(file('notes.txt'))
    await expect.poll(activeTitle).toBe('notes.txt')
  })

  it('goes to the window of a script whose file has since been deleted, and keeps it listed', async () => {
    rmSync(file('notes.txt'))
    await page.locator('.doc-tabs [role="tab"]').first().click()
    await clickRecent(file('notes.txt'))
    // The window has the only copy of the text now, which counts as unsaved.
    await expect.poll(activeTitle).toBe('notes.txt*')
    expect(await recent()).toContain(file('notes.txt'))
  })

  it('takes a file that is gone off the list and says so', async () => {
    // Not open in any window, or the window would be gone to instead.
    await page.locator('.doc-tabs [role="tab"]', { hasText: 'two & more.sql' }).click()
    await page.keyboard.press('ControlOrMeta+F4')
    await expect.poll(tabTitles).not.toContain('two & more.sql')
    rmSync(file('two & more.sql'))
    const tabs = await tabTitles()
    await clickRecent(file('two & more.sql'))
    await status('"two & more.sql" is no longer there')
    await expect.poll(recent).not.toContain(file('two & more.sql'))
    // A data file too, also while a window shows what was in it.
    rmSync(file('data.csv'))
    await clickRecent(file('data.csv'))
    await status('"data.csv" is no longer there')
    await expect.poll(recent).not.toContain(file('data.csv'))
    expect(await tabTitles()).toEqual(tabs)
  })

  it('forgets everything on Clear Recent Files', async () => {
    await clickRecent('Clear Recent Files')
    await expect.poll(recent).toEqual(['No Recent Files'])
    await closeForRelaunch(app)
    await launch()
    expect(await recent()).toEqual(['No Recent Files'])
  })
})
