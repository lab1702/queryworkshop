/**
 * Launches the built app and drives it like a user: type a query, press F5,
 * read the grid. Run with `npm run test:e2e` (builds first).
 */
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, launchApp } from './app'

const root = resolve(__dirname, '../..')
const screenshots = join(root, 'test-results')

let app: ElectronApplication
let page: Page
let userData: string
const consoleErrors: string[] = []

async function replaceScript(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(sql)
}

/**
 * Waits until the active tab's saved text (written shortly after each edit) is
 * `expected`. The editor uses the platform's line endings, so those are ignored.
 */
async function expectScript(expected: string): Promise<void> {
  await page.waitForFunction((text) => {
    const saved = JSON.parse(localStorage.getItem('querywright.tabs') ?? '{}') as { activeId?: string }
    return localStorage.getItem(`querywright.sql.${saved.activeId}`)?.replace(/\r\n/g, '\n') === text
  }, expected)
}

beforeAll(async () => {
  mkdirSync(screenshots, { recursive: true })
  userData = mkdtempSync(join(tmpdir(), 'querywright-e2e-'))
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERYWRIGHT_USER_DATA: userData }
  })
  page = await app.firstWindow()
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(String(error)))
  await page.locator('.monaco-editor').first().waitFor()
  await page.locator('.status-bar', { hasText: 'DuckDB v' }).waitFor()
})

afterAll(() => closeAndRemove(app, userData))

describe('Querywright', () => {
  it('connects to an in-memory database on launch', async () => {
    await page.locator('.status-bar', { hasText: 'memory' }).waitFor()
    await expect.poll(() => page.getByLabel('Current database').inputValue()).toBe('memory')
    await page.locator('.explorer-tree .tree-label', { hasText: /^memory$/ }).waitFor()
  })

  it('runs the script on F5 and shows the result grid', async () => {
    await replaceScript("select 42 as answer, 'duck' as name, null as nothing")
    await page.keyboard.press('F5')
    await page.locator('.status-bar', { hasText: 'Query executed successfully.' }).waitFor()
    expect(await page.locator('.grid-hcell').allInnerTexts()).toEqual(['answer', 'name', 'nothing'])
    expect(await page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['42', 'duck', 'NULL'])
    await expect(page.locator('.status-bar').innerText()).resolves.toMatch(/\b1 row$/)
    await page.screenshot({ path: join(screenshots, 'query.png') })
  })

  it('runs only the selection when there is one', async () => {
    await replaceScript('select 1 as first_only\nselect broken from')
    await page.keyboard.press('ControlOrMeta+Home')
    await page.keyboard.press('Shift+End')
    await page.keyboard.press('ControlOrMeta+E')
    await page.locator('.status-bar', { hasText: 'Query executed successfully.' }).waitFor()
    expect(await page.locator('.grid-hcell').allInnerTexts()).toEqual(['first_only'])
  })

  it('shows several result sets, messages, and new tables in Object Explorer', async () => {
    await replaceScript(
      'create table ducks(id int, name varchar);\n' +
        "insert into ducks values (1, 'Mallard'), (2, 'Pekin');\n" +
        'select * from ducks order by id;\n' +
        'select count(*) as n from ducks;'
    )
    await page.keyboard.press('F5')
    await page.locator('.status-bar', { hasText: 'Query executed successfully.' }).waitFor()
    expect(await page.locator('.grid').count()).toBe(2)
    await page.locator('.explorer-tree', { hasText: 'main.ducks' }).waitFor()

    await page.getByRole('tab', { name: 'Messages' }).click()
    const messages = await page.getByTestId('messages').innerText()
    expect(messages).toContain('(2 rows affected)')
    expect(messages).toContain('(2 rows)')
    await page.screenshot({ path: join(screenshots, 'multi.png') })
  })

  it('switches to Messages and reports the error when a query fails', async () => {
    await replaceScript('select * from no_such_table')
    await page.keyboard.press('F5')
    await page.locator('.status-bar', { hasText: 'Query completed with errors.' }).waitFor()
    await expect(page.getByTestId('messages').innerText()).resolves.toContain('no_such_table')
  })

  it('runs a script with a comment header and GO separators', async () => {
    await replaceScript("-- nightly load\nGO\nselect 'line1' || chr(10) || 'line2' as two_lines\nGO\n-- done")
    await page.keyboard.press('F5')
    await page.locator('.status-bar', { hasText: 'Query executed successfully.' }).waitFor()
    expect(await page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['line1↵line2'])
  })

  it('keeps the grid scroll position when switching to Messages and back', async () => {
    await replaceScript('select * from range(5000)')
    await page.keyboard.press('F5')
    await page.locator('.status-bar', { hasText: 'Query executed successfully.' }).waitFor()
    await page.locator('.grid').evaluate((grid) => grid.scrollTo(0, 22 * 3000))
    await page.locator('.grid-rownum', { hasText: /^3001$/ }).waitFor()
    await page.getByRole('tab', { name: 'Messages' }).click()
    await page.getByRole('tab', { name: 'Results' }).click()
    await page.locator('.grid-rownum', { hasText: /^3001$/ }).waitFor()
  })

  it('formats the script with Shift+Alt+F and undoes it in one step', async () => {
    const messy = 'select a,b from t where a>1 and b in (1,2)'
    await replaceScript(messy)
    await page.keyboard.press('Shift+Alt+F')
    await page.locator('.status-bar', { hasText: 'Formatted.' }).waitFor()
    await expectScript('SELECT a, b\nFROM t\nWHERE a > 1 AND b IN (1, 2)')
    await page.keyboard.press('ControlOrMeta+Z')
    await expectScript(messy)
    await page.getByRole('button', { name: 'Format' }).click()
    await expectScript('SELECT a, b\nFROM t\nWHERE a > 1 AND b IN (1, 2)')
  })

  it('formats with Ctrl+K Ctrl+D too, as Visual Studio does', async () => {
    const messy = 'select a,b from t where a>1 and b in (1,2)'
    await replaceScript(messy)
    // The test before this one left the formatted text saved, and the status bar saying
    // so. Only once the saved text is the messy one again can the chord be what formats it.
    await expectScript(messy)
    await page.keyboard.press('ControlOrMeta+K')
    await page.keyboard.press('ControlOrMeta+D')
    await expectScript('SELECT a, b\nFROM t\nWHERE a > 1 AND b IN (1, 2)')
  })

  it('formats only the selection when there is one', async () => {
    await replaceScript('select 1 as a\nselect 2 as b')
    await page.keyboard.press('ControlOrMeta+Home')
    await page.keyboard.press('Shift+End')
    await page.keyboard.press('Shift+Alt+F')
    await expectScript('SELECT 1 AS a\nselect 2 as b')
  })

  it('formats whole lines, and never part of a comment', async () => {
    await replaceScript('-- old: select a,b from t\nselect 2 as b')
    await page.keyboard.press('ControlOrMeta+Home')
    await page.keyboard.press('Shift+End')
    await page.keyboard.press('Shift+Alt+F')
    await page.locator('.status-bar', { hasText: 'Already formatted.' }).waitFor()
    await expectScript('-- old: select a,b from t\nselect 2 as b')
  })

  it('leaves SQL that does not parse alone and says why', async () => {
    await replaceScript('selec 1 from')
    await page.keyboard.press('Shift+Alt+F')
    await page.locator('.status-bar', { hasText: 'Not formatted:' }).waitFor()
    await expectScript('selec 1 from')
  })

  it('cancels a long query from the toolbar', async () => {
    await replaceScript('select count(*) from range(100000000000) t(i) where i % 7 = 3')
    await page.keyboard.press('F5')
    await page.locator('.status-bar', { hasText: 'Executing query' }).waitFor()
    await page.getByRole('button', { name: 'Cancel Executing Query' }).click()
    await page.locator('.status-bar', { hasText: 'Query was cancelled.' }).waitFor()
  })

  it('cancels a long query with Alt+Break, and from the Query menu', async () => {
    await replaceScript('select count(*) from range(100000000000) t(i) where i % 7 = 3')
    await page.keyboard.press('F5')
    await page.locator('.status-bar', { hasText: 'Executing query' }).waitFor()
    // The Break key is called Pause when it is pressed without Ctrl.
    await page.keyboard.press('Alt+Pause')
    await page.locator('.status-bar', { hasText: 'Query was cancelled.' }).waitFor()

    await page.keyboard.press('F5')
    await page.locator('.status-bar', { hasText: 'Executing query' }).waitFor()
    await app.evaluate(({ Menu, BrowserWindow }) => {
      const query = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'Query')!
      // The label goes on to name the key.
      const item = query.submenu!.items.find((entry) => entry.label.replace('&', '').startsWith('Cancel Executing Query'))!
      item.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
    })
    await page.locator('.status-bar', { hasText: 'Query was cancelled.' }).waitFor()
  })

  it('opens a new query tab with Ctrl+N and hides results with Ctrl+R', async () => {
    await page.keyboard.press('ControlOrMeta+N')
    await page.locator('.doc-tab', { hasText: 'SQLQuery2.sql' }).waitFor()
    expect(await page.locator('.doc-tab').count()).toBe(2)
    // What a key does is on screen a moment after the key, not with it.
    const activeTab = (): Promise<string> => page.locator('.doc-tab.is-active').innerText()
    const resultPanes = (): Promise<number> => page.locator('.results-pane').count()
    await page.keyboard.press('Control+Tab')
    await expect.poll(activeTab).toContain('SQLQuery1.sql')
    await page.keyboard.press('Control+Shift+Tab')
    await expect.poll(activeTab).toContain('SQLQuery2.sql')
    await page.keyboard.press('ControlOrMeta+R')
    await expect.poll(resultPanes).toBe(0)
    await page.keyboard.press('ControlOrMeta+R')
    await expect.poll(resultPanes).toBe(1)
  })

  it('says of the estimated plan that the statements are not executed, not that nothing is run', async () => {
    const title = await page.getByRole('button', { name: 'Estimated Plan' }).getAttribute('title')
    expect(title).toContain('The statements are not executed.')
    expect(title).not.toContain('Nothing is run')
  })

  it('goes on saying that Tab moves out of the editor until that is turned off', async () => {
    const bar = (): Promise<string> => page.locator('.status-bar').innerText()
    await replaceScript('select 1')
    await page.keyboard.press('Control+Shift+M')
    await page.locator('.status-bar', { hasText: 'Tab now moves out of the editor' }).waitFor()
    // A run clears what the status bar said, but Tab still leaves the editor.
    await page.keyboard.press('F5')
    await page.locator('.status-bar', { hasText: 'Query executed successfully.' }).waitFor()
    expect(await bar()).toContain('Tab moves focus')

    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('Control+Shift+M')
    await page.locator('.status-bar', { hasText: 'Tab indents again' }).waitFor()
    expect(await bar()).not.toContain('Tab moves focus')
  })

  it('logs no errors to the console', () => {
    expect(consoleErrors).toEqual([])
  })
})
