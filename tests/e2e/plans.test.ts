/** Graphical query plans in the real app. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, launchApp, runToEnd } from './app'

const root = resolve(__dirname, '../..')
/** Include Actual Execution Plan's key. On macOS Cmd+M minimizes the window, so it is Cmd+Shift+M there. */
const ACTUAL_PLAN_KEY = process.platform === 'darwin' ? 'Meta+Shift+M' : 'Control+M'

let app: ElectronApplication
let page: Page
let userData: string

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const paneTabs = (): Promise<string[]> => page.locator('.pane-tabs [role="tab"]').allInnerTexts()
const selectedPane = (): Promise<string> => page.locator('.pane-tabs [role="tab"][aria-selected="true"]').innerText()
const nodeTitles = (): Promise<string[]> => page.locator('.plan-node-title').allInnerTexts()

async function type(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(sql)
}

async function execute(sql: string): Promise<void> {
  await type(sql)
  await runToEnd(page)
  await status(/Query executed successfully|Query completed with errors/)
}

/** Whether Query > Include Actual Execution Plan is ticked in the menu. */
const menuTicked = (): Promise<boolean> =>
  app.evaluate(({ Menu }) => {
    const query = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'Query')!
    return query.submenu!.items.find((item) => item.label.replace('&', '') === 'Include Actual Execution Plan')!.checked
  })

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
  await execute('create table plan_t as select range as id, range % 10 as g from range(5000)')
})

afterAll(() => closeAndRemove(app, userData))

describe('Execution plans', () => {
  it('has no plan tab until a plan is asked for', async () => {
    expect(await paneTabs()).toEqual(['Results', 'Messages'])
  })

  it('draws the estimated plan with Ctrl+L and runs nothing', async () => {
    await type('delete from plan_t; select g, count(*) from plan_t where id > 5 group by g')
    await page.keyboard.press('ControlOrMeta+L')
    await page.getByTestId('plans').waitFor()
    await status('Estimated plan displayed. No statement was executed.')
    expect(await page.locator('.status-bar').innerText()).not.toMatch(/\brows?\b/)
    expect(await selectedPane()).toBe('Execution Plan')
    await expect.poll(() => page.locator('.plan').count()).toBe(2)
    expect(await page.locator('.plan-head-title').allInnerTexts()).toEqual(['Query 1 (line 1): estimated plan', 'Query 2 (line 1): estimated plan'])
    const second = page.locator('.plan').nth(1)
    expect(await second.locator('.plan-node-title').allInnerTexts()).toContain('Seq Scan')
    expect(await second.locator('.plan-node', { hasText: 'Seq Scan' }).innerText()).toContain('memory.main.plan_t')
    // One line into each operator but the first.
    expect(await second.locator('.plan-lines > path').count()).toBe((await second.locator('.plan-node').count()) - 1)
    await page.getByRole('tab', { name: 'Messages' }).click()
    expect(await page.getByTestId('messages').innerText()).toContain('2 estimated plans; no statement was executed')
    // The delete was not run.
    await execute('select count(*) as n from plan_t')
    await page.locator('.grid-cell', { hasText: /^5000$/ }).first().waitFor()
    expect(await paneTabs()).toEqual(['Results', 'Messages'])
  })

  it('shows what is known about the operator that is clicked', async () => {
    await type('select g, count(*) from plan_t where id > 5 group by g')
    await page.getByRole('button', { name: 'Estimated Plan' }).click()
    await page.getByTestId('plans').waitFor()
    const details = page.getByTestId('plan-details')
    const first = (await nodeTitles())[0]
    expect(await details.locator('.plan-details-title').innerText()).toBe(first)
    await page.locator('.plan-node', { hasText: 'Seq Scan' }).click()
    expect(await details.locator('.plan-details-title').innerText()).toBe('Seq Scan')
    const text = await details.innerText()
    expect(text).toContain('memory.main.plan_t')
    expect(text).toContain('Estimated rows')
    expect(text).not.toContain('Actual rows')
    expect(await page.locator('.plan-node[aria-pressed="true"]').count()).toBe(1)
  })

  it('adds actual plans to an execution once Include Actual Execution Plan is on', async () => {
    expect(await menuTicked()).toBe(false)
    await page.keyboard.press(ACTUAL_PLAN_KEY)
    await expect.poll(menuTicked).toBe(true)
    expect(await page.getByRole('button', { name: 'Actual Plan' }).getAttribute('aria-pressed')).toBe('true')

    // From the results: on Execution Plan, where the last test left it, a run stays there.
    await page.getByRole('tab', { name: 'Results' }).click()
    await execute('select g, count(*) as n from plan_t where id >= 1000 group by g order by g')
    // The results stay in front; the plan is a tab beside them.
    expect(await paneTabs()).toEqual(['Results', 'Messages', 'Execution Plan'])
    expect(await selectedPane()).toBe('Results')
    await page.locator('.grid-cell', { hasText: /^400$/ }).first().waitFor()
    await page.getByRole('tab', { name: 'Execution Plan' }).click()
    expect(await page.locator('.plan-head-title').innerText()).toMatch(/^Query 1: actual plan, [\d.]+ (µs|ms|s) elapsed$/)
    const scan = page.locator('.plan-node', { hasText: 'Seq Scan' })
    expect(await scan.innerText()).toContain('4,000 rows')
    await scan.click()
    const text = await page.getByTestId('plan-details').innerText()
    expect(text).toMatch(/Actual rows\s+4,000/)
    expect(text).toContain('Time, all threads together')
    expect(await nodeTitles()).not.toContain('Result Collector')
  })

  it('says which statement a plan is of, and why another has none', async () => {
    await execute('select count(*) as n from plan_t; select sum(id) as total from plan_t')
    await page.getByRole('tab', { name: 'Execution Plan' }).click()
    await page.locator('.plan-head-title', { hasText: 'Query 2 (line 1): actual plan' }).waitFor()
    expect(await page.locator('.plan').count()).toBe(1)
    await page.getByRole('tab', { name: 'Messages' }).click()
    await page.getByTestId('messages').getByText('(no actual plan for query 1 (line 1): DuckDB ran it without one)').waitFor()
  })

  it('goes to the statement of a plan, or of one without a plan, by its line', async () => {
    const cursor = (): Promise<string> => page.locator('.monaco-editor .line-numbers.active-line-number').innerText()
    await execute('select count(*) as n from plan_t;\n\nselect sum(id) as total from plan_t;\nselect max(id) as most from plan_t where g = 3')
    await page.getByRole('tab', { name: 'Execution Plan' }).click()
    const link = page.locator('.plan-head').getByRole('link', { name: 'line 3', exact: true })
    await link.focus()
    await page.keyboard.press('Enter')
    await expect.poll(cursor).toBe('3')
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest('.monaco-editor') !== null)).toBe(true)
    await page.getByRole('tab', { name: 'Messages' }).click()
    await page.getByTestId('messages').locator('.message', { hasText: 'no actual plan for query 1' }).getByRole('link').click()
    await expect.poll(cursor).toBe('1')
  })

  it('keeps each of several plans at its height and place whichever operator is chosen', async () => {
    const wide = 'select g, count(*) as n, sum(id) as s, max(id) as m from plan_t where id > 5 and g <> 2 group by g order by n, s'
    await execute(`select 1 as a from plan_t where id = 3;\n${wide};\nselect id from plan_t where id > 4000 order by g`)
    await page.getByRole('tab', { name: 'Execution Plan' }).click()
    await expect.poll(() => page.locator('.plan').count()).toBe(3)
    const heights = (): Promise<number[]> => page.locator('.plan').evaluateAll((plans) => plans.map((plan) => (plan as HTMLElement).offsetHeight))
    const before = await heights()
    const nodes = page.locator('.plan').nth(1).locator('.plan-node')
    expect(await nodes.count()).toBeGreaterThan(3)
    for (let index = 0; index < (await nodes.count()); index++) {
      await nodes.nth(index).click()
      expect(await nodes.nth(index).getAttribute('aria-pressed')).toBe('true')
      expect(await heights()).toEqual(before)
    }
  })

  it('begins the details of an operator with its name, however far those of the one before were scrolled', async () => {
    const second = page.locator('.plan').nth(1)
    const [scan, group] = [second.locator('.plan-node', { hasText: 'Seq Scan' }), second.locator('.plan-node', { hasText: 'Group By' })]
    const details = second.getByTestId('plan-details')
    const scrolled = (): Promise<number> => details.evaluate((element) => element.scrollTop)
    await scan.click()
    await details.evaluate((element) => element.scrollTo(0, element.scrollHeight))
    expect(await scrolled()).toBeGreaterThan(0)
    await group.click()
    await details.locator('.plan-details-title', { hasText: 'Group By' }).waitFor()
    expect(await scrolled()).toBe(0)
  })

  it('keeps them at their height also in a pane so narrow that the details are under the diagram', async () => {
    const zoom = (width: number | null): Promise<void> =>
      app.evaluate(({ BrowserWindow }, wanted) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.webContents.setZoomFactor(wanted === null ? 1 : window.getContentSize()[0] / wanted)
      }, width)
    const second = page.locator('.plan').nth(1)
    const isUnder = (): Promise<boolean> =>
      second.evaluate((plan) => {
        const [diagram, details] = ['.plan-diagram', '.plan-details'].map((part) => plan.querySelector(part)!.getBoundingClientRect())
        return details.top >= diagram.bottom - 1
      })
    // The highest the results can be, which the page works out anew after the window has another size: only then do the
    // plans have the height that they keep.
    const most = (): Promise<string | null> => page.getByRole('separator', { name: 'Results height' }).getAttribute('aria-valuemax')
    const mostBefore = await most()
    expect(await isUnder()).toBe(false)
    await zoom(500)
    await expect.poll(isUnder).toBe(true)
    await expect.poll(most).not.toBe(mostBefore)
    const heights = (): Promise<number[]> => page.locator('.plan').evaluateAll((plans) => plans.map((plan) => (plan as HTMLElement).offsetHeight))
    const before = await heights()
    const nodes = second.locator('.plan-node')
    for (let index = 0; index < (await nodes.count()); index++) {
      // By the keyboard's way in: in so little room a click may first have to scroll two panes.
      await nodes.nth(index).focus()
      await expect.poll(() => nodes.nth(index).getAttribute('aria-pressed')).toBe('true')
      expect(await heights()).toEqual(before)
    }
    await zoom(null)
    await expect.poll(isUnder).toBe(false)
    // A click of the next test would otherwise land in what is still being moved.
    await expect.poll(most).toBe(mostBefore)
  })

  it('says in the status bar when a run gave no plan at all', async () => {
    await execute('select count(*) as every_row from plan_t')
    await status('Query executed successfully, without an actual plan: see Messages.')
    expect(await paneTabs()).toEqual(['Results', 'Messages'])
  })

  it('counts the rows of a union and of a WITH that DuckDB does not', async () => {
    await execute('with c as materialized (select id, g from plan_t) select id from c where id < 100 union all select g from c where id < 50')
    await page.getByRole('tab', { name: 'Execution Plan' }).click()
    await page.locator('.plan-node', { hasText: 'Union' }).waitFor()
    for (const name of ['Cte', 'Union']) {
      const box = page.locator('.plan-node').filter({ has: page.locator('.plan-node-title', { hasText: new RegExp(`^${name}$`) }) })
      expect(await box.innerText(), name).toContain('150 rows')
    }
  })

  it('stops adding plans when it is turned off again, from the menu', async () => {
    await app.evaluate(({ Menu, BrowserWindow }) => {
      const query = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'Query')!
      const item = query.submenu!.items.find((entry) => entry.label.replace('&', '') === 'Include Actual Execution Plan')!
      item.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
    })
    await expect.poll(menuTicked).toBe(false)
    await expect.poll(() => page.getByRole('button', { name: 'Actual Plan' }).getAttribute('aria-pressed')).toBe('false')
    await execute('select 7 as seven')
    await page.locator('.grid-cell', { hasText: /^7$/ }).first().waitFor()
    expect(await paneTabs()).toEqual(['Results', 'Messages'])
    expect(await selectedPane()).toBe('Results')
  })

  it('shows the results pane again for a plan when it was put away', async () => {
    await type('select 1')
    await page.keyboard.press('ControlOrMeta+R')
    await page.locator('.results-pane').waitFor({ state: 'detached' })
    await page.keyboard.press('ControlOrMeta+L')
    await page.getByTestId('plans').waitFor()
  })

  it('tells a screen reader which operator feeds which', async () => {
    await type('select g, count(*) from plan_t where id > 5 group by g')
    // To its end: the pane shows plans already, so this one is there before the run is over, and until then the next is refused.
    await runToEnd(page, () => page.keyboard.press('ControlOrMeta+L'))
    await page.getByTestId('plans').waitFor()
    const labels = await page.locator('.plan-node').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label') ?? ''))
    expect(labels[0]).toMatch(/, the result$/)
    expect(labels.slice(1).every((label) => / to [A-Z]/.test(label))).toBe(true)
  })

  it('tells what the script itself would make from an error', async () => {
    await type('create temp table made_here as select * from plan_t;\nselect g from made_here')
    await runToEnd(page, () => page.keyboard.press('ControlOrMeta+L'))
    await status('Estimated plan displayed, but not for every statement: see Messages.')
    expect(await page.locator('.status-bar.status-error').count()).toBe(0)
    await page.getByRole('tab', { name: 'Messages' }).click()
    const said = page.locator('.message', { hasText: 'made_here is made by the statement at line 1' })
    expect(await said.innerText()).not.toContain('Did you mean')
    expect(await page.locator('.message.is-error').count()).toBe(0)
    await said.getByRole('link', { name: 'line 1' }).click()
    await expect.poll(() => page.locator('.monaco-editor .line-numbers.active-line-number').innerText()).toBe('1')
  })

  it('says why a statement has no estimated plan', async () => {
    await type('select * from no_such_plan_table')
    await page.keyboard.press('ControlOrMeta+L')
    await status('Estimated plan completed with errors. No statement was executed.')
    expect(await selectedPane()).toBe('Messages')
    expect(await page.getByTestId('messages').innerText()).toContain('No plan for: select * from no_such_plan_table')
  })
})
