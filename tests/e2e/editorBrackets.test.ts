/** Brackets and quotes in the editor of the real app, which closes them as they are typed and has what is typed take their place. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, openApp, runToEnd, START_OF_SCRIPT } from './app'
import { inScript, makeOrders, noteProblems } from './script'

let app: ElectronApplication
let page: Page
let userData: string
const problems: string[] = []

const { widget, script, inEditor, put, type, highlighted } = inScript(() => page)

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  ;({ app, page } = await openApp(userData, { watch: noteProblems(problems) }))
  await makeOrders(page)
})

afterAll(() => closeAndRemove(app, userData))

describe('brackets and quotes', () => {
  it.each([
    "select * from customers where name like '%(%';",
    "select split_part(name, '(', 1), replace(name, '[', '') from customers;",
    "select 'it''s (', '', '''' || name;",
    "select 'say \"', \"size (cm\" from customers;",
    "select $$ it's (a $$, e'\\'(' from customers;",
    'select sum(a), [1, 2], {b: (1)} from customers;'
  ])('are what was typed, and nothing more: %s', async (sql) => {
    await type(sql)
    await expect.poll(script).toBe(sql)
  })

  it('are left alone in a comment, whose line the next one starts after', async () => {
    const sql = '-- a list (of [some\nselect 1;'
    await type(sql)
    await expect.poll(script).toBe(sql)
  })

  it('are closed as they are typed in the code', async () => {
    await type('select sum(')
    await expect.poll(script).toBe('select sum()')
  })

  it.each([
    [
      'create table t (\nid int,\nname varchar\n);\nselect 1;',
      'create table t (\n    id int,\n    name varchar\n);\nselect 1;'
    ],
    ['select * from (\nselect 1\n) t', 'select * from (\n    select 1\n) t'],
    // Closed at the end of the last line, and one in the other.
    ['select * from (\nselect (1 +\n2)) t', 'select * from (\n    select (1 +\n    2)) t'],
    ["select [\n1\n] as l, 'a\nb' as s;", "select [\n    1\n] as l, 'a\nb' as s;"],
    // Not by what is none.
    ["select (\n')' -- )\n);", "select (\n    ')' -- )\n);"]
  ])('take the place of those the editor made, over several lines: %j', async (typed, wanted) => {
    await type('')
    for (const [index, line] of typed.split('\n').entries()) {
      if (index > 0) {
        // Enter is for the script only: a list that has opened by itself takes it for no suggestion nobody has gone to.
        await page.keyboard.press('Enter')
      }
      await page.keyboard.type(line, { delay: 15 })
    }
    await expect.poll(script).toBe(wanted)
  })

  it('are put back where they were by one Undo', async () => {
    await type('select (')
    await page.keyboard.press('Enter')
    await page.keyboard.type('1')
    await page.keyboard.press('Enter')
    await expect.poll(script).toBe('select (\n    1\n    \n)')
    await page.keyboard.type(')')
    await expect.poll(script).toBe('select (\n    1\n)')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(script).toBe('select (\n    1\n    \n)')
  })

  /** Does each step, a key in <> or something to type, or waits where it is a script for the editor to have come to it. */
  async function go(...all: (string | { script: string })[]): Promise<void> {
    for (const step of all) {
      if (typeof step !== 'string') await expect.poll(script).toBe(step.script)
      else if (step.startsWith('<')) await page.keyboard.press(step.slice(1, -1))
      else await page.keyboard.type(step, { delay: 15 })
    }
  }
  /** The same in an empty script. */
  async function steps(...all: (string | { script: string })[]): Promise<void> {
    await put('')
    await go(...all)
  }
  /** Leaves two empty lines with a cursor on each. */
  async function twoCursors(): Promise<void> {
    await put('\n')
    await page.keyboard.press(START_OF_SCRIPT)
    await page.keyboard.press(process.platform === 'linux' ? 'Shift+Alt+ArrowDown' : 'ControlOrMeta+Alt+ArrowDown')
  }
  const undo = '<ControlOrMeta+Z>'
  const redo = '<ControlOrMeta+Shift+Z>'

  it('take the place of those the editor made also after an Undo or a Redo', async () => {
    const open = { script: 'select (\n    1\n    \n)' }
    const shut = { script: 'select (\n    1\n)' }
    // Of the bracket, once and again.
    await steps('select (', '<Enter>', '1', '<Enter>', ')', shut, undo, open, redo, shut, undo, open, ') t;', { script: 'select (\n    1\n) t;' })
    // Of the Enter that took it to another line, and of that Undo.
    await steps('select (', '<Enter>', { script: 'select (\n    \n)' }, undo, { script: 'select ()' }, '1) t;', { script: 'select (1) t;' })
    await steps('select (', '<Enter>', undo, { script: 'select ()' }, redo, { script: 'select (\n    \n)' }, '1', '<Enter>', ');', { script: 'select (\n    1\n);' })
    // Of one in another, both on one line.
    await steps('f(g(', '<Enter>', '1', '<Enter>', '))', { script: 'f(g(\n    1\n))' }, undo, { script: 'f(g(\n    1\n))' }, undo, { script: 'f(g(\n    1\n    \n))' }, '));', {
      script: 'f(g(\n    1\n));'
    })
    await steps("select 'a", '<Enter>', "b'", { script: "select 'a\nb'" }, undo, { script: "select 'a\nb'" }, "';", { script: "select 'a\nb';" })
  })

  it('are added once the cursor has left those the editor made, as they are then for others', async () => {
    // Wrapped in another, of which this one is.
    await steps('select (', '<Enter>', '1', '<ArrowDown>', '<End>', ' + 2;', '<ArrowUp>', '<ArrowUp>', '<End>', '<ArrowLeft>', '(', { script: 'select ((\n    1\n) + 2;' })
    await steps('select (', '<Enter>', '1', '<ArrowUp>', '<Home>', '<ArrowDown>', '<End>', ')', { script: 'select (\n    1)\n)' })
    // On one line that is Monaco's own way.
    await steps('select (1', '<Home>', '<End>', '<ArrowLeft>', ')', { script: 'select (1))' })
    // Not by going about inside them.
    await steps('select (', '<Enter>', '1', '<Home>', '<Shift+End>', '2', '<Enter>', ');', { script: 'select (\n    2\n);' })
  })

  it('of a string that ends in a backslash are not doubled, as that is no escape in SQL', async () => {
    const sql = "select split_part(path, '\\', 1), e'a\\'b' from files;"
    await steps(sql, { script: sql })
  })

  it('take the place of those the editor made after another query window was in front', async () => {
    await steps('select (', '<Enter>', '1', { script: 'select (\n    1\n)' })
    const tabs = page.locator('.doc-tabs [role="tab"]')
    const count = await tabs.count()
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(() => tabs.count()).toBe(count + 1)
    await expect.poll(inEditor).toBe('')
    await page.keyboard.press('ControlOrMeta+F4')
    await expect.poll(() => tabs.count()).toBe(count)
    await page.locator('.doc-tabs [role="tab"]').first().waitFor()
    await expect.poll(async () => (await inEditor()).replaceAll('\r\n', '\n')).toBe('select (\n    1\n)')
    await page.keyboard.press('Enter')
    await page.keyboard.type(');')
    await expect.poll(script).toBe('select (\n    1\n);')
  })

  it('are not doubled by the quote typed after a suggestion that wrote it, but are by a second one', async () => {
    await put('create or replace table "my tab" ("my col" int);')
    await runToEnd(page)
    await page.locator('.tree-row', { hasText: 'my tab' }).waitFor()
    const taken = async (sql: string, first: string, written: string): Promise<void> => {
      await type(sql)
      await expect.poll(highlighted).toBe(first)
      await page.keyboard.press('Tab')
      await expect.poll(script).toBe(written)
    }
    await taken('select * from "my t', 'my tab', 'select * from "my tab"')
    await page.keyboard.type('" t;')
    await expect.poll(script).toBe('select * from "my tab" t;')
    await taken('select * from "my tab" t where t."my', 'my col', 'select * from "my tab" t where t."my col"')
    await page.keyboard.type('" = 1')
    await expect.poll(script).toBe('select * from "my tab" t where t."my col" = 1')
    await taken('select * from "my t', 'my tab', 'select * from "my tab"')
    await page.keyboard.type('""')
    await expect.poll(script).toBe('select * from "my tab""')
    // Any other key says that the quote has been seen.
    await taken('select * from "my t', 'my tab', 'select * from "my tab"')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.type('"')
    await expect.poll(script).toBe('select * from "my tab""')
  })

  it('are not doubled by the quote typed after an Undo of the suggestion that wrote it', async () => {
    await put('create or replace table "my tab" ("my col" int);')
    await runToEnd(page)
    await page.locator('.tree-row', { hasText: 'my tab' }).waitFor()
    const taken = async (take: () => Promise<void>): Promise<void> => {
      await page.keyboard.type('select * from "my', { delay: 15 })
      await expect.poll(highlighted).toBe('my tab')
      await take()
    }
    const tab = (): Promise<void> => page.keyboard.press('Tab')
    for (const take of [tab, () => widget().locator('.monaco-list-row.focused').click()]) {
      await put('')
      await taken(take)
      await go({ script: 'select * from "my tab"' }, undo, { script: 'select * from "my"' }, ' tab" t;', { script: 'select * from "my tab" t;' })
    }
    // Once more, by Redo.
    await put('')
    await taken(tab)
    const [whole, begun] = [{ script: 'select * from "my tab"' }, { script: 'select * from "my"' }]
    await go(whole, undo, begun, redo, whole, undo, begun, '";', { script: 'select * from "my";' })
    // At two cursors, one on each line.
    await twoCursors()
    await taken(tab)
    await go({ script: 'select * from "my tab"\nselect * from "my tab"' }, undo, { script: 'select * from "my"\nselect * from "my"' }, ' tab" t;', {
      script: 'select * from "my tab" t;\nselect * from "my tab" t;'
    })
  })

  it('take the place of those the editor made at each of several cursors, over several lines', async () => {
    await twoCursors()
    const twice = (text: string) => ({ script: `${text}\n${text}` })
    await go('select (', '<Enter>', '1', '<Enter>', ')', twice('select (\n    1\n)'), undo, twice('select (\n    1\n    \n)'), ') t;', twice('select (\n    1\n) t;'))
  })

  it('are not doubled by the bracket typed after a suggestion that wrote them, but are by a second one', async () => {
    const taken = async (): Promise<void> => {
      await type('select coun')
      await expect.poll(highlighted).toBe('count')
      await page.keyboard.press('Tab')
      await expect.poll(script).toBe('select count()')
    }
    await taken()
    await page.keyboard.type('(*) as n from orders;')
    await expect.poll(script).toBe('select count(*) as n from orders;')
    await taken()
    await page.keyboard.type('((id)) from orders;')
    await expect.poll(script).toBe('select count((id)) from orders;')
    // Any other key says that the brackets have been seen.
    await taken()
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.type('(id)')
    await expect.poll(script).toBe('select count((id))')
  })
})

it('has nothing to complain about', () => {
  expect(problems).toEqual([])
})
