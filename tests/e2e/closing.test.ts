/**
 * Closing the real app: silently when nothing would be lost, after one
 * question when something would, and with every database file written and
 * released. The native question is replaced by a stub that gives a prepared
 * answer and remembers what was asked.
 *
 * Every test launches the app for itself, and whatever it leaves running is
 * closed after it, so a test that fails does not leave a window for the next
 * one to stumble over. What the tests do share is on disk: the first one makes
 * the database and writes the rows that the later ones count.
 */
import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { closeApp, launchApp, removeFolders, runToEnd } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
/** The app the test under way launched. It is closed after the test if the test did not see to that. */
let launched: ElectronApplication | undefined
let page: Page
let userData: string
let dataDir: string
let databaseFile: string
/** Resolves when the app's process has ended. */
let exited: Promise<void>
/** Whether it has. */
let hasExited: boolean

interface Asked {
  asked?: { message: string; detail: string }[]
  /** While set, an answer is held back until it settles. */
  hold?: Promise<void>
  release?: () => void
}

/**
 * Starts the app. The question before closing is answered with these buttons, one
 * after the other and the last one from then on: 0 Close Anyway, 1 Cancel.
 */
const launch = (...buttons: number[]): Promise<void> => start(buttons, userData, false)

/** As `launch`, with a profile of its own, and asking about tables in memory if `asksAboutMemory` says so. */
async function start(buttons: number[], profile: string, asksAboutMemory: boolean): Promise<void> {
  const options = {
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: profile }
  }
  app = await launchApp(options, asksAboutMemory)
  launched = app
  const child = app.process()
  hasExited = false
  exited = new Promise((done) =>
    child.once('exit', () => {
      hasExited = true
      done()
    })
  )
  await app.evaluate(
    ({ dialog }, { path, responses }) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
      const state = globalThis as Asked
      state.asked = []
      dialog.showMessageBox = (async (_window: unknown, options: { message: string; detail?: string }) => {
        state.asked!.push({ message: options.message, detail: options.detail ?? '' })
        const response = responses.length > 1 ? responses.shift()! : responses[0]
        await state.hold
        return { response, checkboxChecked: false }
      }) as unknown as typeof dialog.showMessageBox
    },
    { path: databaseFile, responses: buttons }
  )
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await page.locator('.status-bar', { hasText: 'DuckDB v' }).waitFor()
}

const frontTitle = (): Promise<string> => page.locator('.doc-tab.is-active .doc-tab-name').innerText()
const asked = (): Promise<{ message: string; detail: string }[]> => app.evaluate(() => (globalThis as Asked).asked ?? [])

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

/** What the window's close button does. */
const closeWindow = (): Promise<void> => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())

/** File > Exit. The answer may never come: the app is on its way out. */
const quit = (): void => void app.evaluate(({ app }) => app.quit()).catch(() => undefined)

/**
 * Holds back the answers to questions asked from now on, until `releaseAnswers`.
 * An app told to close anyway ends soon after, and can then no longer be asked
 * what it asked: so the question is counted first, and answered after.
 */
const holdAnswers = (): Promise<void> =>
  app.evaluate(() => {
    const state = globalThis as Asked
    state.hold = new Promise((done) => (state.release = done))
  })

const releaseAnswers = (): Promise<void> => app.evaluate(() => (globalThis as Asked).release?.())

/** What `read` gives, or `gone` once the app has ended, which it may do while it is being asked. */
async function unlessGone<T>(read: () => Promise<T>, gone: T): Promise<T> {
  if (hasExited) return gone
  try {
    return await read()
  } catch (error) {
    if (hasExited) return gone
    throw error
  }
}

const windowCount = (): Promise<number> => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)

beforeAll(() => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  dataDir = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-data-'))
  databaseFile = join(dataDir, 'ledger.duckdb')
})

// The app allows one instance for each profile: one that is left running would make the next launch quit at once.
afterEach(async () => {
  const left = launched
  launched = undefined
  await closeApp(left)
})

afterAll(() => removeFolders(userData, dataDir))

describe('closing the app with tables in memory', () => {
  it('asks first, and not once they are saved to a file', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
    const databases = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-data-'))
    try {
      await start([1], profile, true)
      await app.evaluate(({ dialog }, path) => {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
      }, join(databases, 'kept.duckdb'))
      await runScript('create table precious as select 1 as i')
      // Listed once the engine has read what is in memory, which is what it goes by.
      await page.locator('.tree-row', { hasText: 'main.precious' }).waitFor()
      await closeWindow()
      await expect.poll(async () => (await asked()).length).toBe(1)
      expect((await asked())[0].detail).toMatch(/^The memory database has 1 table, which is lost/)
      expect(await windowCount()).toBe(1)

      await page.locator('.tree-row', { hasText: 'memory' }).first().click({ button: 'right' })
      // It is copied by a run in a query window of its own, and until that is there the status bar tells of the run before.
      await runToEnd(page, () => page.getByRole('menuitem', { name: 'Save to Database File…', exact: true }).click())
      await page.locator('.explorer-tree .tree-label', { hasText: /^kept$/ }).waitFor()
      await page.locator('.status-bar', { hasText: 'Saved memory to "kept.duckdb".' }).waitFor()
      await expect.poll(() => page.locator('.tree-row', { hasText: 'main.precious' }).count()).toBe(2)
      // Cancel is still the answer, so the app ends only if it does not ask. Not by its window, which on macOS it outlives.
      quit()
      await exited
    } finally {
      await closeApp(app)
      removeFolders(profile, databases)
    }
  })
})

describe('closing the app', () => {
  it('quits without a question when nothing is at risk, and leaves no .wal file behind', async () => {
    await launch(1)
    await page.locator('.tree-row', { hasText: 'Local' }).first().click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'New Database…', exact: true }).click()
    await page.locator('.status-bar', { hasText: 'Opened "ledger".' }).waitFor()
    await runScript('create table entries as select * from range(1000) r(id); insert into entries values (-1);')
    // Unsaved query text is no reason to ask: it is there again at the next launch.
    await typeScript('select count(*) as n from entries')
    expect(existsSync(`${databaseFile}.wal`)).toBe(true)

    // The stub answers Cancel, so the app only ends if the question is never asked.
    quit()
    await exited
    expect(existsSync(databaseFile)).toBe(true)
    expect(existsSync(`${databaseFile}.wal`)).toBe(false)
  })

  it('has the query text and the committed rows at the next launch', async () => {
    await launch(1)
    await page.locator('.tree-label', { hasText: /^ledger$/ }).waitFor()
    await page.locator('.monaco-editor').first().click()
    await runToEnd(page)
    await page.locator('.status-bar', { hasText: 'Query executed successfully.' }).waitFor()
    await expect.poll(() => page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['1001'])
  })

  it('asks once before closing with a transaction open, and stays open on Cancel', async () => {
    await launch(1)
    await page.locator('.tree-label', { hasText: /^ledger$/ }).waitFor()
    await runScript('begin; insert into entries values (-2);')
    await closeWindow()
    await expect.poll(async () => (await asked()).length).toBe(1)
    const [question] = await asked()
    expect(question.message).toBe('Close Query Workshop?')
    expect(question.detail).toBe(`1 query window has an open transaction: ${await frontTitle()}. It will be rolled back.`)
    expect(await windowCount()).toBe(1)

    // The transaction is still there to be committed.
    await runScript('commit; select count(*) as n from entries;')
    await expect.poll(() => page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['1002'])
  })

  it('closes without a question once the transaction has ended', async () => {
    await launch(1)
    await page.locator('.tree-label', { hasText: /^ledger$/ }).waitFor()
    await runScript('begin; delete from entries where id = -2; rollback;')
    // The stub answers Cancel, so the app only ends if the question is never asked.
    quit()
    await exited
    expect(existsSync(`${databaseFile}.wal`)).toBe(false)
  })

  it('asks before closing with a query running, also on quitting, and closes on Close Anyway', async () => {
    await launch(1, 1, 0)
    // The database the earlier tests left open is opened again at launch, and quitting while that
    // is under way is asked about too: this question is only about the running query.
    await page.locator('.tree-label', { hasText: /^ledger$/ }).waitFor()
    // Long enough to be running still at the last question, however long the steps up to it take.
    await typeScript('select count(*) from range(10000000000000) t(i) where i % 7 = 3')
    await page.keyboard.press('F5')
    await page.locator('.status-bar', { hasText: 'Executing query…' }).waitFor()
    const question = { message: 'Close Query Workshop?', detail: `1 query window is running a query: ${await frontTitle()}. It will be cancelled.` }
    await closeWindow()
    await expect.poll(async () => (await asked()).length).toBe(1)
    expect(await asked()).toEqual([question])
    expect(await windowCount()).toBe(1)

    // File > Exit asks the same, and Cancel keeps the app and the query going.
    quit()
    await expect.poll(async () => (await asked()).length).toBe(2)
    expect(await asked()).toEqual([question, question])
    expect(await windowCount()).toBe(1)
    await page.locator('.status-bar', { hasText: 'Executing query…' }).waitFor()

    // Asked again, and this time the answer is to close: the query is cancelled and the app ends.
    await holdAnswers()
    quit()
    await expect.poll(async () => (await asked()).length).toBe(3)
    expect(await asked()).toEqual([question, question, question])
    void releaseAnswers().catch(() => undefined)
    await exited
  })

  it('is not held up by a results file on a drive that has stopped answering', async () => {
    await launch(0)
    await runScript('select 1 as a')
    // From here a write to a file has no answer until the test gives one, as on a network drive that is gone.
    await app.evaluate(async ({ dialog }, path) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
      const state = globalThis as { answer?: () => void; writing?: boolean }
      const answered = new Promise<void>((done) => (state.answer = done))
      const files = process.getBuiltinModule('node:fs/promises')
      const open = files.open
      files.open = async (...args) => {
        const file = await open(...args)
        const [write, close] = [file.write.bind(file), file.close.bind(file)]
        let writing: Promise<unknown> = Promise.resolve()
        file.write = ((...what: Parameters<typeof write>) => {
          state.writing = true
          return (writing = answered.then(() => write(...what)))
        }) as unknown as typeof file.write
        // A file is closed only once what is being written to it has been.
        file.close = () => writing.then(close, close)
        return file
      }
    }, join(dataDir, 'results.csv'))
    await page.locator('.grid-row .grid-cell').first().click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Save Results As…' }).click()
    await expect.poll(() => readdirSync(dataDir).filter((name) => name.endsWith('.part')).length).toBe(1)
    // The file is there before anything is written to it, and until then nothing holds the app up.
    await expect.poll(() => app.evaluate(() => (globalThis as { writing?: boolean }).writing)).toBe(true)

    // The answer is Close Anyway. The window used to stay up, and the engine to go on, until the drive answered.
    quit()
    const windowShown = (): Promise<boolean> =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((window) => window.isVisible()))
    await expect.poll(() => unlessGone(windowShown, false)).toBe(false)
    const engineRuns = (): Promise<boolean> =>
      app.evaluate(({ app }) => app.getAppMetrics().some((metric) => metric.name === 'Query Workshop Engine'))
    await expect.poll(() => unlessGone(engineRuns, false)).toBe(false)
    void app.evaluate(() => (globalThis as { answer?: () => void }).answer?.()).catch(() => undefined)
    await exited
    expect(readdirSync(dataDir).filter((name) => name.startsWith('results'))).toEqual([])
  })
})
