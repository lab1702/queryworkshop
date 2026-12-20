/**
 * Opening, creating, reopening and detaching database files in the real app.
 * The native file dialogs are replaced by stubs that return a prepared path.
 */
import { mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, closeForRelaunch, launchApp } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string
let dataDir: string
let databaseFile: string

async function launch(): Promise<void> {
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERYWRIGHT_USER_DATA: userData }
  })
  // Whatever dialog the app opens, the user "picks" the test's database file.
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, databaseFile)
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await page.locator('.status-bar', { hasText: 'DuckDB v' }).waitFor()
}

async function runScript(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(sql)
  await page.keyboard.press('F5')
  await page.locator('.status-bar', { hasText: /Query (executed|completed)/ }).waitFor()
}

async function chooseFromMenu(rowText: string, item: string): Promise<void> {
  await page.locator('.tree-row', { hasText: rowText }).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: item, exact: true }).click()
}

/** Picks an item of the File menu, as the user's click does, by its label without the & in it. */
async function clickFileMenu(label: string): Promise<void> {
  await app.evaluate(({ Menu, BrowserWindow }, wanted) => {
    const fileMenu = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'File')!
    const item = fileMenu.submenu!.items.find((entry) => entry.label.replace('&', '') === wanted)
    if (!item) throw new Error(`No File menu item ${wanted}`)
    item.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
  }, label)
}

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const currentDatabase = (): Promise<string> => page.getByLabel('Current database').inputValue()
const treeText = (): Promise<string> => page.locator('.explorer-tree').innerText()

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'querywright-e2e-'))
  // As a file dialog would give it: the temporary folder is often reached through a link or a short name.
  dataDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'querywright-e2e-data-')))
  databaseFile = join(dataDir, 'shop.duckdb')
  await launch()
})

afterAll(() => closeAndRemove(app, userData, dataDir))

describe('database files', () => {
  it('creates a database from the Object Explorer menu and puts the query window in it', async () => {
    await chooseFromMenu('Local', 'New Database…')
    await status('Opened "shop".')
    expect(await currentDatabase()).toBe('shop')
    await page.locator('.tree-label', { hasText: /^shop$/ }).waitFor()

    await runScript('create table items(id int); insert into items values (1), (2);')
    await page.locator('.tree-row', { hasText: 'main.items' }).waitFor()
    await expect(page.locator('.status-bar').innerText()).resolves.toContain('shop')
  })

  it('switches the query window between databases with the dropdown', async () => {
    await page.getByLabel('Current database').selectOption('memory')
    await expect.poll(currentDatabase).toBe('memory')
    await runScript('select count(*) as n from items')
    await status('Query completed with errors.')
    await page.getByLabel('Current database').selectOption('shop')
    // The window is in "shop" once the engine has said so; a query run before then runs in "memory".
    await expect.poll(currentDatabase).toBe('shop')
    await runScript('select count(*) as n from items')
    await status('Query executed successfully.')
    expect(await page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['2'])
  })

  it('follows a USE statement typed in a script', async () => {
    await runScript('use memory')
    await expect.poll(currentDatabase).toBe('memory')
    await runScript('use shop')
    await expect.poll(currentDatabase).toBe('shop')
  })

  it('reopens the file read-only, after which writes fail', async () => {
    await chooseFromMenu('shop', 'Reopen Read-Only')
    await status('"shop" is now open read-only.')
    await page.locator('.tree-row', { hasText: 'read-only' }).waitFor()
    expect(await currentDatabase()).toBe('shop')
    await runScript('insert into items values (3)')
    await status('Query completed with errors.')
    await expect(page.getByTestId('messages').innerText()).resolves.toContain('read-only')
  })

  it('reopens the same databases, in the same mode, on the next launch', async () => {
    await closeForRelaunch(app)
    await launch()
    await page.locator('.tree-row', { hasText: 'read-only' }).waitFor()
    expect(await currentDatabase()).toBe('shop')
    await runScript('select count(*) as n from items')
    await status('Query executed successfully.')
    expect(await page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['2'])
  })

  it('detaches the database, releasing the file and moving the query window home', async () => {
    await chooseFromMenu('shop', 'Detach (Release File)')
    await status('Detached "shop".')
    await expect.poll(treeText).not.toContain('shop')
    expect(await currentDatabase()).toBe('memory')
  })

  it('does not take the name of a file that is already there for a new database, and says so', async () => {
    // The dialog "picks" shop.duckdb, which the tests before this one made and filled.
    await app.evaluate(({ dialog }) => {
      const said = globalThis as { said?: string[]; ask?: typeof dialog.showMessageBox }
      said.said = []
      said.ask = dialog.showMessageBox
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const options = (args.length > 1 ? args[1] : args[0]) as { message: string }
        said.said!.push(options.message)
        return { response: 0, checkboxChecked: false }
      }) as typeof dialog.showMessageBox
    })
    try {
      await chooseFromMenu('Local', 'New Database…')
      await expect.poll(() => app.evaluate(() => (globalThis as { said?: string[] }).said)).toEqual(['shop.duckdb already exists.'])
      // A second New Database, with a name that is free, goes the same way after the first:
      // through the main process, the page and the engine. Once it is open and in the tree,
      // the first would have been too, had its name been taken after all.
      await app.evaluate(({ dialog }, path) => {
        const kept = globalThis as { save?: typeof dialog.showSaveDialog }
        kept.save = dialog.showSaveDialog
        dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as typeof dialog.showSaveDialog
      }, join(dataDir, 'later.duckdb'))
      await chooseFromMenu('Local', 'New Database…')
      await status('Opened "later".')
      await page.locator('.tree-label', { hasText: /^later$/ }).waitFor()
      expect(await treeText()).not.toContain('shop')
      expect(await currentDatabase()).toBe('later')
      expect(await app.evaluate(() => (globalThis as { said?: string[] }).said)).toEqual(['shop.duckdb already exists.'])
    } finally {
      await app.evaluate(({ dialog }) => {
        const kept = globalThis as unknown as { ask: typeof dialog.showMessageBox; save?: typeof dialog.showSaveDialog }
        dialog.showMessageBox = kept.ask
        if (kept.save) dialog.showSaveDialog = kept.save
      })
    }
    // Released again, as the tests after this one expect to find the list without it.
    await chooseFromMenu('later', 'Detach (Release File)')
    await status('Detached "later".')
    await expect.poll(treeText).not.toContain('later')
    expect(await currentDatabase()).toBe('memory')
    // The file is as it was.
    await chooseFromMenu('Local', 'Open Database…')
    await status('Opened "shop".')
    await runScript('select count(*) as n from items')
    expect(await page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['2'])
    await chooseFromMenu('shop', 'Detach (Release File)')
    await status('Detached "shop".')
    await expect.poll(treeText).not.toContain('shop')
  })

  it('opens the file read-only from the File menu, and reopens it read-write from Object Explorer', async () => {
    await clickFileMenu('Open Database Read-Only…')
    await status('Opened "shop" read-only.')
    await page.locator('.tree-row', { hasText: 'read-only' }).waitFor()
    expect(await currentDatabase()).toBe('shop')
    await runScript('insert into items values (3)')
    await status('Query completed with errors.')
    await expect(page.getByTestId('messages').innerText()).resolves.toContain('read-only')

    await chooseFromMenu('shop', 'Reopen Read-Write')
    await status('"shop" is now open read-write.')
    await expect.poll(treeText).not.toContain('read-only')
    await runScript('insert into items values (3); delete from items where id = 3;')
    await status('Query executed successfully.')

    // Released again, which is how the next test expects to find it.
    await chooseFromMenu('shop', 'Detach (Release File)')
    await status('Detached "shop".')
    await expect.poll(treeText).not.toContain('shop')
    expect(await currentDatabase()).toBe('memory')
  })

  it('opens an existing database with Ctrl+O', async () => {
    await page.keyboard.press('ControlOrMeta+O')
    await status('Opened "shop".')
    expect(await currentDatabase()).toBe('shop')
    await page.locator('.tree-row', { hasText: 'main.items' }).waitFor()
    // Already open: asking again changes nothing.
    await page.keyboard.press('ControlOrMeta+O')
    await status('"shop" is already open.')
  })

  it('keeps a database whose file cannot be opened on the list, and runs nothing against it', async () => {
    await closeForRelaunch(app)
    const parked = `${databaseFile}.parked`
    renameSync(databaseFile, parked)
    await launch()
    await status(/Could not reopen "shop"/)
    await page.locator('.tree-row', { hasText: 'not available' }).waitFor()
    // The query window still says shop, and refuses to run somewhere else instead.
    expect(await currentDatabase()).toBe('shop')
    await runScript('select count(*) as n from items')
    await expect(page.getByTestId('messages').innerText()).resolves.toContain('"shop" is not attached')
    expect(await currentDatabase()).toBe('shop')

    // The file comes back (a drive is plugged in again): Try Again opens it.
    renameSync(parked, databaseFile)
    await chooseFromMenu('not available', 'Try Again')
    await status('Opened "shop".')
    await runScript('select count(*) as n from items')
    await status('Query executed successfully.')
  })

  it('opens a database that is not available under its own name when its file is opened again', async () => {
    await closeForRelaunch(app)
    const parked = `${databaseFile}.parked`
    renameSync(databaseFile, parked)
    await launch()
    await page.locator('.tree-row', { hasText: 'not available' }).waitFor()
    expect(await currentDatabase()).toBe('shop')

    // The file comes back, and is opened as any file is rather than with Try Again.
    renameSync(parked, databaseFile)
    await page.keyboard.press('ControlOrMeta+O')
    await status('Opened "shop".')
    await expect.poll(treeText).not.toContain('not available')
    expect(await treeText()).not.toContain('shop_2')
    expect(await currentDatabase()).toBe('shop')
    await runScript('select count(*) as n from items')
    await status('Query executed successfully.')

    // And it is remembered under that name.
    await closeForRelaunch(app)
    await launch()
    await page.locator('.tree-row', { hasText: 'main.items' }).waitFor()
    expect(await treeText()).not.toContain('shop_2')
    expect(await currentDatabase()).toBe('shop')
  })

  it('forgets an unavailable database when asked', async () => {
    await closeForRelaunch(app)
    rmSync(databaseFile)
    await launch()
    await page.locator('.tree-row', { hasText: 'not available' }).waitFor()
    await chooseFromMenu('not available', 'Forget')
    await expect.poll(treeText).not.toContain('shop')
    await page.getByLabel('Current database').selectOption('memory')
    await expect.poll(currentDatabase).toBe('memory')
    await closeForRelaunch(app)
    await launch()
    // A database that was not forgotten is listed only once the app has tried to open it again and
    // failed. That it does before it runs anything, so by the end of a query the tree is as it stays.
    await runScript('select 1')
    await status('Query executed successfully.')
    expect(await treeText()).not.toContain('shop')
  })
})
