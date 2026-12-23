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
  ])('start a new line where a name is being made up, though the list opened: %s', async (typed) => {
    await put(typed.slice(0, -1))
    await page.keyboard.type(typed.slice(-1))
    await widget().locator('.monaco-list-row').nth(1).waitFor()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    // The new line has the brackets the editor closed by itself.
    await expect.poll(script).toContain('\n')
    expect((await script()).split('\n')).toEqual([typed, expect.stringMatching(/^\)*$/)])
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

  it('start a new line where a name is being made, though the list opened', async () => {
    await type('create table or')
    await widget().locator('.monaco-list-row').nth(1).waitFor()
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

it('has nothing to complain about', () => {
  expect(problems).toEqual([])
})
