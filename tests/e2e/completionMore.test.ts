/** More of completion.test.ts, in an app of its own so that the two can run side by side: what is put first, and what a run teaches the editor. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, inPage, openApp, runScript } from './app'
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
  // What the tests of completion.test.ts make, so that the lists have these names to put after what is wanted here too.
  await runScript(
    page,
    'create table "Mixed"("Name" varchar, "NaNs" integer); create macro add_sales_tax(x) as x * 1.2; create table lineitem(a integer); ' +
      'create table items(a integer); create table sales(a integer); create table flights(a integer)'
  )
  await page.locator('.tree-row', { hasText: 'main.flights' }).waitFor()
})

afterAll(() => closeAndRemove(app, userData))

describe('completion', () => {
  it('puts what fits first though what is typed is the whole name of a function or of another keyword', async () => {
    await runScript(page, 'create table visits(order_id integer, first_seen date, last_seen date)')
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
    await runScript(page, 'create table brand_new_table(a integer)')
    await page.locator('.tree-row', { hasText: 'main.brand_new_table' }).waitFor()
    await type('select * from brand')
    expect(await suggestions()).toContain('brand_new_table')
  })

  it('puts a column of the name typed before one that only its table brings, and the one the select list has in ORDER BY', async () => {
    await runScript(page, 'create table tickets(id integer, ticket_no integer)')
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
    await runScript(page, 'create temp table bigtemp as select 1 as customer_id, 5 as total_qty')
    await type('select * from bigt')
    // A list from before the last letters may still be drawn, so what it says in the end is waited for.
    await expect.poll(async () => (await suggestions())[0]).toBe('bigtemp')
    await page.keyboard.press('Tab')
    await expect.poll(editorText).toBe('select * from bigtemp')
    await page.keyboard.type(' b where b.')
    await expect.poll(suggestions).toEqual(['customer_id', 'total_qty'])
    await runScript(page, 'drop table bigtemp')
    await type('select b. from bigtemp b')
    for (let i = 0; i < ' from bigtemp b'.length; i++) await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('Control+Space')
    await widget().getByText('No suggestions.').waitFor()
  })
})
