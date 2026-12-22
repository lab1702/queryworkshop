/**
 * Opening, creating, reopening and detaching database files in the real app.
 * The native file dialogs are replaced by stubs that return a prepared path.
 */
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, closeForRelaunch, launchApp, runToEnd, succeeded } from './app'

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
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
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

/** Puts `sql` in the query window's editor, in place of what it had. */
async function typeScript(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(sql)
}

async function runScript(sql: string): Promise<void> {
  await typeScript(sql)
  await runToEnd(page)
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
const cells = (): Promise<string[]> => page.locator('.grid-row .grid-cell').allInnerTexts()
/** The database the status bar says the query window is in, which is where the engine has put it. */
const windowDatabase = (): Promise<string> =>
  page.locator('.status-bar [title^="Current database of this query window"]').innerText()

type Message = { type?: string; tabId?: string; database?: string; sql?: string }
/** The runs the page has sent to the engine since `holdEngine` began, held or not. */
const sentRuns = (): Promise<Message[]> => page.evaluate(() => (globalThis as unknown as { runs: Message[] }).runs)
/** All the page has sent to the engine since `holdEngine` began, held or not, in order. */
const sentMessages = (): Promise<Message[]> => page.evaluate(() => (globalThis as unknown as { sent: Message[] }).sent)
const statusText = (): Promise<string> => page.locator('.status-bar .status-text').innerText()
const queryTabs = (): Promise<number> => page.locator('.doc-tabs [role="tab"]').count()

/**
 * From here on, what the page sends the engine waits, from the first database switch on, until
 * `releaseEngine`: as when the engine is busy opening a large file for another window, and makes
 * the switch only after that. Everything after the switch waits behind it, in order, as it would
 * in the engine. Only the engine's port is held: the page goes on as it would, React included,
 * which schedules its work with messages of its own. Every run and every other message the page
 * sends the engine is noted, held or not.
 */
async function holdEngine(): Promise<void> {
  await page.evaluate(() => {
    const kept = globalThis as unknown as {
      runs: unknown[]
      sent: unknown[]
      held: { port: MessagePort; message: unknown }[]
      holding: boolean
      engine?: MessagePort
      post?: typeof MessagePort.prototype.postMessage
    }
    kept.runs = []
    kept.sent = []
    kept.held = []
    kept.holding = true
    kept.post ??= MessagePort.prototype.postMessage
    const post = kept.post
    MessagePort.prototype.postMessage = function (this: MessagePort, message: unknown, ...rest: unknown[]) {
      const type = (message as { type?: unknown } | null)?.type
      if (typeof type === 'string') {
        const { tabId, database, sql } = message as Message
        kept.sent.push({ type, tabId, database, sql })
      }
      if (type === 'run') kept.runs.push(message)
      if (type === 'useDatabase') kept.engine ??= this
      if (kept.holding && this === kept.engine && (kept.held.length > 0 || type === 'useDatabase')) {
        kept.held.push({ port: this, message })
        return
      }
      return (post as (...args: unknown[]) => void).call(this, message, ...rest)
    } as typeof MessagePort.prototype.postMessage
  })
}

/**
 * Sends what was held, in order, and holds nothing more, or with `holdOn` goes on holding the
 * switches sent after. Given `switchTo`, the switches held are sent as switches to that database
 * instead.
 */
async function releaseEngine(switchTo?: string, holdOn = false): Promise<void> {
  await page.evaluate(
    ([database, on]) => {
      const kept = globalThis as unknown as {
        held: { port: MessagePort; message: Message }[]
        holding: boolean
        post: typeof MessagePort.prototype.postMessage
      }
      kept.holding = on
      for (const { port, message } of kept.held.splice(0)) {
        const sent = database !== null && message.type === 'useDatabase' ? { ...message, database } : message
        ;(kept.post as (...args: unknown[]) => void).call(port, sent)
      }
    },
    [switchTo ?? null, holdOn] as const
  )
}

/** Puts back what the page sends the engine as it was. */
async function stopHolding(): Promise<void> {
  await releaseEngine()
  await page.evaluate(() => {
    const kept = globalThis as unknown as { post?: typeof MessagePort.prototype.postMessage }
    if (kept.post) MessagePort.prototype.postMessage = kept.post
  })
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  // As a file dialog would give it: the temporary folder is often reached through a link or a short name.
  dataDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-data-')))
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
    // The box shows "shop" at once. The window is in it once the engine has said so, and a query
    // run before then waits for that.
    await expect.poll(currentDatabase).toBe('shop')
    await runScript('select count(*) as n from items')
    await succeeded(page)
    expect(await page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['2'])
  })

  it('runs a query in the database just picked, with F5 pressed at once', async () => {
    await typeScript('select current_database() as db')
    await page.getByLabel('Current database').selectOption('memory')
    await page.keyboard.press('F5')
    await expect.poll(cells).toEqual(['memory'])
    await succeeded(page)
    await page.getByLabel('Current database').selectOption('shop')
    await page.keyboard.press('F5')
    await expect.poll(cells).toEqual(['shop'])
    await succeeded(page)
    expect(await windowDatabase()).toBe('shop')
  })

  // On a Mac the arrow keys open the box's menu rather than choose the next database.
  it.skipIf(process.platform === 'darwin')('runs a query in the database chosen with the arrow keys and F5 at once', async () => {
    await typeScript('select current_database() as db')
    const box = page.getByLabel('Current database')
    const names = await box.locator('option').allInnerTexts()
    const steps = names.indexOf('memory') - names.indexOf('shop')
    await box.focus()
    // As a keyboard macro would: one key after another, with no wait.
    for (let step = 0; step < Math.abs(steps); step++) await page.keyboard.press(steps > 0 ? 'ArrowDown' : 'ArrowUp')
    await page.keyboard.press('F5')
    await expect.poll(cells).toEqual(['memory'])
    // The box is disabled while the query runs, which takes the keyboard out of it.
    await expect.poll(() => box.isEnabled()).toBe(true)
    await box.focus()
    for (let step = 0; step < Math.abs(steps); step++) await page.keyboard.press(steps > 0 ? 'ArrowUp' : 'ArrowDown')
    await page.keyboard.press('F5')
    await expect.poll(cells).toEqual(['shop'])
    await succeeded(page)
  })

  it('holds a query back until a switch the engine is slow to make is done, and sends it once', async () => {
    await typeScript('select current_database() as db')
    await holdEngine()
    try {
      await page.getByLabel('Current database').selectOption('memory')
      // The box shows the database picked; the window is still where it was.
      expect(await currentDatabase()).toBe('memory')
      expect(await windowDatabase()).toBe('shop')
      await page.keyboard.press('F5')
      await page.keyboard.press('F5')
      await status('Waiting for this query window to switch to "memory".')
      expect(await sentRuns()).toEqual([])
      // Said for as long as it waits, longer than a notice is shown, and F5 again changes nothing.
      await page.waitForTimeout(4500)
      expect(await statusText()).toBe('Waiting for this query window to switch to "memory".')
      expect(await currentDatabase()).toBe('memory')
      await page.keyboard.press('F5')
      expect(await statusText()).toBe('Waiting for this query window to switch to "memory".')
      expect(await sentRuns()).toEqual([])
      await releaseEngine()
      await expect.poll(cells).toEqual(['memory'])
      await succeeded(page)
      expect(await windowDatabase()).toBe('memory')
      const runs = await sentRuns()
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({ database: 'memory', sql: 'select current_database() as db' })
    } finally {
      await stopHolding()
    }
  })

  it('does not run a query held back for a switch that fails, and says why', async () => {
    await typeScript('select current_database() as db')
    await holdEngine()
    try {
      await page.getByLabel('Current database').selectOption('shop')
      expect(await currentDatabase()).toBe('shop')
      await page.keyboard.press('F5')
      await status('Waiting for this query window to switch to "shop".')
      // The engine cannot make the switch, as when the database was detached meanwhile.
      await releaseEngine('not_there')
      await status(/Could not switch to "shop"/)
      expect(await currentDatabase()).toBe('memory')
      expect(await windowDatabase()).toBe('memory')
      expect(await sentRuns()).toEqual([])
      // The grid still has the last query's result.
      expect(await cells()).toEqual(['memory'])
    } finally {
      await stopHolding()
    }
  })

  it('runs nothing for a window closed while its query waits for a switch', async () => {
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(queryTabs).toBe(2)
    await typeScript('select current_database() as db')
    await holdEngine()
    try {
      await page.getByLabel('Current database').selectOption('shop')
      await page.keyboard.press('F5')
      await status('Waiting for this query window to switch to "shop".')
      await page.keyboard.press('ControlOrMeta+F4')
      await expect.poll(queryTabs).toBe(1)
      await releaseEngine()
      // The engine answers in order: once a query sent after the switch has run, the page has
      // had the switch's answer, and has done all it does with it.
      await runScript('select 42 as answer')
      await expect.poll(cells).toEqual(['42'])
      const runs = await sentRuns()
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({ sql: 'select 42 as answer' })
    } finally {
      await stopHolding()
    }
    // Back where the tests after this one expect it.
    await page.getByLabel('Current database').selectOption('shop')
    await expect.poll(windowDatabase).toBe('shop')
  })

  it('opens a new window in the database just picked, before the engine has made the switch', async () => {
    await holdEngine()
    try {
      await page.getByLabel('Current database').selectOption('memory')
      expect(await windowDatabase()).toBe('shop')
      await page.keyboard.press('ControlOrMeta+N')
      await expect.poll(queryTabs).toBe(2)
      // As the box of the window it came from showed, not where that window still was.
      expect(await currentDatabase()).toBe('memory')
      await releaseEngine()
    } finally {
      await stopHolding()
    }
    await page.keyboard.press('ControlOrMeta+F4')
    await expect.poll(queryTabs).toBe(1)
    await expect.poll(windowDatabase).toBe('memory')
    // Back where the tests after this one expect it.
    await page.getByLabel('Current database').selectOption('shop')
    await expect.poll(windowDatabase).toBe('shop')
  })

  it('sends no switch for a window once it is closed', async () => {
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(queryTabs).toBe(2)
    expect(await currentDatabase()).toBe('shop')
    await holdEngine()
    try {
      // The first switch is held as the engine would hold it; the second waits its turn in the page.
      await page.getByLabel('Current database').selectOption('memory')
      await page.getByLabel('Current database').selectOption('shop')
      await page.keyboard.press('ControlOrMeta+F4')
      await expect.poll(queryTabs).toBe(1)
      await releaseEngine()
      // Once a query sent after the first switch has run, the page has had its answer, and the
      // second switch would have been sent by now.
      await runScript('select 42 as answer')
      await expect.poll(cells).toEqual(['42'])
      const sent = await sentMessages()
      const closed = sent.find((message) => message.type === 'closeTab')?.tabId
      expect(closed).toBeDefined()
      const ofClosed = sent.filter(
        (message) => message.tabId === closed && (message.type === 'useDatabase' || message.type === 'closeTab')
      )
      expect(ofClosed.map(({ type, database }) => ({ type, database }))).toEqual([
        { type: 'useDatabase', database: 'memory' },
        { type: 'closeTab', database: undefined }
      ])
    } finally {
      await stopHolding()
    }
    await expect.poll(windowDatabase).toBe('shop')
  })

  it('runs a query held back for the last switch when one chosen before it failed', async () => {
    await typeScript('select current_database() as db')
    await holdEngine()
    try {
      await page.getByLabel('Current database').selectOption('memory')
      await page.getByLabel('Current database').selectOption('shop')
      // The first switch fails, as when the database was detached meanwhile. The second is sent
      // after it, and held.
      await releaseEngine('not_there', true)
      await status(/Could not switch to "memory"/)
      expect(await currentDatabase()).toBe('shop')
      await page.keyboard.press('F5')
      await status('Waiting for this query window to switch to "shop".')
      expect(await sentRuns()).toEqual([])
      // The switch it waits for, the last one chosen, succeeds: the failure before it does not count.
      await releaseEngine()
      await expect.poll(cells).toEqual(['shop'])
      await succeeded(page)
      const runs = await sentRuns()
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({ database: 'shop', sql: 'select current_database() as db' })
    } finally {
      await stopHolding()
    }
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
    await succeeded(page)
    expect(await page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['2'])
  })

  it('detaches the database, and runs nothing in the query window that was in it until the file is opened again', async () => {
    await chooseFromMenu('shop', 'Detach (Release File)')
    await status('Detached "shop". Its file is released. 1 query window is still in it')
    await expect.poll(treeText).not.toContain('shop')
    expect(await currentDatabase()).toBe('shop')
    await runScript('create table important(a int)')
    await status('Query completed with errors.')
    expect(await page.getByTestId('messages').innerText()).toContain('"shop" is not attached, so nothing was run')
    expect(await treeText()).not.toContain('main.important')

    await chooseFromMenu('Local', 'Open Database…')
    await status('Opened "shop".')
    await page.locator('.tree-row', { hasText: 'main.items' }).waitFor()
    await runScript('select count(*) as n from items')
    await succeeded(page)
    await expect.poll(cells).toEqual(['2'])

    // Detached, it is not opened again at the next launch, and the window still says which database it is for.
    await chooseFromMenu('shop', 'Detach (Release File)')
    await status('Detached "shop".')
    await expect.poll(treeText).not.toContain('shop')
    await closeForRelaunch(app)
    await launch()
    expect(await currentDatabase()).toBe('shop')
    // What is remembered is asked for before anything is run, so by now it would be listed.
    await runScript('select 1')
    await status('Query completed with errors.')
    expect(await treeText()).not.toContain('shop')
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
    expect(await currentDatabase()).toBe('later')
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
    await succeeded(page)

    // Released again, which is how the next test expects to find it.
    await chooseFromMenu('shop', 'Detach (Release File)')
    await status('Detached "shop".')
    await expect.poll(treeText).not.toContain('shop')
    expect(await currentDatabase()).toBe('shop')
  })

  it('opens an existing database with Ctrl+O', async () => {
    await page.keyboard.press('ControlOrMeta+O')
    await status('Opened "shop".')
    expect(await currentDatabase()).toBe('shop')
    await page.locator('.tree-row', { hasText: 'main.items' }).waitFor()
    // Already open: asking again changes nothing.
    await page.keyboard.press('ControlOrMeta+O')
    await status('"shop" is already open.')
    // Asked for read-only, it is made so, and what would change it fails.
    await clickFileMenu('Open Database Read-Only…')
    await status('"shop" was open read-write, and is now open read-only.')
    await runScript('drop table items')
    await status('Query completed with errors.')
    await page.locator('.tree-row', { hasText: 'main.items' }).waitFor()
    await chooseFromMenu('shop', 'Reopen Read-Write')
    await status('"shop" is now open read-write.')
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
    await succeeded(page)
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
    await succeeded(page)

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
    // Not by the box, which shows the choice at once: only a switch the engine has made is kept.
    await expect.poll(windowDatabase).toBe('memory')
    await closeForRelaunch(app)
    await launch()
    // A database that was not forgotten is listed only once the app has tried to open it again and
    // failed. That it does before it runs anything, so by the end of a query the tree is as it stays.
    await runScript('select 1')
    await succeeded(page)
    expect(await treeText()).not.toContain('shop')
  })
})

describe('a database file that cannot be opened as it is', () => {
  it('is said to be encrypted, with how to open it, or to be incomplete', async () => {
    const quoted = (path: string): string => `'${path.replaceAll("'", "''")}'`
    const encrypted = join(dataDir, 'secret.duckdb')
    const cut = join(dataDir, 'cut.duckdb')
    await runScript(
      `attach ${quoted(encrypted)} as secret (encryption_key 'k'); create table secret.t as select 1 as a; detach secret; ` +
        `attach ${quoted(cut)} as cut; create table cut.t as select range as a from range(1000); detach cut;`
    )
    await succeeded(page)
    writeFileSync(cut, readFileSync(cut).subarray(0, 5000))
    const open = async (path: string): Promise<void> => {
      await app.evaluate(({ dialog }, picked) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [picked] })
      }, path)
      await page.locator('.tree-row').first().click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Open Database…', exact: true }).click()
    }
    try {
      await open(encrypted)
      const attach = `ATTACH ${quoted(encrypted)} (ENCRYPTION_KEY '...')`
      await status(`Could not open "secret.duckdb": This file is encrypted. Open it from a query window with ${attach}.`)
      await open(cut)
      await status('Could not open "cut.duckdb": The file is incomplete or damaged: it ends too early.')
      await runScript(`${attach.replace('...', 'k')}; select a from secret.t; detach secret`)
      await succeeded(page)
    } finally {
      await app.evaluate(({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
      }, databaseFile)
    }
  })
})

describe('database files and the query windows they are opened for', () => {
  const quoted = (path: string): string => `'${path.replaceAll('\\', '/')}'`
  const newWindow = async (): Promise<void> => {
    const count = await queryTabs()
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(queryTabs).toBe(count + 1)
  }

  it('puts the window two files were opened from in the second, and not one gone to meanwhile', async () => {
    const paths = ['slow', 'quick'].map((name) => join(dataDir, `${name}.duckdb`))
    await runScript(paths.map((path, index) => `attach ${quoted(path)} as made${index}; detach made${index};`).join('\n'))
    await succeeded(page)
    // The first file takes as long to open as the test likes.
    await page.evaluate(() => {
      const kept = globalThis as unknown as { letIn?: () => void }
      const post = MessagePort.prototype.postMessage
      MessagePort.prototype.postMessage = function (this: MessagePort, message: unknown, ...rest: unknown[]) {
        const send = (): void => (post as (...args: unknown[]) => void).call(this, message, ...rest)
        if ((message as { type?: unknown } | null)?.type !== 'attach' || kept.letIn) return send()
        kept.letIn = () => {
          MessagePort.prototype.postMessage = post
          send()
        }
      }
    })
    await app.evaluate(({ dialog }, filePaths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
    }, paths)
    await page.keyboard.press('ControlOrMeta+O')
    await page.waitForFunction(() => (globalThis as unknown as { letIn?: unknown }).letIn !== undefined)
    await newWindow()
    await page.evaluate(() => (globalThis as unknown as { letIn: () => void }).letIn())
    await status('Opened "quick".')
    expect(await currentDatabase()).toBe('memory')
    await page.keyboard.press('Control+Tab')
    await expect.poll(currentDatabase).toBe('quick')
    await page.keyboard.press('Control+Tab')
  })

  it('runs nothing in another file that has the name of the database of a window that has not run yet', async () => {
    const shops = ['here', 'there'].map((name) => join(dataDir, `${name}.duckdb`))
    const made = shops.map((path, index) => `attach ${quoted(path)} as made${index}; create table made${index}.t as select 1 as n; detach made${index};`)
    await runScript([...made, `attach ${quoted(shops[0])} as stock;`].join('\n'))
    await succeeded(page)
    await chooseFromMenu('stock', 'New Query')
    await expect.poll(currentDatabase).toBe('stock')
    // By a script in the window before it, so that the one that has the name after it is another one.
    await page.keyboard.press('Control+Shift+Tab')
    await expect.poll(currentDatabase).toBe('memory')
    await runScript(`detach stock; attach ${quoted(shops[1])} as stock;`)
    await succeeded(page)
    // The page hears which file has the name now after the run has ended, and that is the one the next launch opens.
    await page.locator('.tree-row[title$="there.duckdb"]').waitFor()
    await page.keyboard.press('Control+Tab')
    await expect.poll(currentDatabase).toBe('stock')
    await runScript('update t set n = 2')
    await status('Query completed with errors.')
    expect(await page.getByTestId('messages').innerText()).toContain('another database attached under its name since, so nothing was run.')

    // Also after a restart, for which the window's file is kept. In a window made for the file there now, it runs.
    await closeForRelaunch(app)
    await launch()
    expect(await currentDatabase()).toBe('stock')
    await runScript('update t set n = 2')
    await status('Query completed with errors.')
    await page.locator('.tree-label', { hasText: /^stock$/ }).waitFor()
    await chooseFromMenu('stock', 'New Query')
    await runScript('select n from t')
    await succeeded(page)
    expect(await cells()).toEqual(['1'])

    // Reopened, it is the same database still, also for a window that has not run since.
    await chooseFromMenu('stock', 'New Query')
    await chooseFromMenu('stock', 'Reopen Read-Only')
    await status('"stock" is now open read-only.')
    await runScript('select n from t')
    await succeeded(page)
    expect(await cells()).toEqual(['1'])
  })
})
