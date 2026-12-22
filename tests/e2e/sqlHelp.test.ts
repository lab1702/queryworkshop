/** What the editor of the real app tells of functions, tables and columns, and what Tab writes where only one thing fits. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Locator, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, launchApp, runToEnd } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string

const list = (): Locator => page.locator('.suggest-widget.visible')
const hint = (): Locator => page.locator('.parameter-hints-widget.visible')
/** The box a hover shows; the editor has one more for its margin, which stays empty. */
const hover = (): Locator => page.locator('.monaco-hover:not(.hidden)', { hasText: / in |Column of/ })
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ')

/** Replaces the script by typing it, as a user would. */
async function type(sql: string): Promise<void> {
  // Twice, as a list and a hint can both be open.
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Delete')
  await hint().waitFor({ state: 'hidden' })
  await list().waitFor({ state: 'hidden' })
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
  await page.locator('.status-bar', { hasText: 'DuckDB v' }).waitFor()
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.insertText(
    'create table customers(customer_id integer, city varchar); create table orders(order_id integer, customer_id integer, ' +
      'order_date date); create schema sales; create table sales.regions(id integer);'
  )
  await runToEnd(page)
  await page.locator('.tree-row', { hasText: 'sales.regions' }).waitFor()
})

afterAll(() => closeAndRemove(app, userData))

describe('the parameters of a function', () => {
  it('show once Tab has written its brackets, and follow the arguments', async () => {
    await type('select date_tru')
    await list().locator('.monaco-list-row.focused', { hasText: 'date_trunc' }).waitFor()
    await page.keyboard.press('Tab')
    const active = hint().locator('.parameter.active')
    await expect.poll(() => active.innerText()).toBe('part VARCHAR')
    await expect.poll(editorText).toBe('select date_trunc()')
    // Not while a string is typed, and there again after it.
    await page.keyboard.type("'mon", { delay: 15 })
    await hint().waitFor({ state: 'hidden' })
    await page.keyboard.type("th', ", { delay: 15 })
    await expect.poll(() => active.innerText()).toBe('timestamp')
    await expect.poll(() => hint().innerText()).toContain('Truncate to specified precision')
    await page.keyboard.type('order_date)')
    await hint().waitFor({ state: 'hidden' })
  })

  /** How far the list is under the hint, or less than nothing where one is on the other. */
  const gap = async (): Promise<number> => {
    const [above, below] = await Promise.all([hint().boundingBox(), list().boundingBox()])
    return above && below ? below.y - (above.y + above.height) : -1
  }

  it.each(["select date_trunc('month', cust", 'select trim(low'])('are above the list on the first line: %s', async (sql) => {
    await type(sql)
    await list().locator('.monaco-list-row.focused').waitFor()
    await hint().waitFor()
    await expect.poll(gap).toBeGreaterThanOrEqual(0)
    // What the function does is there again once no name is being typed.
    await page.keyboard.press('Escape')
    await list().waitFor({ state: 'hidden' })
    await page.keyboard.type(' ')
    await expect.poll(() => hint().locator('.docs').innerText()).not.toBe('')
  })

  it('are above a list that is asked for before a name is typed, and say what the function does once that is closed', async () => {
    await type("select date_trunc('month', ")
    const docs = hint().locator('.docs')
    await expect.poll(() => docs.innerText()).toContain('Truncate to specified precision')
    await page.keyboard.press('Control+Space')
    await list().locator('.monaco-list-row').first().waitFor()
    await expect.poll(gap).toBeGreaterThanOrEqual(0)
    await expect.poll(() => hint().locator('.parameter.active').innerText()).toBe('timestamp')
    await page.keyboard.press('Escape')
    await list().waitFor({ state: 'hidden' })
    await expect.poll(() => docs.innerText()).toContain('Truncate to specified precision')
    // One that was closed is not opened by the list.
    await page.keyboard.press('Escape')
    await hint().waitFor({ state: 'hidden' })
    await page.keyboard.press('Control+Space')
    await list().locator('.monaco-list-row').first().waitFor()
    expect(await hint().count()).toBe(0)
  })

  it('page through the ways to call it, and leave the list its keys', async () => {
    await type('select trim(')
    const count = hint().locator('.overloads')
    await expect.poll(() => count.innerText()).toBe('1/2')
    await page.keyboard.press('ArrowDown')
    await expect.poll(() => count.innerText()).toBe('2/2')
    // With the list open as well, Down goes to its second suggestion.
    await page.keyboard.type('le', { delay: 15 })
    await list().locator('.monaco-list-row').nth(1).waitFor()
    await expect.poll(() => list().locator('.monaco-list-row').first().getAttribute('class')).toContain('focused')
    const second = await list().locator('.monaco-list-row').nth(1).locator('.label-name').innerText()
    await page.keyboard.press('ArrowDown')
    await expect.poll(() => list().locator('.monaco-list-row.focused .label-name').innerText()).toBe(second)
    await expect.poll(() => count.innerText()).toBe('2/2')
  })

  it('stand beside its name in the list', async () => {
    await type('select date_tru')
    const row = list().locator('.monaco-list-row.focused', { hasText: 'date_trunc' })
    await expect.poll(() => row.innerText()).toContain('(part, timestamp)')
  })
})

describe('the name under the mouse', () => {
  it('has a column’s type and table, and a table’s kind and database', async () => {
    await type('select city from customers')
    await page.keyboard.press('Escape')
    await expect.poll(editorText).toBe('select city from customers')
    /** Rests the mouse on a word of the script, found by its place in the one line there is. */
    const rest = async (column: number): Promise<void> => {
      const line = page.locator('.monaco-editor .view-lines .view-line > span').first()
      const box = (await line.boundingBox())!
      const width = box.width / 'select city from customers'.length
      await page.mouse.move(box.x + width * column, box.y + box.height / 2)
    }
    await rest(9)
    await expect.poll(() => hover().innerText()).toMatch(/city VARCHAR\s+Column of customers/)
    await page.mouse.move(5, 5)
    await hover().waitFor({ state: 'hidden' })
    await rest(20)
    await expect.poll(() => hover().innerText()).toMatch(/customers\s+Table in memory\.main/)
    await page.mouse.move(5, 5)
  })
})

describe('Tab', () => {
  it.each([
    ['select * from customers c join reg', 'select * from customers c join sales.regions'],
    ['begin tr', 'begin transaction'],
    ['select cast(order_date as v', 'select cast(order_date as varchar'],
    ['select * from orders where order_date > current_d', 'select * from orders where order_date > current_date'],
    ['select * from customers c join orders o using (c', 'select * from customers c join orders o using (customer_id'],
    ['set thr', 'set threads'],
    ['with x a', 'with x as']
  ])('writes what fits: %s', async (typed, written) => {
    await type(typed)
    await list().locator('.monaco-list-row.focused').waitFor()
    // All of it is drawn, and so what is drawn next is what Tab did. The editor closes a bracket by itself.
    await expect.poll(editorText).toMatch(new RegExp(`^${typed.replace(/[*().]/g, '\\$&')}\\)?$`))
    await expect
      .poll(() => list().locator('.monaco-list-row.focused .label-name').innerText())
      .toBe(written.slice(typed.length - /\w+$/.exec(typed)![0].length))
    await page.keyboard.press('Tab')
    await expect.poll(async () => (await editorText()).replace(/\)$/, '')).toBe(written)
  })

  it('puts nothing in place of a column typed before its FROM', async () => {
    await type('select cit')
    // With the last letter the word is a column's name, and a list there was closes.
    await page.keyboard.type('y')
    await expect.poll(editorText).toBe('select city')
    await list().waitFor({ state: 'hidden' })
    await page.keyboard.press('Tab')
    await page.keyboard.type('x')
    await expect.poll(editorText).toMatch(/^select city\s+x$/)
  })

  it('takes only what starts with what is typed there, also as the list is typed on', async () => {
    await type('select e')
    await list().locator('.monaco-list-row').first().waitFor()
    await page.keyboard.type('m', { delay: 15 })
    // epoch_ms, which has the letters, is in no list made for "em".
    await expect
      .poll(async () => {
        const names = await list().locator('.monaco-list-row .label-name').allInnerTexts()
        return names.every((name) => name.toLowerCase().startsWith('em'))
      })
      .toBe(true)
  })
})
