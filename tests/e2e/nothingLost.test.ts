/** What is easily lost without a word, in the real app: a query closed by mistake, and tables made in memory. */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, closeForRelaunch, END_OF_SCRIPT, launchApp, runToEnd, START_OF_SCRIPT, succeeded } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string
let dir: string

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const tabTitles = (): Promise<string[]> => page.locator('.doc-tabs [role="tab"]').allInnerTexts()
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ')
const cells = (): Promise<string[]> => page.locator('.grid-row .grid-cell').allInnerTexts()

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

/** Picks an item of the File menu, as the user's click does. */
async function fileMenu(label: string): Promise<void> {
  await app.evaluate(({ Menu, BrowserWindow }, wanted) => {
    const file = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'File')!
    file.submenu!.items.find((item) => item.label.replace('&', '') === wanted)!.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
  }, label)
}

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

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-kept-'))
  await launch()
})

afterAll(() => closeAndRemove(app, userData, dir))

describe('Reopen Closed Query', () => {
  it('says there is none when nothing was closed', async () => {
    await page.keyboard.press('ControlOrMeta+Shift+T')
    await status('There is no closed query to reopen.')
    expect(await tabTitles()).toEqual(['SQLQuery1.sql'])
  })

  it('brings back a query that was never saved, with what was typed just before, from the keyboard and the menu', async () => {
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(tabTitles).toEqual(['SQLQuery1.sql', 'SQLQuery2.sql'])
    await type('select 1 as precious')
    await page.getByTitle('Close SQLQuery2.sql').click()
    await status('Closed SQLQuery2.sql.')
    expect(await tabTitles()).toEqual(['SQLQuery1.sql'])

    await page.keyboard.press('ControlOrMeta+Shift+T')
    await expect.poll(tabTitles).toEqual(['SQLQuery1.sql', 'SQLQuery2.sql'])
    await expect.poll(editorText).toBe('select 1 as precious')

    await page.locator('.doc-tab', { hasText: 'SQLQuery2.sql' }).click({ button: 'middle' })
    await expect.poll(tabTitles).toEqual(['SQLQuery1.sql'])
    // A menu command right after the same one from the keyboard is taken for the same key press.
    await page.waitForTimeout(200)
    await fileMenu('Reopen Closed Query')
    await expect.poll(editorText).toBe('select 1 as precious')
    // It is a query window like any other: it runs, and its text is kept for the next launch.
    await page.keyboard.press('F5')
    await succeeded(page)
    await expect.poll(() => page.evaluate(() => Object.values({ ...localStorage }).includes('select 1 as precious'))).toBe(true)
  })

  it('opens a script again from its file, and passes over a window with nothing in it', async () => {
    const path = join(dir, 'report.sql')
    writeFileSync(path, 'select 2 as two')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] })
    }, path)
    await page.keyboard.press('ControlOrMeta+O')
    await page.getByTitle('Close report.sql').click()
    await expect.poll(tabTitles).not.toContain('report.sql')
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(async () => (await tabTitles()).length).toBe(3)
    await page.getByTitle('Close SQLQuery3.sql').click()
    await expect.poll(async () => (await tabTitles()).length).toBe(2)
    await page.keyboard.press('ControlOrMeta+Shift+T')
    await expect.poll(tabTitles).toContain('report.sql')
    await expect.poll(editorText).toBe('select 2 as two')
  })

  it('puts a script back in the database it was in, and has its text when its file is gone', async () => {
    const database = () => page.getByLabel('Current database')
    const path = join(dir, 'other.duckdb')
    await run(`attach '${path.replaceAll('\\', '/')}' as other`)
    await page.locator('.doc-tab', { hasText: 'report.sql' }).click()
    await database().selectOption('other')
    await succeeded(page).catch(() => undefined)
    await expect.poll(() => database().inputValue()).toBe('other')
    await type('select 2 as two')
    await page.keyboard.press('ControlOrMeta+S')
    // Closed before it is saved, it would be asked about.
    await status(/^Saved .*report\.sql/)
    await page.getByTitle('Close report.sql').click()
    await expect.poll(tabTitles).not.toContain('report.sql')
    await database().selectOption('memory')
    await expect.poll(() => database().inputValue()).toBe('memory')
    await page.keyboard.press('ControlOrMeta+Shift+T')
    await expect.poll(tabTitles).toContain('report.sql')
    expect(await database().inputValue()).toBe('other')

    await page.getByTitle('Close report.sql').click()
    await expect.poll(tabTitles).not.toContain('report.sql')
    rmSync(join(dir, 'report.sql'))
    await page.keyboard.press('ControlOrMeta+Shift+T')
    await status('report.sql was opened with the text it had, as its file is no longer there. Save writes a new one.')
    await expect.poll(editorText).toBe('select 2 as two')
    await page.locator('.doc-tab', { hasText: 'report.sql' }).click({ button: 'middle' })
    await expect.poll(tabTitles).not.toContain('report.sql')
    await database().selectOption('memory')
  })

  it('keeps the text of a script whose file is being opened in another way, and proves to be gone', async () => {
    const path = join(dir, 'slow.sql')
    writeFileSync(path, 'select 3 as only_copy')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] })
    }, path)
    await page.keyboard.press('ControlOrMeta+O')
    await expect.poll(editorText).toBe('select 3 as only_copy')
    await page.getByTitle('Close slow.sql').click()
    await expect.poll(tabTitles).not.toContain('slow.sql')
    rmSync(path)
    // The file is looked for until the test says so, as on a drive that has dropped.
    await app.evaluate(({ ipcMain }) => {
      const held = globalThis as { reading?: boolean; release?: () => void }
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers
      const read = handlers.get('file:read')!
      const released = new Promise<void>((release) => (held.release = release))
      handlers.set('file:read', async (...args) => {
        held.reading = true
        await released
        return read(...args)
      })
    })
    await page.keyboard.press('ControlOrMeta+O')
    await expect.poll(() => app.evaluate(() => (globalThis as { reading?: boolean }).reading)).toBe(true)
    await page.keyboard.press('ControlOrMeta+Shift+T')
    await app.evaluate(() => (globalThis as { release?: () => void }).release!())
    await status('Could not open "slow.sql"')
    expect(await tabTitles()).not.toContain('slow.sql')
    await page.keyboard.press('ControlOrMeta+Shift+T')
    await expect.poll(tabTitles).toContain('slow.sql')
    await expect.poll(editorText).toBe('select 3 as only_copy')
    await page.locator('.doc-tab', { hasText: 'slow.sql' }).click({ button: 'middle' })
    await expect.poll(tabTitles).not.toContain('slow.sql')
  })
})

it('a query that was closed before it was shown in this launch comes back with the cursor where the last one left it', async () => {
  const place = (): Promise<string> => page.locator('.status-item.is-place').innerText()
  const names = ['first.sql', 'second.sql']
  for (const name of names) writeFileSync(join(dir, name), Array.from({ length: 60 }, (_, line) => `select ${line + 1};`).join('\n'))
  await app.evaluate(({ dialog }, filePaths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
  }, names.map((name) => join(dir, name)))
  await page.keyboard.press('ControlOrMeta+O')
  await expect.poll(tabTitles).toEqual(expect.arrayContaining(names))
  const tab = (name: string) => page.locator('.doc-tab', { hasText: name })
  await tab('second.sql').click()
  await page.locator('.doc-tab.is-active', { hasText: 'second.sql' }).waitFor()
  await expect.poll(place).toBe('Ln 1, Col 1')
  await page.locator('.monaco-editor .view-lines').first().click()
  await page.keyboard.press(END_OF_SCRIPT)
  await expect.poll(place).toBe('Ln 60, Col 11')
  await tab('first.sql').click()
  await page.locator('.doc-tab.is-active', { hasText: 'first.sql' }).waitFor()
  await closeForRelaunch(app)
  await launch()
  await page.locator('.doc-tab.is-active', { hasText: 'first.sql' }).waitFor()
  await tab('second.sql').click({ button: 'middle' })
  await expect.poll(tabTitles).not.toContain('second.sql')
  await page.keyboard.press('ControlOrMeta+Shift+T')
  await page.locator('.doc-tab.is-active', { hasText: 'second.sql' }).waitFor()
  await expect.poll(place).toBe('Ln 60, Col 11')
  for (const name of names) {
    await tab(name).click({ button: 'middle' })
    await expect.poll(tabTitles).not.toContain(name)
  }
})

describe('the in-memory database', () => {
  const row = () => page.locator('.tree-row', { has: page.locator('.tree-label', { hasText: /^memory$/ }) })

  it('is said to be in memory', async () => {
    expect(await row().locator('.tree-detail').innerText()).toBe('in memory')
  })

  it('is copied to a new database file from its menu, in a query window that shows how', async () => {
    const path = join(dir, 'kept.duckdb')
    await run("create table people as select 7 as id, 'Ada' as name; create view names as select name from people; " +
      'create table log(what varchar); create trigger noted after insert on people for each statement insert into log select \'added\'')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    }, path)
    await row().click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Save to Database File…' }).click()
    await expect.poll(editorText).toContain('COPY FROM DATABASE "memory" TO "kept"')
    await status('Saved memory to "kept.duckdb". The new query window is in the file')
    expect(existsSync(path)).toBe(true)
    await run('select * from kept.main.people')
    await expect.poll(cells).toEqual(['7', 'Ada'])
    // The trigger is there too, and did not fire on the rows that were copied.
    await run("use kept; insert into people values (8, 'Bo'); select count(*) as fired from kept.main.log")
    await expect.poll(cells).toEqual(['1'])
    // A database that has a file has nothing to be saved to.
    await page.locator('.tree-row', { has: page.locator('.tree-label', { hasText: /^kept$/ }) }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'New Query' }).waitFor()
    expect(await page.getByRole('menuitem', { name: 'Save to Database File…' }).count()).toBe(0)
    await page.keyboard.press('Escape')
  })

  it('leaves no empty file behind when the copy fails, and says that nothing was saved', async () => {
    const path = join(dir, 'staff.duckdb')
    const treeLabel = (name: RegExp) => page.locator('.tree-label', { hasText: name })
    // DuckDB copies no table whose rows refer to others of the same table.
    await page.getByLabel('Current database').selectOption('memory')
    await run('create table staff(id int primary key, boss int references staff(id)); insert into staff values (1, null); insert into staff values (2, 1)')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    }, path)
    await row().click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Save to Database File…' }).click()
    await status('Nothing was saved to "staff.duckdb": the copy failed, as Messages says. The new file was deleted.')
    expect(existsSync(path)).toBe(false)
    // The table is listed with its schema, and so not taken for the database.
    await expect.poll(() => treeLabel(/^staff$/).count()).toBe(0)
    expect(await treeLabel(/^kept$/).count()).toBe(1)
    expect(await page.locator('.messages-body').innerText()).toContain('foreign key')
  })

  it('is still there where DuckDB would fail for good on copying it, and Messages says what to do', async () => {
    const path = join(dir, 'moods.duckdb')
    await page.getByLabel('Current database').selectOption('memory')
    await run("drop table if exists staff; create type mood as enum('ok'); create type all_moods as mood[]; create table felt(x all_moods); insert into felt values (['ok'])")
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    }, path)
    await row().click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Save to Database File…' }).click()
    await status('Nothing was saved to "moods.duckdb": the copy failed, as Messages says. The new file was deleted.')
    expect(existsSync(path)).toBe(false)
    expect(await page.locator('.messages-body').innerText()).toContain('CREATE TABLE moods.main.felt AS FROM memory.main.felt;')
    await page.getByLabel('Current database').selectOption('memory')
    await run('select count(*) + 40 as felt from memory.main.felt')
    await expect.poll(cells).toEqual(['41'])
    await run('drop table felt; drop type all_moods; drop type mood')
  })

  it('is said not to have been copied when the engine stops meanwhile', async () => {
    const path = join(dir, 'stopped.duckdb')
    await page.getByLabel('Current database').selectOption('memory')
    // Enough to be busy with for as long as it takes to stop the engine.
    await run('drop table if exists staff; create table much as select range as i, random()::varchar as s from range(20000000)')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    }, path)
    await row().click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Save to Database File…' }).click()
    await status('Executing query…')
    await app.evaluate(({ app: main }) => {
      const own = main.getAppMetrics().filter(({ type, serviceName }) => type === 'Utility' && serviceName === 'node.mojom.NodeService')
      for (const { pid } of own) process.kill(pid)
    })
    await status('The database engine stopped before the copy to "stopped.duckdb" was done.')
  })
})

it('brings back a query that was closed before the app was, at its place and with the cursor where it was', async () => {
  const before = await tabTitles()
  await page.keyboard.press('ControlOrMeta+N')
  await expect.poll(async () => (await tabTitles()).length).toBe(before.length + 1)
  const title = (await tabTitles()).at(-1)!
  await type(Array.from({ length: 60 }, (_each, at) => `select ${at + 1};`).join('\n'))
  await page.keyboard.press(START_OF_SCRIPT)
  for (let line = 1; line < 40; line++) await page.keyboard.press('ArrowDown')
  // Two more after it, so that its place is not the last.
  for (const more of [2, 3]) {
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(async () => (await tabTitles()).length).toBe(before.length + more)
  }
  await page.getByTitle(`Close ${title}`).click()
  await expect.poll(tabTitles).not.toContain(title)
  const left = await tabTitles()
  await closeForRelaunch(app)
  await launch()
  expect(await tabTitles()).toEqual(left)
  await page.keyboard.press('ControlOrMeta+Shift+T')
  await expect.poll(tabTitles).toEqual(left.toSpliced(before.length, 0, title))
  await expect.poll(editorText).toContain('select 40;')
  await expect.poll(() => page.locator('.monaco-editor .line-numbers.active-line-number').first().innerText()).toBe('40')
})
