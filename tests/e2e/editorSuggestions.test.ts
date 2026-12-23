/** The list of suggestions in the editor of the real app, and what Enter, Tab and the arrow keys are for while it may be open. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { closeAndRemove, openApp, runToEnd, START_OF_SCRIPT, succeeded } from './app'
import { inScript, makeOrders, noteProblems } from './script'

let app: ElectronApplication
let page: Page
let userData: string
const problems: string[] = []

const { widget, script, noList, put, type, highlighted } = inScript(() => page)

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  ;({ app, page } = await openApp(userData, { watch: noteProblems(problems) }))
  await makeOrders(page)
})

afterAll(() => closeAndRemove(app, userData))

describe('Enter in the list of suggestions', () => {
  beforeEach(() => type('select * from or'))

  it('starts a new line while the highlight is where the list put it', async () => {
    await widget().locator('.monaco-list-row').nth(1).waitFor()
    await page.keyboard.press('Enter')
    await expect.poll(script).toBe('select * from or\n')
  })

  it.each(['ArrowDown', 'ArrowUp', 'PageDown'])('takes the suggestion the user has gone to with %s', async (key) => {
    await widget().locator('.monaco-list-row').nth(1).waitFor()
    const first = await highlighted()
    await page.keyboard.press(key)
    await expect.poll(highlighted).not.toBe(first)
    const wanted = await highlighted()
    await page.keyboard.press('Enter')
    await expect.poll(script).toMatch(new RegExp(`^select \\* from "?${wanted}`))
    expect(await script()).not.toContain('\n')
  })

  it('starts a new line again once more is typed', async () => {
    await widget().locator('.monaco-list-row').nth(1).waitFor()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.type('g')
    await expect.poll(highlighted).toBe('orgs')
    await page.keyboard.press('Enter')
    await expect.poll(script).toBe('select * from org\n')
  })

  it('starts a new line in a list opened anew', async () => {
    await widget().locator('.monaco-list-row').nth(1).waitFor()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Escape')
    await widget().waitFor({ state: 'hidden' })
    await page.keyboard.press('Control+Space')
    await widget().locator('.monaco-list-row').nth(1).waitFor()
    await page.keyboard.press('Enter')
    await expect.poll(script).toBe('select * from or\n')
  })
})

describe('what the name at the cursor is', () => {
  it('is told in place of the list of suggestions', async () => {
    await type('select * from orders')
    await widget().waitFor()
    await page.keyboard.press('ControlOrMeta+K')
    await page.keyboard.press('ControlOrMeta+I')
    await page.locator('.monaco-hover', { hasText: 'Table in memory.main' }).waitFor()
    expect(await widget().count()).toBe(0)
    await page.keyboard.press('Escape')
  })
})

describe('an alias typed right after a table', () => {
  it('opens no list, so that Down and Enter are for the script', async () => {
    await put('\nwhere total > 1')
    await page.keyboard.press(START_OF_SCRIPT)
    await page.keyboard.type('select * from orders o', { delay: 15 })
    await noList()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await expect.poll(script).toMatch(/^select \* from orders o\nwhere total > 1\n$/)
  })

  it('has the list with Ctrl+Space, and by itself for WHERE and JOIN', async () => {
    await type('select * from orders o')
    await noList()
    await page.keyboard.press('Control+Space')
    await widget().locator('.monaco-list-row').first().waitFor()
    await type('select * from orders wh')
    await expect.poll(highlighted).toBe('where')
    await page.keyboard.press('Tab')
    await expect.poll(script).toBe('select * from orders where')
  })
})

describe('Down and Enter in a list that opened by itself', () => {
  it.each(['select sum(total) to', 'select sum(total) s', 'select id i'])(
    'are for the script after an expression of the SELECT list, which may be getting its alias: %s',
    async (typed) => {
      await put('\nfrom orders')
      await page.keyboard.press(START_OF_SCRIPT)
      await page.keyboard.type(typed, { delay: 15 })
      await noList()
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await expect.poll(script).toBe(`${typed}\nfrom orders\n`)
    }
  )

  it.each([
    'select distinct on (id) id i',
    'select distinct on (id) id t',
    'select id is distinct from 1 t',
    'select id is not distinct from 1 t',
    'select now()::timestamp with time zone t',
    'select * t',
    'select * from orders pivot (sum(total) for id in (1)) t',
    "select interval '1 day' t",
    'select * from range(3) with ordinality t'
  ])('are for the script where an alias may be begun after words that also start clauses, a star or a bracket: %s', async (typed) => {
    await put(typed.slice(0, -1))
    await page.keyboard.type(typed.slice(-1))
    await noList()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await expect.poll(script).toBe(`${typed}\n`)
  })

  it.each([
    'select list_transform([1], lambda t',
    'create table t (s struct(a int, t',
    'create table s2 (id integer, constraint t',
    'unpivot orders on total into name n',
    'unpivot orders on total into name n value t',
    'select * from orders unpivot (t',
    'select * from range(3) with ordinality as r(t',
    'select struct_pack(t',
    'create type u2 as union(a int, t'
  ])('start a new line where a name is being made up, where no list opens: %s', async (typed) => {
    await put(typed.slice(0, -1))
    await page.keyboard.type(typed.slice(-1))
    await noList()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    // On the last line Down goes to its end, after the brackets the editor closed by itself.
    await expect.poll(script).toContain('\n')
    expect((await script()).replace(/\)*\n$/, '')).toBe(typed)
  })

  it('take the column of the first expression after DISTINCT ON (...)', async () => {
    await put('\nfrom orders')
    await page.keyboard.press(START_OF_SCRIPT)
    await page.keyboard.type('select distinct on (id) tot', { delay: 15 })
    await expect.poll(highlighted).toBe('total')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Enter')
    await expect.poll(script).toBe('select distinct on (id) total\nfrom orders')
  })

  it('take ZONE of TIMESTAMP WITH TIME ZONE', async () => {
    await type('select now()::timestamp with time zo')
    await expect.poll(highlighted).toBe('zone')
    await page.keyboard.press('Tab')
    await expect.poll(script).toBe('select now()::timestamp with time zone')
  })

  it('start a new line where a name is being made, where no list opens', async () => {
    await type('create table or')
    await noList()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await expect.poll(script).toBe('create table or\n')
  })

  it('start a new line after a name typed out whole', async () => {
    await put('create table orders_old(id integer)')
    await runToEnd(page)
    await succeeded(page)
    // The editor hears of the table with Object Explorer, after the run is over.
    await page.locator('.tree-row', { hasText: 'main.orders_old' }).waitFor()
    await type('select * from orders')
    await widget().locator('.monaco-list-row').nth(1).waitFor()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await expect.poll(script).toBe('select * from orders\n')
  })
})

describe('Tab after the name of something new', () => {
  const names = ['id', 'price', 'total', 'code', 'status', 'city', 'cust_id', 'year', 'age', 'name', 'type']

  it('is white space in the columns of CREATE TABLE, however fast it is pressed', async () => {
    await put('')
    await page.keyboard.type('create table zz (', { delay: 15 })
    for (const name of names) {
      await page.keyboard.type(name, { delay: 15 })
      await page.keyboard.press('Tab')
      await page.keyboard.type('int,', { delay: 15 })
    }
    await expect.poll(script).toMatch(new RegExp(`^create table zz \\(${names.map((name) => `${name}\\s+int,`).join('')}\\)$`))
  })

  it.each([
    'create table zz (id',
    'create table zz (code',
    'create table zz (id int, status',
    'create table or',
    'with cte',
    'alter table orders add column ph',
    'alter table orders rename to or'
  ])('is white space where no list has opened: %s', async (typed) => {
    await type(typed)
    await noList()
    await page.keyboard.press('Tab')
    await page.keyboard.type('x')
    await expect.poll(async () => (await script()).replace(/\)$/, '').replace(/\s+x$/, '<Tab>x')).toBe(`${typed}<Tab>x`)
  })

  it('completes PRIMARY once it is clearly begun, and Ctrl+Space has the full list', async () => {
    await type('create table zz (id int, prim')
    await expect.poll(highlighted).toBe('primary')
    await page.keyboard.press('Tab')
    await expect.poll(script).toBe('create table zz (id int, primary)')
    await type('create table zz (c')
    await noList()
    await page.keyboard.press('Control+Space')
    await widget().locator('.monaco-list-row').nth(1).waitFor()
  })
})

describe('Tab after a word typed out whole', () => {
  it.each([
    'select id from',
    'select * from orders where',
    'select * from orders where id = 1 and',
    'select * from orders order by',
    'select * from orders',
    'select * from orders where total',
    'create table zz (a int',
    'create table zz (a bool'
  ])('is white space in a list that opened by itself: %s', async (typed) => {
    await type(typed)
    await widget().locator('.monaco-list-row').first().waitFor()
    await page.keyboard.press('Tab')
    await widget().waitFor({ state: 'hidden' })
    await page.keyboard.type('5')
    await expect.poll(async () => (await script()).replace(/\)$/, '').replace(/\s+5$/, '<Tab>5')).toBe(`${typed}<Tab>5`)
    // The white space is a step of its own, undone without the word.
    await page.keyboard.press('ControlOrMeta+Z')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(async () => (await script()).replace(/\)$/, '')).toBe(typed)
  })

  it('lines up a script typed without a pause', async () => {
    await put('')
    for (const word of ['select', 'id', 'from', 'orders', 'where', 'id', '=', '5', 'and', 'total', '=', '6', 'order by', 'id']) {
      await page.keyboard.type(word)
      await page.keyboard.press('Tab')
    }
    await expect
      .poll(async () => (await script()).trim().split(/\s+/).join(' '))
      .toBe('select id from orders where id = 5 and total = 6 order by id')
  })

  it('leaves the script alone where Tab moves to the rest of the window, which it does once the list is closed', async () => {
    const inEditorNow = (): Promise<boolean> => page.evaluate(() => document.activeElement?.closest('.editor-host') != null)
    await put('')
    await page.keyboard.press('Control+Shift+M')
    await page.keyboard.type('select 1 from', { delay: 15 })
    await widget().locator('.monaco-list-row').first().waitFor()
    await page.keyboard.press('Tab')
    await widget().waitFor({ state: 'hidden' })
    expect(await script()).toBe('select 1 from')
    expect(await inEditorNow()).toBe(true)
    await page.keyboard.press('Tab')
    await expect.poll(inEditorNow).toBe(false)
    await page.keyboard.press('Control+Shift+M')
  })

  it('takes the suggestion the user has gone to all the same, and one that was asked for', async () => {
    await type('create table zz (a int')
    await widget().locator('.monaco-list-row').nth(1).waitFor()
    await page.keyboard.press('ArrowDown')
    await expect.poll(highlighted).not.toBe('int')
    const wanted = await highlighted()
    await page.keyboard.press('Tab')
    await expect.poll(script).toBe(`create table zz (a ${wanted})`)
    await type('select * from orders o')
    await noList()
    await page.keyboard.press('Control+Space')
    await widget().locator('.monaco-list-row').first().waitFor()
    const first = await highlighted()
    await page.keyboard.press('Tab')
    await expect.poll(script).toBe(`select * from orders ${first}`)
  })
})

it('has nothing to complain about', () => {
  expect(problems).toEqual([])
})
