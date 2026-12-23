/** Suggestions while typing in the editor of the real app. */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, launchApp, runToEnd, succeeded } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const widget = () => page.locator('.suggest-widget.visible')
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ')

/**
 * The labels in the suggestion list, top first. The list is narrowed again as
 * each letter arrives, so it is read once two looks in a row show the same.
 */
async function suggestions(): Promise<string[]> {
  await widget().locator('.monaco-list-row').first().waitFor()
  const read = (): Promise<string[]> => widget().locator('.monaco-list-row .label-name').allInnerTexts()
  let list = await read()
  await expect
    .poll(async () => {
      const previous = list
      await page.waitForTimeout(100)
      list = await read()
      return list.length > 0 && list.join('\n') === previous.join('\n')
    })
    .toBe(true)
  return list
}

/** Replaces the script by typing it, as a user would. */
async function type(sql: string): Promise<void> {
  await page.keyboard.press('Escape')
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Delete')
  await page.keyboard.type(sql, { delay: 15 })
}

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
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.insertText(
    'create table people(id integer, full_name varchar, "birth date" date); create table places(id integer, city varchar);'
  )
  await page.keyboard.press('F5')
  await succeeded(page)
  await page.locator('.tree-row', { hasText: 'main.people' }).waitFor()
})

afterAll(() => closeAndRemove(app, userData))

describe('completion', () => {
  it('suggests tables after FROM and completes with Tab', async () => {
    await type('select * from pe')
    expect(await suggestions()).toContain('people')
    await page.keyboard.press('Tab')
    await expect.poll(editorText).toBe('select * from people')
  })

  it('lists the columns of an alias after a dot, and quotes the one that needs it', async () => {
    await type('select  from people p')
    for (let i = 0; i < 14; i++) await page.keyboard.press('ArrowLeft')
    await page.keyboard.type('p.')
    // Alphabetical, as in SSMS.
    expect(await suggestions()).toEqual(['birth date', 'full_name', 'id'])
    await page.keyboard.type('bi')
    await page.keyboard.press('Tab')
    await expect.poll(editorText).toBe('select p."birth date" from people p')
  })

  it('puts the columns of the query before everything else', async () => {
    await type('select * from places where c')
    const list = await suggestions()
    expect(list[0]).toBe('city')
  })

  it('completes a keyword typed after a table, which is not taken for an alias of it', async () => {
    await type('select * from people wher')
    expect(await suggestions()).not.toContain('wher')
    await page.keyboard.press('Tab')
    await expect.poll(editorText).toBe('select * from people where')
  })

  it('leaves Enter alone: it starts a new line even while suggestions show', async () => {
    // An alias of one letter opens no list. One of two does when a word such as WHERE starts so.
    await type('select * from people wh')
    await widget().waitFor()
    await page.keyboard.press('Enter')
    await page.keyboard.type('where wh.id = 1')
    await page.keyboard.press('Escape')
    await expect.poll(editorText).toBe('select * from people wh\nwhere wh.id = 1')
  })

  it('suggests keywords and functions, and writes a function as a call', async () => {
    await type('sel')
    expect(await suggestions()).toContain('select')
    await page.keyboard.press('Tab')
    await page.keyboard.type(' uppe')
    expect(await suggestions()).toContain('upper')
    await page.keyboard.press('Tab')
    await page.keyboard.type('full')
    await expect.poll(editorText).toMatch(/^select upper\(full/)
  })

  it('stays quiet inside a string, a comment and a name in quotes that nothing has, even after a dot', async () => {
    // A dot always asks for suggestions: outside a string it lists the table's columns.
    await type('select people.')
    expect(await suggestions()).toContain('full_name')
    for (const sql of ["select 'people.", '-- people.', 'select $$ people.', 'select "people.']) {
      await type(sql)
      // Asked outright (Ctrl+Space), Monaco says "No suggestions." once the provider has
      // answered with none, where the dot alone would just show nothing. The same provider
      // answers both at the same place, so this is the moment the list would have been filled.
      await page.keyboard.press('Control+Space')
      const rows = widget().locator('.monaco-list-row')
      await rows.or(widget().getByText('No suggestions.')).first().waitFor()
      expect(await rows.count(), sql).toBe(0)
    }
  })

  it('lists the names that fit from the first quote of one, and puts the whole name in the quotes', async () => {
    await type('select  from people')
    for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowLeft')
    // The editor adds the second quote.
    await page.keyboard.type('"')
    expect((await suggestions()).slice(0, 3)).toEqual(['birth date', 'full_name', 'id'])
    await page.keyboard.type('bi')
    await expect.poll(async () => (await suggestions())[0]).toBe('birth date')
    await page.keyboard.press('Tab')
    await expect.poll(editorText).toBe('select "birth date" from people')
  })

  it('writes a column of two tables with the one it is of', async () => {
    await type('select * from people p join places q on p.id = q.id where i')
    await expect.poll(async () => (await suggestions()).slice(0, 2)).toEqual(['p.id', 'q.id'])
    await page.keyboard.press('Tab')
    await expect.poll(editorText).toBe('select * from people p join places q on p.id = q.id where p.id')
  })

  it('knows the columns of a file from the run that reads it', async () => {
    const file = join(userData, 'visits.csv')
    writeFileSync(file, 'visit_id,visited by\n1,Ada\n')
    const source = `'${file.replaceAll('\\', '/').replaceAll("'", "''")}'`
    const typeAtFile = async (): Promise<void> => {
      await page.keyboard.press('Escape')
      await page.locator('.monaco-editor').first().click()
      await page.keyboard.press('ControlOrMeta+A')
      await page.keyboard.insertText(`select * from ${source} v where v`)
      await page.keyboard.type('.')
      // The dot asks for a list by itself, and Ctrl+Space in a list shows its details: this one is asked for afresh.
      await page.keyboard.press('Escape')
      await page.keyboard.press('Control+Space')
    }
    await typeAtFile()
    await widget().getByText('No suggestions.').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText(`select * from ${source}`)
    await runToEnd(page)
    // They come a moment after the end of the run.
    await expect
      .poll(async () => {
        await typeAtFile()
        // The message of the list before may still be in the page, hidden.
        await widget().locator('.monaco-list-row').or(widget().getByText('No suggestions.')).filter({ visible: true }).first().waitFor()
        return await widget().locator('.monaco-list-row .label-name').allInnerTexts()
      })
      .toEqual(['visit_id', 'visited by'])
  })

  it('ranks a column above functions and keywords whatever case is typed', async () => {
    await type('create table "Mixed"("Name" varchar, "NaNs" integer)')
    await page.keyboard.press('Escape')
    await page.keyboard.press('F5')
    await page.locator('.tree-row', { hasText: 'main.Mixed' }).waitFor()
    await type('select * from Mixed where na')
    expect((await suggestions()).slice(0, 2)).toEqual(['Name', 'NaNs'])
    await type('SELECT * FROM people WHERE FU')
    expect((await suggestions())[0]).toBe('full_name')
  })

  it('learns about a macro as soon as it is created', async () => {
    await type('create macro add_sales_tax(x) as x * 1.2')
    await page.keyboard.press('Escape')
    await runToEnd(page)
    await succeeded(page)
    // The editor hears of the macro some time after the run is over, and a list it has none for does not open.
    await expect
      .poll(async () => {
        await type('select add_sal')
        const names = widget().locator('.monaco-list-row .label-name')
        await names.first().waitFor({ timeout: 3000 }).catch(() => undefined)
        return names.allInnerTexts()
      })
      .toContain('add_sales_tax')
  })

  it('writes with Tab the table whose name starts with what is typed, before a keyword that does too', async () => {
    await type('create table lineitem(a integer); create table items(a integer); create table sales(a integer); create table flights(a integer)')
    await page.keyboard.press('Escape')
    await page.keyboard.press('F5')
    await page.locator('.tree-row', { hasText: 'main.flights' }).waitFor()
    const cases = [
      ['select * from l', 'select * from lineitem'],
      ['select * from people, l', 'select * from people, lineitem'],
      ['drop table i', 'drop table items'],
      ['describe s', 'describe sales'],
      ['summarize f', 'summarize flights'],
      ['delete from people using s', 'delete from people using sales'],
      // A query's FROM takes no table after USING, only SAMPLE.
      ['select * from people using s', 'select * from people using sample'],
      ['select * from people natural left outer join items using s', 'select * from people natural left outer join items using sample'],
      // DESCRIBE and SUMMARIZE take a query and no call of a table function, as seq_scan() or which_secret().
      ['describe se', 'describe select'],
      ['summarize w', 'summarize with']
    ]
    for (const [typed, written] of cases) {
      await type(typed)
      await widget().waitFor()
      await page.keyboard.press('Tab')
      await expect.poll(editorText).toBe(written)
    }
  })

  it('puts what fits first though what is typed is the whole name of a function or of another keyword', async () => {
    await type('create table visits(order_id integer, first_seen date, last_seen date)')
    await page.keyboard.press('Escape')
    await runToEnd(page)
    await page.locator('.tree-row', { hasText: 'main.visits' }).waitFor()
    const cases = [
      ['select * from visits where order_id = 1 ord', 'order', 'select * from visits where order_id = 1 order'],
      ['select * from visits where ord', 'order_id', 'select * from visits where order_id'],
      ['select * from visits order by last', 'last_seen', 'select * from visits order by last_seen'],
      ['insert in', 'into', 'insert into'],
      // With nothing in the query that starts so, the function is what is meant, and Tab writes its brackets.
      ['select sum', 'sum', 'select sum()'],
      ['select count', 'count', 'select count()'],
      ['select first', 'first', 'select first()']
    ]
    for (const [typed, word, written] of cases) {
      await type(typed)
      await expect.poll(async () => (await suggestions())[0], { message: typed }).toBe(word)
      await page.keyboard.press('Tab')
      await expect.poll(editorText).toBe(written)
    }
  })

  it('takes no word of a type or a unit for an alias of the select list', async () => {
    // Tab wrote "precision" and "days", which DuckDB has no column of: the columns are named CAST(...) and to_days(...).
    for (const typed of ['select id::double precision from people where p', 'select interval 3 days from people where d']) {
      await type(typed)
      await widget().waitFor()
      // All of it is drawn, so that what is drawn next is what Tab did.
      await expect.poll(editorText).toBe(typed)
      await page.keyboard.press('Tab')
      await expect.poll(editorText).not.toBe(typed)
      expect(await editorText()).not.toMatch(/where ("precision"|days)$/)
    }
  })

  it('completes the body of a macro whose parameter is named type', async () => {
    await type('create macro m2(type) as conca')
    await widget().waitFor()
    await page.keyboard.press('Tab')
    await expect.poll(editorText).toMatch(/^create macro m2\(type\) as concat\(/)
  })

  it('learns about a table as soon as it is created', async () => {
    await type('create table brand_new_table(a integer)')
    await page.keyboard.press('Escape')
    await page.keyboard.press('F5')
    await page.locator('.tree-row', { hasText: 'main.brand_new_table' }).waitFor()
    await type('select * from brand')
    expect(await suggestions()).toContain('brand_new_table')
  })

  it('puts a column of the name typed before one that only its table brings, and the one the select list has in ORDER BY', async () => {
    await type('create table tickets(id integer, ticket_no integer)')
    await page.keyboard.press('Escape')
    await page.keyboard.press('F5')
    await page.locator('.tree-row', { hasText: 'main.tickets' }).waitFor()
    const join = 'from tickets join people on tickets.id = people.id'
    await type(`select * ${join} where tick`)
    // A list from before the last letters may still be drawn, so what it says in the end is waited for.
    await expect.poll(async () => (await suggestions())[0]).toBe('ticket_no')
    await page.keyboard.press('Tab')
    await expect.poll(editorText).toBe(`select * ${join} where ticket_no`)
    await type(`select tickets.id ${join} group by tickets.id order by i`)
    await expect.poll(async () => (await suggestions()).slice(0, 3)).toEqual(['id', 'tickets.id', 'people.id'])
  })

  it('knows a temporary table and its columns from the run that makes it to the one that drops it', async () => {
    await type('create temp table bigtemp as select 1 as customer_id, 5 as total_qty')
    await page.keyboard.press('Escape')
    await runToEnd(page)
    await succeeded(page)
    await type('select * from bigt')
    // A list from before the last letters may still be drawn, so what it says in the end is waited for.
    await expect.poll(async () => (await suggestions())[0]).toBe('bigtemp')
    await page.keyboard.press('Tab')
    await expect.poll(editorText).toBe('select * from bigtemp')
    await page.keyboard.type(' b where b.')
    await expect.poll(suggestions).toEqual(['customer_id', 'total_qty'])
    await type('drop table bigtemp')
    await page.keyboard.press('Escape')
    await runToEnd(page)
    await succeeded(page)
    await type('select b. from bigtemp b')
    for (let i = 0; i < ' from bigtemp b'.length; i++) await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('Control+Space')
    await widget().getByText('No suggestions.').waitFor()
  })
})
