/**
 * The log of the real app: what it has after a crash of the engine and an orderly end, that it has
 * nothing of the user's in it, and how the Help menu leads to it. Also what only the real app can
 * show of its menu.
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, closeForRelaunch, launchApp, runToEnd } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string

const log = (): string => readFileSync(join(userData, 'logs', 'queryworkshop.log'), 'utf8')

/** Runs a script to its end: with a run still under way, the app would ask before it closes. */
async function run(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(sql)
  await runToEnd(page)
}

/** Clicks an item of the application menu. */
const choose = (menu: string, label: string): Promise<void> =>
  app.evaluate(
    ({ Menu }, [menu, label]) => {
      const items = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === menu)!.submenu!.items
      items.find((item) => item.label.replace('&', '') === label)!.click()
    },
    [menu, label]
  )

/** The engine's process, or null while there is none. */
const enginePid = (): Promise<number | null> =>
  app.evaluate(({ app }) => app.getAppMetrics().find((metric) => metric.name === 'Query Workshop Engine')?.pid ?? null)

/**
 * What `waited` gives, or a failure that names `what` once it has taken `ms`. An evaluation in the
 * app has no time limit of its own, and one that never ends would otherwise only show as the
 * test's own time running out, with nothing to say which step it was stuck on.
 */
async function step<T>(what: string, waited: Promise<T>, ms = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new Error(`Waited ${ms / 1000} s for ${what}, in vain.`)), ms)
  })
  try {
    return await Promise.race([waited, late])
  } finally {
    clearTimeout(timer)
  }
}

/** Where the page keeps what it was told of the engine's end, for the test to ask for after the kill. */
type Listening = typeof globalThis & { engineEnded?: Promise<string> }

beforeAll(async () => {
  userData = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-')))
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await page.locator('.status-bar', { hasText: 'DuckDB v' }).waitFor()
})

afterAll(() => closeAndRemove(app, userData))

describe('the menu as the system shows it', () => {
  it.skipIf(process.platform === 'darwin')('has no letter twice in a menu, those of the items Electron names included', async () => {
    const menus = await app.evaluate(({ Menu }) =>
      Menu.getApplicationMenu()!.items.map((menu) => ({ menu: menu.label, labels: menu.submenu!.items.filter((item) => item.visible).map((item) => item.label) }))
    )
    const letter = (label: string): string | undefined => /(?:^|[^&])(?:&&)*&([^&])/.exec(label)?.[1].toLowerCase()
    expect(menus.length).toBeGreaterThanOrEqual(5)
    for (const { menu, labels } of menus) {
      const marked = labels.flatMap((label) => letter(label) ?? [])
      // An item with none marked is found by its first letter, unless another has that one marked.
      const first = labels.filter((label) => label !== '' && !letter(label)).map((label) => label[0].toLowerCase())
      expect({ menu, twice: marked.filter((each, index) => marked.indexOf(each) !== index || first.includes(each)) }).toEqual({ menu, twice: [] })
    }
  })

  it('leads to the folder of the log, and to a report that names the version', async () => {
    await app.evaluate(({ shell }) => {
      const state = globalThis as { opened?: string[] }
      state.opened = []
      shell.openPath = async (path) => {
        state.opened!.push(path)
        return ''
      }
      shell.openExternal = async (url) => void state.opened!.push(url)
    })
    const opened = (): Promise<string[]> => app.evaluate(() => (globalThis as { opened?: string[] }).opened!)
    await choose('Help', 'Open Log Folder')
    // Not where the user's own log is: this is a profile for tests.
    await expect.poll(opened).toEqual([join(userData, 'logs')])
    await choose('Help', 'Report a Problem')
    await expect.poll(async () => (await opened()).length).toBe(2)
    const report = new URL((await opened())[1]).searchParams.get('body')!
    expect(report).toContain(`Query Workshop ${await app.evaluate(({ app }) => app.getVersion())} on `)
  })
})

describe('the engine', () => {
  it('that is killed is told of with how it ended, noted in the log, and started again', async () => {
    // The page listens before the engine is killed, not meanwhile. The first evaluation in the page's
    // own world takes Playwright two trips to the page, the kill none, and on a slow machine the page can
    // be told before it listens, and then waits for ever for news that has come and gone.
    await step(
      'the page to listen for the end of the engine',
      page.evaluate(() => {
        const listening: Listening = globalThis
        listening.engineEnded = new Promise<string>((done) => window.queryWorkshop.onEngineExited(done))
      })
    )
    const pid = await step("the engine's process", enginePid())
    expect(pid, 'the engine was not running').not.toBeNull()
    await step('the engine to be killed', app.evaluate((_electron, pid) => process.kill(pid, 'SIGKILL'), pid!))
    const told = await step('the page to be told the engine ended', page.evaluate(() => (globalThis as Listening).engineEnded!))
    expect(told).toMatch(/^exit code \d+/)
    await expect.poll(log, { message: 'the log to say the engine ended' }).toMatch(/Engine ended by itself, exit code \d+/)
    await run('select 7 * 6 as answer')
    await page.locator('.status-bar', { hasText: 'Query executed successfully.' }).waitFor()
    const again = await step("the new engine's process", enginePid())
    expect(again, 'the engine was not started again').not.toBeNull()
    expect(again, 'the engine was not started again').not.toBe(pid)
  })

  it('has none of what DuckDB prints when asked to, which names the tables and columns and has the SQL', async () => {
    await run(
      "create table clients_zz (ssn_zz varchar); insert into clients_zz values ('Smith');\n" +
        "pragma enable_profiling = 'query_tree';\nselect ssn_zz from clients_zz order by ssn_zz;\n" +
        // A name with the mark the engine's own lines once had, which profiling prints.
        'select 44 as "\u001eQW: marked_zz";\npragma disable_profiling;\n' +
        "call enable_logging('QueryLog', storage = 'stdout');\nselect ssn_zz from clients_zz where ssn_zz = 'Smith';\ncall disable_logging();\n" +
        'select 4242 + 1 as n'
    )
    await page.getByText('4243', { exact: true }).waitFor()
  })
})

describe('the main process', () => {
  it('has an error nobody caught in the log, and Electron still says it as it always did', async () => {
    const shown = await app.evaluate(async ({ dialog }) => {
      const box = new Promise<string>((done) => (dialog.showErrorBox = (title) => done(title)))
      setTimeout(() => {
        throw new Error('Could not open "patients"')
      })
      return box
    })
    expect(shown).toContain('JavaScript error')
    await expect.poll(log).toMatch(/Uncaught in the main process: Error: Could not open …\n\s+at /)
    await app.evaluate(() => void Promise.reject(new Error('Refused by "patients"')))
    await expect.poll(log).toMatch(/Unhandled rejection in the main process: Error: Refused by …\n\s+at /)
    expect(log()).not.toContain('patients')
  })
})

describe('the log', () => {
  it('begins with the versions, and has an orderly end to its last line', async () => {
    await closeForRelaunch(app)
    const lines = log().trimEnd().split('\n')
    expect(lines[0]).toMatch(
      /^\d{4}-\d\d-\d\dT[\d:.]+Z Query Workshop \S+ started on (Windows|macOS|Linux) \S+ \(\w+\), with Electron \d+\.\S+ and DuckDB \d+\.\S+\.$/
    )
    expect(log().match(/Engine started, process \d+\./g)).toHaveLength(2)
    expect(lines.at(-2)).toMatch(/Quitting\.$/)
    expect(lines.at(-1)).toMatch(/Engine ended as asked, exit code 0\.$/)
  })

  it('has nothing of what was worked on, nor who it was', () => {
    expect(log()).not.toMatch(/select|answer|range\(|clients_zz|ssn_zz|marked_zz|Smith/i)
    expect(log()).not.toContain(homedir())
    expect(existsSync(join(userData, 'logs', 'queryworkshop.old.log'))).toBe(false)
  })
})
