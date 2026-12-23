/** Suggestions while typing in the editor of the real app. completionMore.test.ts has the rest. */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, inPage, openApp, runScript, runToEnd, succeeded } from './app'
import { inScript } from './script'

let app: ElectronApplication
let page: Page
let userData: string

const { editorText } = inPage(() => page)
const { widget, type, suggestions } = inScript(() => page)

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  ;({ app, page } = await openApp(userData))
  await runScript(
    page,
    'create table people(id integer, full_name varchar, "birth date" date); create table places(id integer, city varchar);'
  )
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
    // Typed, as no other test types names in quotes with brackets right around them.
    await type('create table "Mixed"("Name" varchar, "NaNs" integer)')
    await page.keyboard.press('Escape')
    await runToEnd(page)
    await succeeded(page)
    await page.locator('.tree-row', { hasText: 'main.Mixed' }).waitFor()
    await type('select * from Mixed where na')
    expect((await suggestions()).slice(0, 2)).toEqual(['Name', 'NaNs'])
    await type('SELECT * FROM people WHERE FU')
    expect((await suggestions())[0]).toBe('full_name')
  })

  it('learns about a macro as soon as it is created', async () => {
    await runScript(page, 'create macro add_sales_tax(x) as x * 1.2')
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
    await runScript(page, 'create table lineitem(a integer); create table items(a integer); create table sales(a integer); create table flights(a integer)')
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
})
