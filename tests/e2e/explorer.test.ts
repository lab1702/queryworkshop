/** Finding things in Object Explorer, taking their names out of it, and what it has open after a relaunch, in the real app. */
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Locator, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clickInScript, closeAndRemove, closeForRelaunch, launchApp, runToEnd, succeeded } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string
let dataDir: string

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const labels = (): Promise<string[]> => page.locator('.tree-label').allInnerTexts()
/** The row with exactly this name. */
const row = (label: string): Locator => page.locator('.tree-row', { has: page.getByText(label, { exact: true }) }).first()
const box = (): Locator => page.getByRole('textbox', { name: 'Filter objects' })
const focused = (): Promise<string | null> =>
  page.evaluate(() => document.activeElement?.closest('.tree-row')?.querySelector('.tree-label')?.textContent ?? null)
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ')

async function writeScript(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Delete')
  if (sql !== '') await page.keyboard.insertText(sql)
}

/** Drags a row of the tree to the end of the script's first line. */
async function dragToScript(dragged: Locator): Promise<void> {
  const from = (await dragged.boundingBox())!
  const editor = (await page.locator('.monaco-editor').first().boundingBox())!
  await page.mouse.move(from.x + 60, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(from.x + 90, from.y + from.height / 2 + 4, { steps: 3 })
  // On the first line, past its end, so that it lands there.
  await page.mouse.move(editor.x + 500, editor.y + 10, { steps: 8 })
  await page.mouse.up()
}

async function run(sql: string): Promise<void> {
  await writeScript(sql)
  await runToEnd(page)
  await succeeded(page)
}

async function launch(): Promise<void> {
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  // What the app puts on the clipboard is noted, and the real clipboard left alone.
  await app.evaluate(({ clipboard }) => {
    clipboard.writeText = ((text: string) => {
      ;(globalThis as { copiedText?: string }).copiedText = text
    }) as typeof clipboard.writeText
    // Read back by the app on Windows, to see that it got there.
    clipboard.readText = async () => (globalThis as { copiedText?: string }).copiedText ?? ''
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
}

async function expectCopied(text: string): Promise<void> {
  await expect.poll(() => app.evaluate(() => (globalThis as { copiedText?: string }).copiedText ?? null)).toBe(text)
  await app.evaluate(() => delete (globalThis as { copiedText?: string }).copiedText)
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  dataDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-explorer-')))
  await launch()
  await run(
    `attach '${join(dataDir, 'shop.duckdb').replaceAll('\\', '/')}' as shop; create schema shop.sales; ` +
      'create table shop.main.customers(id integer, "full name" varchar); create table shop.sales."order"(id integer); ' +
      'create table people(id integer); create table pets(id integer); create table "My Table"(id integer); ' +
      'create view adults as select * from people; create view shop.sales.open_orders as select 1 as id;'
  )
  await row('main.customers').waitFor()
})

afterAll(() => closeAndRemove(app, userData, dataDir))

describe('the filter box', () => {
  it('is reached with Ctrl+F from the tree, and left for what was found with Down', async () => {
    await row('main.people').focus()
    await page.keyboard.press('ControlOrMeta+F')
    expect(await box().evaluate((element) => element === document.activeElement)).toBe(true)
    await page.keyboard.type('full')
    await row('main.customers').waitFor()
    await expect.poll(labels).toEqual([expect.stringMatching(/^Local/), 'shop', 'Tables', 'main.customers', 'full name'])
    await page.getByRole('status').filter({ hasText: '1 match' }).waitFor()
    await page.keyboard.press('ArrowDown')
    await expect.poll(focused).toBe('main.customers')
  })

  it('says when nothing is found, and Escape clears it and goes back to the tree', async () => {
    await box().fill('')
    await row('main.pets').focus()
    await page.keyboard.press('ControlOrMeta+F')
    await page.keyboard.type('nowhere')
    await page.getByRole('status').filter({ hasText: '(no matches)' }).waitFor()
    await page.keyboard.press('Escape')
    await expect.poll(focused).toBe('main.pets')
    expect(await box().inputValue()).toBe('')
    expect(await labels()).toContain('main.customers')
  })

  it('leaves Ctrl+F in the editor to the editor', async () => {
    await writeScript('select 1')
    await page.keyboard.press('ControlOrMeta+F')
    await page.locator('.find-widget.visible').waitFor()
    expect(await box().evaluate((element) => element === document.activeElement)).toBe(false)
    await page.keyboard.press('Escape')
  })
})

describe('the filter box and names as SQL has them', () => {
  it('finds a name with its quotes, schema and database, and a database by its own', async () => {
    const local = expect.stringMatching(/^Local/)
    await box().fill('"My Table"')
    await expect.poll(labels).toEqual([local, 'memory', 'Tables', 'main.My Table'])
    await box().fill('shop.sales."order"')
    await expect.poll(labels).toEqual([local, 'shop', 'Tables', 'sales.order'])
    await box().fill('shop')
    await expect.poll(labels).toEqual([
      local,
      ...['shop', 'Tables', 'main.customers', 'sales.order', 'Views', 'sales.open_orders', 'Macros', 'Schemas', 'sales']
    ])
    await box().press('ArrowDown')
    await expect.poll(focused).toBe('shop')
    // A part of the name, which nothing in the database has, is one row of it, to be opened.
    await box().fill('memo')
    await expect.poll(labels).toEqual([local, 'memory'])
    await box().fill('')
    await row('main.customers').waitFor()
  })
})

describe('folders', () => {
  it('say how many are in them, have an arrow only where there is something, and a menu', async () => {
    const macros = page.locator('.tree-row', { has: page.getByText('Macros', { exact: true }) }).first()
    expect(await macros.innerText()).toMatch(/Macros\s*0/)
    expect(await macros.getAttribute('aria-expanded')).toBeNull()
    expect(await macros.locator('.tree-caret path').count()).toBe(0)
    const arrow = (await row('Tables').locator('.tree-caret path').boundingBox())!
    expect(Math.max(arrow.width, arrow.height)).toBeGreaterThanOrEqual(7)
    await macros.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Refresh' }).click()
    await status('Object Explorer refreshed.')
  })
})

describe('the file of a database', () => {
  it('is copied by Copy Full Path and shown by Open Containing Folder', async () => {
    await app.evaluate(({ shell }) => {
      shell.showItemInFolder = (path) => void ((globalThis as { shown?: string }).shown = path)
    })
    await row('shop').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy Full Path', exact: true }).click()
    await expectCopied(join(dataDir, 'shop.duckdb'))
    await row('shop').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open Containing Folder', exact: true }).click()
    await expect.poll(() => app.evaluate(() => (globalThis as { shown?: string }).shown ?? null)).toBe(join(dataDir, 'shop.duckdb'))
  })
})

describe('typing on the tree', () => {
  it('goes to the row named so, and round those with the same letter', async () => {
    await row('memory').focus()
    // Sent together: a letter that comes more than a second after the one before it starts another name.
    await Promise.all([...'my t'].map((letter) => page.keyboard.press(letter)))
    expect(await focused()).toBe('main.My Table')
    // Once the name typed is over and done with.
    await page.waitForTimeout(1100)
    await page.keyboard.press('p')
    expect(await focused()).toBe('main.people')
    await page.keyboard.press('p')
    expect(await focused()).toBe('main.pets')
    await page.keyboard.press('p')
    expect(await focused()).toBe('main.people')
  })
})

describe('names', () => {
  it('are copied by Copy Name in the menu', async () => {
    await row('main.My Table').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy Name', exact: true }).click()
    await expectCopied('"My Table"')
    // The query window is in memory, and this one in another database.
    await row('sales.order').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy Name', exact: true }).click()
    await expectCopied('shop.sales."order"')
    await row('main.customers').click()
    await row('full name').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy Name', exact: true }).click()
    await expectCopied('"full name"')
    await row('main.customers').click()
  })

  // DuckDB will not guess whether shop.items means the schema shop or the database, nor system.logs the schema or DuckDB's own.
  it('have their database where their schema has the name of one, and run so', async () => {
    await run(
      'create schema memory.shop; create table memory.shop.items(id integer); ' +
        'create schema memory."system"; create table memory."system".logs(id integer)'
    )
    for (const [label, name] of [
      ['shop.items', 'memory.shop.items'],
      ['system.logs', 'memory.system.logs']
    ]) {
      await row(label).click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Copy Name', exact: true }).click()
      await expectCopied(name)
      await run(`select count(*) from ${name}`)
    }
    await run('drop schema memory.shop cascade; drop schema memory."system" cascade')
    await row('shop.items').waitFor({ state: 'detached' })
  })

  it('are copied with Ctrl+C, also with text selected in the editor, but not in place of a message', async () => {
    await run('select 1 as one')
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+A')
    await row('main.adults').click()
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('adults')
    // Edit > Copy, which arrives without a key press.
    await row('main.people').focus()
    await page.evaluate(() => document.activeElement!.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true })))
    await expectCopied('people')
    await page.getByRole('tab', { name: 'Messages' }).click()
    await page.locator('.messages-body').evaluate((element) => {
      getSelection()!.selectAllChildren(element)
      document.querySelector<HTMLElement>('.tree-row')!.focus()
    })
    const taken = await row('main.people').evaluate((element) => {
      ;(element as HTMLElement).focus()
      return !element.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    expect(taken).toBe(false)
    await page.evaluate(() => getSelection()!.removeAllRanges())
    await row('main.pets').focus()
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('pets')
  })

  // The editor takes the text dropped on it, where it is dropped.
  it('are dragged into the script with the mouse', async () => {
    await writeScript('select * from ')
    // Where the name lands is worked out from the text as it is drawn.
    await expect.poll(editorText).toContain('select * from')
    await dragToScript(row('main.My Table'))
    await expect.poll(editorText).toBe('select * from "My Table"')
  })
})

describe('names in a query window whose schema is not main', () => {
  const shown = (): Promise<string> => page.locator('.status-item.is-database').innerText()

  it('have the main schema, which the status bar tells, and read the table they were copied and dragged from', async () => {
    await run(
      "create schema shop.stock; create table shop.main.lots as select 'of main' as place; " +
        "create table shop.stock.lots as select 'of stock' as place; use shop.stock"
    )
    expect(await shown()).toBe('shop.stock')
    await row('stock.lots').waitFor()
    await row('main.lots').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy Name', exact: true }).click()
    await expectCopied('main.lots')
    await writeScript('select * from ')
    await expect.poll(editorText).toContain('select * from')
    await dragToScript(row('main.lots'))
    await expect.poll(editorText).toBe('select * from main.lots')
    await runToEnd(page)
    await succeeded(page)
    await expect.poll(() => page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['of main'])
    // Back in main, by the dropdown, the name alone is enough again.
    await page.getByLabel('Current database').selectOption('memory')
    await expect.poll(shown).toBe('memory')
    await page.getByLabel('Current database').selectOption('shop')
    await expect.poll(shown).toBe('shop')
    await row('main.lots').focus()
    await page.keyboard.press('ControlOrMeta+C')
    await expectCopied('lots')
    await run('drop schema shop.stock cascade; drop table shop.main.lots; use memory')
    await row('main.lots').waitFor({ state: 'detached' })
  })
})

describe('F5', () => {
  it('refreshes from the tree and leaves the script alone, which it runs from the editor', async () => {
    // Run twice, it fails.
    await writeScript('create table run_once(a integer)')
    await row('main.people').click()
    await page.keyboard.press('F5')
    await status('Object Explorer refreshed.')
    expect(await focused()).toBe('main.people')
    // A click on the title or below the last row takes the keyboard from the editor to the row that had it.
    const tree = (await page.locator('.explorer-tree').boundingBox())!
    const last = (await page.locator('.explorer-tree .tree-row').last().boundingBox())!
    expect(tree.y + tree.height - last.y - last.height).toBeGreaterThan(10)
    for (const click of [
      () => page.locator('.explorer-title span').first().click(),
      () => page.mouse.click(tree.x + tree.width / 2, tree.y + tree.height - 5)
    ]) {
      await page.locator('.monaco-editor').first().click()
      await expect.poll(focused).not.toBe('main.people')
      await click()
      await expect.poll(focused).toBe('main.people')
    }
    await page.keyboard.press('F5')
    await page.locator('.monaco-editor').first().click()
    // Had one of them run it, the table would be there and this would fail.
    await runToEnd(page)
    await succeeded(page)
    await row('main.run_once').waitFor()
    await run('drop table run_once')
    await row('main.run_once').waitFor({ state: 'detached' })
  })
})

describe('the current row', () => {
  const background = (label: string): Promise<string> => row(label).evaluate((element) => getComputedStyle(element).backgroundColor)

  it('is marked after a click, while its menu is open, and more faintly once the keyboard is in the editor', async () => {
    await row('main.people').click()
    // Off the row, whose colour would otherwise be that of the pointer.
    await page.locator('.explorer-title').hover()
    const plain = await background('main.pets')
    const marked = await background('main.people')
    expect(marked).not.toBe(plain)
    await row('main.pets').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy Name', exact: true }).hover()
    expect(await background('main.pets')).toBe(marked)
    expect(await background('main.people')).toBe(plain)
    await page.keyboard.press('Escape')
    await page.getByRole('menu').waitFor({ state: 'detached' })
    await page.locator('.monaco-editor').first().click()
    const faint = await background('main.pets')
    expect(faint).not.toBe(plain)
    expect(faint).not.toBe(marked)
    expect(await row('main.pets').getAttribute('aria-selected')).toBe('true')
  })

  it('is marked again once a filter that left it out is cleared with its button', async () => {
    await row('main.pets').click()
    await box().fill('zz')
    await row('main.pets').waitFor({ state: 'detached' })
    await page.getByRole('button', { name: 'Clear Filter' }).click()
    await page.locator('.tree-row[aria-selected="true"]', { has: page.getByText('main.pets', { exact: true }) }).waitFor()
  })
})

describe('a press beside the rows', () => {
  const inBox = (): Promise<boolean> => box().evaluate((element) => element === document.activeElement)

  it('leaves the keyboard in the box, also on the scrollbar, and the row left out is marked again after it', async () => {
    const many = Array.from({ length: 60 }, (_, at) => `create table many_${at}(id integer)`)
    await run(many.join('; '))
    await row('main.many_59').waitFor()
    await row('main.pets').click()
    await box().click()
    await page.keyboard.type('many')
    await row('main.pets').waitFor({ state: 'detached' })
    const tree = page.locator('.explorer-tree')
    const edge = (await tree.boundingBox())!
    const bar = await tree.evaluate((element) => (element as HTMLElement).offsetWidth - element.clientWidth)
    // On a Mac the scrollbar may lie over the rows, and only show while they are scrolled.
    if (bar > 0) {
      await page.mouse.move(edge.x + edge.width - bar / 2, edge.y + 25)
      await page.mouse.down()
      await page.mouse.move(edge.x + edge.width - bar / 2, edge.y + edge.height - 10, { steps: 5 })
      await page.mouse.up()
      await expect.poll(() => tree.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
    }
    expect(await inBox()).toBe(true)
    await page.keyboard.type('_59')
    expect(await box().inputValue()).toBe('many_59')
    await row('main.many_58').waitFor({ state: 'detached' })
    await page.locator('.explorer-title span').first().click()
    expect(await inBox()).toBe(true)
    // From the editor it goes to the box too, as the row Tab stopped at is not there.
    await page.locator('.monaco-editor').first().click()
    await expect.poll(inBox).toBe(false)
    await page.locator('.explorer-found').click()
    await expect.poll(inBox).toBe(true)
    await page.getByRole('button', { name: 'Clear Filter' }).click()
    await page.locator('.tree-row[aria-selected="true"]', { has: page.getByText('main.pets', { exact: true }) }).waitFor()
    // A menu that the press closes leaves the keyboard on its row.
    await row('main.pets').click({ button: 'right' })
    await page.getByRole('menu').waitFor()
    await page.locator('.explorer-title span').first().click()
    await page.getByRole('menu').waitFor({ state: 'detached' })
    await expect.poll(focused).toBe('main.pets')
    await run(many.map((sql) => sql.replace('create', 'drop').replace('(id integer)', '')).join('; '))
    await row('main.many_59').waitFor({ state: 'detached' })
  })
})

describe('a page of the tree', () => {
  const inSight = (): Promise<boolean> =>
    page.evaluate(() => {
      const at = document.activeElement!.getBoundingClientRect()
      const tree = document.querySelector('.explorer-tree')!.getBoundingClientRect()
      return at.top >= tree.top - 1 && at.bottom <= tree.bottom + 1
    })
  const names = Array.from({ length: 80 }, (_, at) => `page_${String(at).padStart(2, '0')}`)
  const place = async (): Promise<number> => names.indexOf((await focused())!.replace('main.', ''))

  it('is what Page Down and Page Up move the keyboard by, which stays in sight', async () => {
    await run(names.map((name) => `create table ${name}(id integer)`).join('; '))
    await row('main.page_79').waitFor()
    // Not with a click, which would open it.
    await row('main.page_00').focus()
    const room = await page.locator('.explorer-tree').evaluate((tree) => Math.floor(tree.clientHeight / 20))
    const step = Math.max(1, room - 1)
    await page.keyboard.press('PageDown')
    expect(await place()).toBe(step)
    expect(await inSight()).toBe(true)
    await page.keyboard.press('ArrowDown')
    expect(await place()).toBe(step + 1)
    await page.keyboard.press('PageUp')
    expect(await place()).toBe(1)
    expect(await inSight()).toBe(true)
    await page.keyboard.press('End')
    await page.keyboard.press('PageDown')
    expect(await inSight()).toBe(true)
    await run(names.map((name) => `drop table ${name}`).join('; '))
    await row('main.page_79').waitFor({ state: 'detached' })
  })
})

describe('a row too long for the tree', () => {
  it('has all of its text in its tooltip, and its colour at the far end, from where the keyboard goes back to the names', async () => {
    const type = `STRUCT(${Array.from({ length: 30 }, (_, at) => `field_${at} INTEGER`).join(', ')})`
    await run(`create table wide(short integer, long ${type.replaceAll(', ', ',\n')});\ncomment on column wide.long is 'A comment'`)
    await row('main.wide').click()
    const tree = page.locator('.explorer-tree')
    await row('long').hover({ position: { x: 90, y: 10 } })
    await expect.poll(() => row('long').getAttribute('title')).toBe(`long (${type}, null)\nA comment`)
    await row('short').hover({ position: { x: 90, y: 10 } })
    expect(await row('short').getAttribute('title')).toBeNull()
    await row('short').click({ position: { x: 90, y: 10 } })
    await tree.evaluate((element) => (element.scrollLeft = element.scrollWidth))
    // What is at the right edge of the tree on the line of the short row is that row, and has its colour.
    const at = await row('short').evaluate((element) => {
      const box = document.querySelector('.explorer-tree')!
      const line = element.getBoundingClientRect()
      const right = box.getBoundingClientRect().left + box.clientWidth
      return { scrolled: box.scrollLeft > 0, right: line.right >= right - 1, same: element.contains(document.elementFromPoint(right - 4, line.top + 10)) }
    })
    expect(at).toEqual({ scrolled: true, right: true, same: true })
    // Its name is out of sight now, so the tooltip has it, also where the pointer never left the row.
    const [line, box] = [(await row('short').boundingBox())!, (await tree.boundingBox())!]
    await page.mouse.move(box.x + 60, line.y + 10)
    await expect.poll(() => row('short').getAttribute('title')).toBe('short (INTEGER, null)')
    await page.keyboard.press('ArrowUp')
    await expect.poll(focused).toBe('main.wide')
    expect(await tree.evaluate((element) => element.scrollLeft)).toBe(0)
    // The same where the Tab key comes back to the tree.
    await page.keyboard.press('Shift+Tab')
    await expect.poll(focused).not.toBe('main.wide')
    await tree.evaluate((element) => (element.scrollLeft = element.scrollWidth))
    await page.keyboard.press('Tab')
    await expect.poll(focused).toBe('main.wide')
    expect(await tree.evaluate((element) => element.scrollLeft)).toBe(0)
    await run('drop table wide')
    await row('main.wide').waitFor({ state: 'detached' })
  })
})

describe('a database that is opened again read-only', () => {
  it('stays where it is in the tree and in the database box', async () => {
    const path = (name: string): string => join(dataDir, `${name}.duckdb`).replaceAll('\\', '/')
    await run(`attach '${path('Alpha')}' as "Alpha"; attach '${path('zulu')}' as zulu`)
    await row('zulu').waitFor()
    const databases = (): Promise<string[]> => page.locator('.tree-row[aria-level="2"] .tree-label').allInnerTexts()
    const boxed = (): Promise<string[]> => page.locator('.database-box option').allInnerTexts()
    const order = ['memory', 'Alpha', 'shop', 'zulu']
    expect(await databases()).toEqual(order)
    await row('Alpha').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Reopen Read-Only', exact: true }).click()
    await row('Alpha').locator('.tree-detail', { hasText: 'read-only' }).waitFor()
    expect(await databases()).toEqual(order)
    expect(await boxed()).toEqual(order)
    await run('detach "Alpha"; detach zulu')
    await row('zulu').waitFor({ state: 'detached' })
  })
})

describe('keys, indexes, comments, schemas and sequences', () => {
  it('are shown as they are made', async () => {
    const detail = (label: string): Promise<string> => row(label).locator('.tree-detail').innerText()
    await run(
      'create table buyers(id integer primary key); create table bills(bill integer primary key, buyer integer references buyers(id), ' +
        'net double, tax double generated always as (net * 0.2)); create index bills_by_buyer on bills(buyer); ' +
        "comment on table bills is 'What was sold'; create schema brand_new; create sequence bill_numbers"
    )
    await row('main.bill_numbers').waitFor()
    await row('brand_new').waitFor()
    expect(await row('main.bills').getAttribute('title')).toBe('What was sold')
    await row('main.bills').click()
    await row('bills_by_buyer').waitFor()
    expect(await detail('bill')).toBe('PK, INTEGER, not null')
    expect(await detail('buyer')).toBe('FK -> main.buyers, INTEGER, null')
    expect(await detail('tax')).toBe('generated, DOUBLE, null')
    expect(await detail('bills_by_buyer')).toBe('on buyer')

    await box().fill('by_buyer')
    await expect.poll(labels).toEqual([expect.stringMatching(/^Local/), 'memory', 'Tables', 'main.bills', 'Indexes', 'bills_by_buyer'])
    await box().fill('')
    await row('main.people').waitFor()
    await run('drop table bills; drop table buyers; drop schema brand_new; drop sequence bill_numbers')
    await row('main.bill_numbers').waitFor({ state: 'detached' })
  })
})

describe('what is open in the tree', () => {
  it('is as it was after a relaunch', async () => {
    await writeScript('')
    await row('main.customers').click()
    await row('full name').waitFor()
    // The first is the one of the database memory, which is empty when the app starts again.
    await page.locator('.tree-row', { hasText: 'Views' }).first().click()
    const views = (): Promise<(string | null)[]> =>
      page.locator('.tree-row', { hasText: 'Views' }).evaluateAll((rows) => rows.map((each) => each.getAttribute('aria-expanded')))
    await expect.poll(views).toEqual(['false', 'true'])
    expect(await row('Tables').locator('.tree-detail').innerText()).toMatch(/^[1-9]/)
    // What is in the storage is written to disk by and by, and all of it as the app closes.
    await closeForRelaunch(app)
    await launch()
    await row('full name').waitFor()
    // There is nothing to open in a folder with nothing in it. It is still closed once there is.
    expect(await views()).toEqual([null, 'true'])
    await run('create view again as select 1 as id')
    await expect.poll(views).toEqual(['false', 'true'])
    expect(await row('main.customers').getAttribute('aria-expanded')).toBe('true')
  })
})

describe('a database that is opened', () => {
  it('is brought into view and marked, with the keyboard left in the script', async () => {
    await run(Array.from({ length: 40 }, (_each, index) => `create table filler_${index}(id int);`).join(' '))
    await row('main.filler_39').waitFor()
    await page.locator('.explorer-tree').evaluate((tree) => tree.scrollTo(0, 0))
    const path = join(dataDir, 'fresh.duckdb')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    }, path)
    await clickInScript(page)
    await app.evaluate(({ Menu }) => {
      const items = Menu.getApplicationMenu()!.items.flatMap((item) => item.submenu?.items ?? [])
      items.find((item) => item.label.replaceAll('&', '').startsWith('New Database'))!.click()
    })
    await status('Opened "fresh".')
    await expect.poll(() => row('fresh').getAttribute('aria-selected')).toBe('true')
    const [tree, opened] = await Promise.all([page.locator('.explorer-tree').boundingBox(), row('fresh').boundingBox()])
    expect(opened!.y).toBeGreaterThanOrEqual(tree!.y)
    expect(opened!.y + opened!.height).toBeLessThanOrEqual(tree!.y + tree!.height)
    expect(await page.evaluate(() => document.activeElement?.closest('.monaco-editor') !== null)).toBe(true)
  })
})

describe('triggers, types and a database in memory', () => {
  it('are in the tree with scripts, and the database asks before it is detached with its tables', async () => {
    await run(
      "attach ':memory:' as scratch; use scratch; create type mood as enum('sad', 'ok'); create table log(id int); create table notes(id int, m mood); " +
        'create trigger noted after insert on notes for each statement insert into log select 1; use memory;'
    )
    await row('main.notes').click()
    await row('noted').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Script as DROP' }).click()
    await expect.poll(editorText).toContain('DROP TRIGGER noted ON scratch.main.notes;')
    await row('main.mood').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Script as CREATE', exact: true }).click()
    await expect.poll(editorText).toContain("CREATE TYPE mood AS ENUM('sad', 'ok');")
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = (async (_window: unknown, { message }: { message: string }) => {
        const asked = ((globalThis as { asked?: string[] }).asked ??= [])
        asked.push(message)
        return { response: asked.length === 1 ? 1 : 0, checkboxChecked: false }
      }) as unknown as typeof dialog.showMessageBox
    })
    const asked = (): Promise<string[]> => app.evaluate(() => (globalThis as { asked?: string[] }).asked ?? [])
    await row('scratch').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Detach', exact: true }).click()
    await expect.poll(asked).toEqual(['Detach scratch?'])
    await row('scratch').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Detach', exact: true }).click()
    await row('scratch').waitFor({ state: 'detached' })
    await status('Detached "scratch".')
    expect(await asked()).toHaveLength(2)
  })
})
