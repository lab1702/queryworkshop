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
import { closeAndRemove, closeForRelaunch, launchApp } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string

const log = (): string => readFileSync(join(userData, 'logs', 'queryworkshop.log'), 'utf8')

async function run(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(sql)
  await page.keyboard.press('F5')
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
      Menu.getApplicationMenu()!.items.map((menu) => ({ menu: menu.label, labels: menu.submenu!.items.map((item) => item.label) }))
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
    const told = page.evaluate(() => new Promise<string>((done) => window.queryWorkshop.onEngineExited(done)))
    const pid = (await enginePid())!
    await app.evaluate((_electron, pid) => process.kill(pid, 'SIGKILL'), pid)
    expect(await told).toMatch(/^exit code \d+/)
    await expect.poll(log).toMatch(/Engine ended by itself, exit code \d+/)
    await run('select 7 * 6 as answer')
    await page.locator('.status-bar', { hasText: 'Query executed successfully.' }).waitFor()
    expect(await enginePid()).not.toBe(pid)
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
