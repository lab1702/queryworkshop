/** The editor in the real app: suggestions and Enter, text dropped in it, its menus and commands, its colours, and a newer text of its file. */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { CDPSession, ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { EditorHandle } from '../../src/renderer/src/components/Editor'
import { clickInScript, closeAndRemove, END_OF_SCRIPT, launchApp, runToEnd, START_OF_SCRIPT, succeeded } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let cdp: CDPSession
let userData: string
let dir: string
const problems: string[] = []

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const widget = () => page.locator('.suggest-widget.visible')
const activeTitle = (): Promise<string> => page.locator('.doc-tabs [role="tab"][aria-selected="true"]').innerText()

/** Calls what the page has the editor do, on the handle React gave the page. */
async function editor<K extends keyof EditorHandle>(method: K, ...args: Parameters<EditorHandle[K]>): Promise<ReturnType<EditorHandle[K]>> {
  return page.evaluate(
    ([name, given]) => {
      const host = document.querySelector('.editor-host')!
      let fiber = (host as any)[Object.keys(host).find((key) => key.startsWith('__reactFiber$'))!]
      while (!fiber.memoizedProps?.ref?.current?.getRunText) fiber = fiber.return
      return fiber.memoizedProps.ref.current[name](...given)
    },
    [method, args] as [string, any[]]
  )
}
/** The id of the query window in front, which its tab is named by. */
const activeId = async (): Promise<string> =>
  (await page.locator('.doc-tabs [role="tab"][aria-selected="true"]').getAttribute('id'))!.split('-tab-')[1]
/** The whole script, with the line ends it has: those of the system in a window that began empty. */
const written = async (): Promise<string> => (await editor('snapshot', await activeId())).text
const script = async (): Promise<string> => (await written()).replaceAll('\r\n', '\n')
/** The script the editor shows and types in, which is that of the tab in front only a moment after the tab has changed. */
const inEditor = async (): Promise<string> => (await editor('getRunText')).script!
/** Waits by the page's own clock: whatever it was to do sooner is done then, however slow it is. */
const pageWaits = (ms: number): Promise<void> => page.evaluate((wait) => new Promise<void>((done) => setTimeout(done, wait)), ms)

/** Puts a script in the editor at once, without the list of suggestions. */
async function put(sql: string): Promise<void> {
  await clickInScript(page)
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Delete')
  if (sql !== '') await page.keyboard.insertText(sql)
}
/** Types it, as a user would. */
async function type(sql: string): Promise<void> {
  await put('')
  await page.keyboard.type(sql, { delay: 15 })
}
/** Waits for longer than a list that opens by itself takes to be made, and then to be shown. */
const noList = async (): Promise<void> => {
  await pageWaits(250)
  await pageWaits(250)
  expect(await widget().count()).toBe(0)
}
const highlighted = (): Promise<string> => widget().locator('.monaco-list-row.focused .label-name').innerText()

/** Where a piece of the script is on screen: the middle of its line, at its start or its end. */
async function pointAt(text: string, end = false): Promise<{ x: number; y: number }> {
  // The text is in the editor before it has drawn it.
  await expect
    .poll(async () => (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' '))
    .toContain(text)
  return page.evaluate(
    ([wanted, atEnd]) => {
      const lines = [...document.querySelectorAll('.monaco-editor .view-line')]
      const walker = document.createTreeWalker(lines.find((line) => line.textContent!.replaceAll('\u00a0', ' ').includes(wanted))!, NodeFilter.SHOW_TEXT)
      const nodes: Text[] = []
      while (walker.nextNode()) nodes.push(walker.currentNode as Text)
      let index = nodes.map((node) => node.data).join('').replaceAll('\u00a0', ' ').indexOf(wanted) + (atEnd ? wanted.length : 0)
      const node = nodes.find((each) => index <= each.data.length || ((index -= each.data.length), false))!
      const range = document.createRange()
      range.setStart(node, index)
      range.setEnd(node, index)
      const { x, y, height } = range.getBoundingClientRect()
      return { x, y: y + height / 2 }
    },
    [text, end] as const
  )
}

async function dropText(text: string, at: { x: number; y: number }, letGo = true): Promise<void> {
  const data = { items: [{ mimeType: 'text/plain', data: text }], files: [], dragOperationsMask: 1 }
  for (const step of letGo ? (['dragEnter', 'dragOver', 'drop'] as const) : (['dragEnter', 'dragOver'] as const)) {
    await cdp.send('Input.dispatchDragEvent', { type: step, ...at, data })
  }
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-editor-'))
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  page.on('pageerror', (error) => problems.push(String(error)))
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text())
  })
  cdp = await page.context().newCDPSession(page)
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
  await put('create table orders(id integer, total integer); create table orgs(id integer, name varchar)')
  await page.keyboard.press('F5')
  await succeeded(page)
  await page.locator('.tree-row', { hasText: 'main.orgs' }).waitFor()
})

afterAll(() => closeAndRemove(app, userData, dir))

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

describe('the mouse in the script', () => {
  it('selects the word it double-clicks, also beside a bracket or a quote', async () => {
    const sql = "select coalesce(name, 'New York') from orgs where (id, total)"
    for (const [word, end, written] of [
      ['name', false, "select coalesce(Z, 'New York') from orgs where (id, total)"],
      ['New', false, "select coalesce(name, 'Z York') from orgs where (id, total)"],
      ['total', true, "select coalesce(name, 'New York') from orgs where (id, Z)"]
    ] as const) {
      await put(sql)
      // Once all of it is drawn: the word was somewhere else in what the last round left.
      await pointAt(sql)
      const { x, y } = await pointAt(word, end)
      // Just inside the word, where the bracket is nearer than its next letter.
      await page.mouse.dblclick(end ? x - 1 : x + 1, y)
      await page.keyboard.type('Z')
      await expect.poll(script).toBe(written)
    }
  })

  it('selects a column block with Alt held, and adds a cursor with Ctrl or Cmd held', async () => {
    await put('aaa\nbbb\nccc\nddd')
    const from = await pointAt('aaa')
    const to = await pointAt('cc')
    const letter = ((await pointAt('ccc', true)).x - to.x) / 3
    await page.mouse.move(from.x + 1, from.y)
    await page.keyboard.down('Alt')
    await page.mouse.down()
    await page.mouse.move(to.x + letter, to.y, { steps: 5 })
    await page.mouse.move(to.x + 2 * letter, to.y, { steps: 5 })
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await page.keyboard.type('Z')
    await expect.poll(script).toBe('Za\nZb\nZc\nddd')

    await put('aaa\nbbb')
    const [first, second] = [await pointAt('aaa'), await pointAt('bbb')]
    await page.mouse.click(first.x + 1, first.y)
    await page.keyboard.down('ControlOrMeta')
    await page.mouse.click(second.x + 1, second.y)
    await page.keyboard.up('ControlOrMeta')
    await page.keyboard.type('Z')
    await expect.poll(script).toBe('Zaaa\nZbbb')
  })
})

describe('text dropped in the editor', () => {
  it('goes in as it is where it is dropped, and Undo takes it out in one step', async () => {
    await put('select * from ;\nselect 2')
    await dropText('"Order Details" $0', await pointAt(';'))
    await expect.poll(script).toBe('select * from "Order Details" $0;\nselect 2')
    // The keyboard is in the script, after what was dropped, with nothing selected.
    await page.keyboard.type(' x')
    await expect.poll(script).toBe('select * from "Order Details" $0 x;\nselect 2')
    await page.keyboard.press('ControlOrMeta+Z')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(script).toBe('select * from ;\nselect 2')
  })

  it('shows where it would go until the drag is over', async () => {
    await put('select 1')
    const at = await pointAt('1')
    await dropText('x', at, false)
    // A drag tells of itself all the time, and without that the mark goes after a second.
    const data = { items: [{ mimeType: 'text/plain', data: 'x' }], files: [], dragOperationsMask: 1 }
    await expect
      .poll(async () => {
        await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...at, data })
        return page.locator('.monaco-editor .dnd-target').count()
      })
      .toBe(1)
    await cdp.send('Input.dispatchDragEvent', { type: 'dragCancel', ...at, data: { items: [], files: [], dragOperationsMask: 1 } })
    await page.locator('.monaco-editor .dnd-target').waitFor({ state: 'detached' })
    expect(await script()).toBe('select 1')
  })

  it('leaves a selection dragged within the editor to be moved', async () => {
    await put('select a, b from t')
    const from = await pointAt('a, ')
    const until = await pointAt('a, ', true)
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(until.x, until.y, { steps: 5 })
    await page.mouse.up()
    const to = await pointAt(' from')
    await page.mouse.move(from.x + 4, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 10 })
    await page.mouse.up()
    await expect.poll(script).toBe('select ba,  from t')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(script).toBe('select a, b from t')
  })
})

describe('Execute in the editor', () => {
  it('is at the top of the right-click menu with its key, and runs the script', async () => {
    await put("select 'from the menu' as said")
    await page.locator('.monaco-editor .view-lines').first().click({ button: 'right' })
    const items = page.locator('.monaco-menu .action-item:not(.disabled) .action-menu-item')
    await items.first().waitFor()
    expect(await items.first().locator('.action-label').innerText()).toBe('Execute')
    expect(await items.first().locator('.keybinding').innerText()).toBe('F5')
    // Monaco takes no click in the first moment, in which it may still be that of the right button.
    await pageWaits(300)
    await runToEnd(page, () => items.first().click())
    await page.locator('.grid-cell', { hasText: 'from the menu' }).waitFor()
    await succeeded(page)
    // And from the keyboard, which the menu starts with no item for.
    await put("select 'from the keys' as said")
    await page.keyboard.press('Shift+F10')
    await items.first().waitFor()
    await page.keyboard.press('ArrowDown')
    await runToEnd(page, () => page.keyboard.press('Enter'))
    await page.locator('.grid-cell', { hasText: 'from the keys' }).waitFor()
  })

  it('is followed by Format SQL with its key, which formats the selection or all of the script', async () => {
    const keys = async (name: string): Promise<string | null> => {
      const item = page.locator('.monaco-menu .action-menu-item', { hasText: name })
      await item.waitFor()
      const key = item.locator('.keybinding')
      return (await key.count()) === 0 ? '' : key.innerText()
    }
    const formatKey = process.platform === 'darwin' ? '⇧⌥F' : 'Shift+Alt+F'
    const closed = (): Promise<void> => page.locator('.monaco-menu').waitFor({ state: 'detached' })
    await put('select   1;\nselect   2;')
    await page.keyboard.press('Shift+F10')
    expect(await keys('Format SQL')).toBe(formatKey)
    // Not a second time, by the names Monaco has for it.
    expect(await page.locator('.monaco-menu .action-menu-item', { hasText: /Format (Document|Selection)/ }).count()).toBe(0)
    await page.keyboard.press('Escape')
    await closed()
    await page.keyboard.press(START_OF_SCRIPT)
    await page.keyboard.press('Shift+End')
    await page.keyboard.press('Shift+F10')
    await page.locator('.monaco-menu .action-menu-item', { hasText: 'Format SQL' }).waitFor()
    // Monaco takes no click in the first moment, in which it may still be that of the right button.
    await pageWaits(300)
    await page.locator('.monaco-menu .action-menu-item', { hasText: 'Format SQL' }).click()
    await expect.poll(script).toBe('SELECT 1;\nselect   2;')
  })

  it('is in the command palette with others of the app', async () => {
    await put("select 'from the palette' as said")
    await page.keyboard.press('F1')
    await page.locator('.quick-input-widget').waitFor()
    // Each command is looked for by its whole name: the list has rows only for as many as the window has room for.
    await page.keyboard.type('Query Workshop: New Query')
    const rows = page.locator('.quick-input-widget .monaco-list-row')
    await expect.poll(() => rows.first().innerText()).toContain('Query Workshop: New Query')
    for (let left = 'New Query'.length; left > 0; left--) await page.keyboard.press('Backspace')
    await expect.poll(() => page.locator('.quick-input-widget input').inputValue()).toMatch(/Query Workshop: $/)
    await page.keyboard.type('Execute')
    await expect.poll(() => rows.first().innerText()).toContain('Query Workshop: Execute')
    expect(await rows.first().locator('.monaco-keybinding').innerText()).toBe('F5')
    await runToEnd(page, () => page.keyboard.press('Enter'))
    await page.locator('.grid-cell', { hasText: 'from the palette' }).waitFor()
  })
})

describe('the list of commands', () => {
  /** What the list has for some words, each with the key it shows. */
  async function listed(words: string, first: string): Promise<string[]> {
    await page.locator('.monaco-editor .view-lines').first().click()
    await page.keyboard.press('F1')
    await page.locator('.quick-input-widget').waitFor()
    await page.keyboard.type(words)
    const rows = page.locator('.quick-input-widget .monaco-list-row')
    await expect.poll(() => rows.first().innerText()).toContain(first)
    const all = await rows.evaluateAll((each) => each.map((row) => row.getAttribute('aria-label')!))
    await page.keyboard.press('Escape')
    await page.locator('.quick-input-widget').waitFor({ state: 'hidden' })
    return all
  }

  /** Chooses one of the app’s own commands from the list. */
  const choose = async (name: string): Promise<void> => {
    await page.keyboard.press('F1')
    await page.locator('.quick-input-widget').waitFor()
    await page.keyboard.type(`Query Workshop: ${name}`)
    await expect.poll(() => page.locator('.quick-input-widget .monaco-list-row.focused').innerText()).toContain(name)
    await page.keyboard.press('Enter')
    await page.locator('.quick-input-widget').waitFor({ state: 'hidden' })
  }

  it('has the app’s own commands with their keys, and no key of Monaco’s that does something else', async () => {
    await put('select 1')
    const mod = process.platform === 'darwin' ? 'Command' : 'Control'
    expect(await listed('estimated', 'Display Estimated')).toEqual([`Query Workshop: Display Estimated Execution Plan, ${mod}+L`])
    expect(await listed('dark mode', 'Dark Mode')).toContain('Query Workshop: Dark Mode')
    expect(await listed('expand line', 'Expand Line')).toContain('Expand Line Selection')
    expect(await listed('insert line below', 'Insert Line Below')).toContain('Insert Line Below')
    expect((await listed('find next', 'Find Next'))[0]).toBe(process.platform === 'darwin' ? 'Find Next, Command+G' : 'Find Next, F3')
    const format = await listed('format', 'Format SQL')
    expect(format).toHaveLength(1)
  })

  it('undoes, redoes and selects in the script, and opens what the Help menu does', async () => {
    await put('')
    await page.keyboard.insertText('select 1')
    await expect.poll(script).toBe('select 1')
    await choose('Undo')
    // By words, as the key does.
    await expect.poll(script).toBe('select')
    await choose('Redo')
    await expect.poll(script).toBe('select 1')
    await choose('Select All')
    await page.keyboard.insertText('select 2')
    await expect.poll(script).toBe('select 2')
    await app.evaluate(({ shell }) => {
      const kept = globalThis as { opened?: string[] }
      kept.opened = []
      shell.openExternal = async (url) => void kept.opened!.push(url)
    })
    await choose('Documentation')
    await expect.poll(() => app.evaluate(() => (globalThis as { opened?: string[] }).opened)).toEqual([
      'https://github.com/lab1702/queryworkshop/blob/main/docs/guide.md'
    ])
  })

  it('makes the window larger, and its normal size again', async () => {
    const width = (): Promise<number> => page.evaluate(() => window.innerWidth)
    const before = await width()
    await choose('Zoom Window In')
    await expect.poll(width).toBeLessThan(before)
    await choose('Reset Window Zoom')
    await expect.poll(width).toBe(before)
  })

  it('goes to the underlined error with F8, and says what it is, or that there is none', async () => {
    await put('select 1;\nselect a from no_such_table;')
    await runToEnd(page)
    await page.locator('.monaco-editor .squiggly-error').waitFor()
    await page.locator('.monaco-editor .view-lines').first().click()
    await page.keyboard.press(START_OF_SCRIPT)
    const place = page.locator('.status-item.is-place')
    await expect.poll(() => place.innerText()).toBe('Ln 1, Col 1')
    for (const key of ['F8', 'Shift+F8']) {
      await page.keyboard.press(key)
      await expect.poll(() => place.innerText()).toBe('Ln 2, Col 15')
      await page.locator('.monaco-hover', { hasText: 'no_such_table' }).first().waitFor()
      expect(await page.evaluate(() => document.activeElement!.matches('.native-edit-context, .inputarea'))).toBe(true)
    }
    await put('select 1')
    await page.keyboard.press('F8')
    await status('No error is marked in this script.')
  })
})

describe('the commands of the menus', () => {
  it('open Find, Replace and Go to Line', async () => {
    await put('select 1')
    await editor('command', 'find')
    await page.locator('.find-widget.visible').waitFor()
    expect(await page.locator('.find-widget.visible.replaceToggled').count()).toBe(0)
    await editor('command', 'replace')
    await page.locator('.find-widget.visible.replaceToggled').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.find-widget.visible').waitFor({ state: 'detached' })
    await editor('command', 'goToLine')
    await page.locator('.quick-input-widget').waitFor()
    await page.keyboard.press('Escape')
  })

  it('work in the script from wherever the keyboard is', async () => {
    await put('select 1')
    await page.getByLabel('Current database').focus()
    await editor('command', 'toggleComment')
    await expect.poll(script).toBe('-- select 1')
    await editor('command', 'toggleComment')
    await expect.poll(script).toBe('select 1')
    await editor('command', 'toggleTabFocus')
    await status(/Tab moves/i)
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => document.activeElement!.closest('.monaco-editor') === null)).toBe(true)
    await editor('command', 'toggleTabFocus')
    await expect.poll(() => page.locator('.status-bar').innerText()).not.toMatch(/Tab moves/i)
  })
})

describe('the keys the menus show for the editor', () => {
  const FIND = 'ControlOrMeta+F'
  const REPLACE = process.platform === 'darwin' ? 'Meta+Alt+F' : 'Control+H'
  const GO_TO_LINE = 'Control+G'
  const COMMENT = 'ControlOrMeta+/'
  const TAB_FOCUS = 'Control+Shift+M'
  const UPPER = 'ControlOrMeta+Shift+U'
  const LOWER = 'ControlOrMeta+Shift+L'
  const keyboardIn = (selector: string): Promise<boolean> =>
    page.evaluate((within) => document.activeElement?.closest(within) != null, selector)
  const tabMoves = (): Promise<boolean> => page.locator('.status-bar .status-item', { hasText: 'Tab moves focus' }).isVisible()

  it('work from a grid, a tab of the results, Object Explorer and a splitter, as the menu items do', async () => {
    await put('select 1 as a')
    await runToEnd(page)
    await page.locator('.grid').waitFor()

    // A click on a tab leaves the keyboard on it.
    await page.locator('.pane-tab', { hasText: 'Messages' }).click()
    await page.keyboard.press(FIND)
    await page.locator('.find-widget.visible').waitFor()
    expect(await keyboardIn('.find-widget')).toBe(true)
    // In the find box it is the editor's own key still.
    await page.keyboard.press(FIND)
    expect(await keyboardIn('.find-widget')).toBe(true)
    await page.keyboard.press('Escape')
    await page.locator('.find-widget.visible').waitFor({ state: 'detached' })

    await page.locator('.pane-tab', { hasText: 'Results' }).click()
    await page.keyboard.press(REPLACE)
    await page.locator('.find-widget.visible.replaceToggled').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.find-widget.visible').waitFor({ state: 'detached' })

    await page.locator('.tree-row').first().focus()
    await page.keyboard.press(GO_TO_LINE)
    await page.locator('.quick-input-widget').waitFor()
    // Its box is the editor's, where the keys are the editor's own.
    expect(await keyboardIn('.monaco-editor .quick-input-widget')).toBe(true)
    await page.keyboard.press('Escape')
    await page.locator('.quick-input-widget').waitFor({ state: 'hidden' })

    await page.getByRole('separator', { name: 'Results height' }).focus()
    await page.keyboard.press(COMMENT)
    await expect.poll(script).toBe('-- select 1 as a')
    expect(await keyboardIn('.monaco-editor')).toBe(true)

    // In a grid and on the Results tab the key to find is for the results, and in Object Explorer it goes to its filter.
    for (const place of [page.locator('.grid'), page.locator('.pane-tab', { hasText: 'Results' })]) {
      await place.focus()
      await page.keyboard.press(FIND)
      await page.locator('.find-bar').waitFor()
      expect(await keyboardIn('.find-bar')).toBe(true)
      await page.keyboard.press('Escape')
      await page.locator('.find-bar').waitFor({ state: 'detached' })
    }
    await page.locator('.tree-row').first().focus()
    await page.keyboard.press(FIND)
    expect(await keyboardIn('.explorer input')).toBe(true)
    expect(await page.locator('.find-widget.visible').count()).toBe(0)
  })

  it('make Tab indent again from wherever it has moved the keyboard to', async () => {
    await page.locator('.grid').focus()
    await page.keyboard.press(TAB_FOCUS)
    await expect.poll(tabMoves).toBe(true)
    await page.locator('.monaco-editor .view-lines').first().click()
    await page.keyboard.press('Tab')
    expect(await keyboardIn('.monaco-editor')).toBe(false)
    await page.keyboard.press(TAB_FOCUS)
    await expect.poll(tabMoves).toBe(false)
  })

  it('are done once in the editor, which has them itself', async () => {
    await put('select 1 as a')
    await page.keyboard.press(COMMENT)
    await expect.poll(script).toBe('-- select 1 as a')
    await page.keyboard.press(TAB_FOCUS)
    await expect.poll(tabMoves).toBe(true)
    await page.keyboard.press(TAB_FOCUS)
    await expect.poll(tabMoves).toBe(false)
  })

  it('make the selection, or the word at the cursor, upper or lower case', async () => {
    await put('foo Foo foo')
    await page.keyboard.press(UPPER)
    await expect.poll(script).toBe('foo Foo FOO')
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.press(LOWER)
    await expect.poll(script).toBe('foo foo foo')
    await page.keyboard.press(UPPER)
    await expect.poll(script).toBe('FOO FOO FOO')
    // As the menu does.
    await editor('command', 'lowerCase')
    await expect.poll(script).toBe('foo foo foo')
  })

  it('do the same in the editor and out of it, where the slash of the number pad does nothing', async () => {
    await put('select 1 as a')
    await runToEnd(page)
    await page.locator('.grid').waitFor()
    // Each is followed by the key that does comment: had the first done so too, the line would be as it was.
    await page.locator('.monaco-editor .view-lines').first().click()
    await page.keyboard.press('ControlOrMeta+NumpadDivide')
    await page.keyboard.press(COMMENT)
    await expect.poll(script).toBe('-- select 1 as a')
    await page.locator('.grid').focus()
    await page.keyboard.press('ControlOrMeta+NumpadDivide')
    await page.keyboard.press(COMMENT)
    await expect.poll(script).toBe('select 1 as a')
  })
})

describe('View > Tab Moves Focus', () => {
  /** Whether the item is ticked. */
  const ticked = (): Promise<boolean> =>
    app.evaluate(({ Menu }) => {
      const view = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'View')!
      return view.submenu!.items.find((item) => item.label.replace('&', '') === 'Tab Moves Focus')!.checked
    })
  /** Clicks an item of a menu of the app, as the mouse does. */
  const choose = (menu: string, label: string): Promise<void> =>
    app.evaluate(
      ({ Menu, BrowserWindow }, [menuLabel, itemLabel]) => {
        const items = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === menuLabel)!.submenu!.items
        items.find((item) => item.label.replace('&', '') === itemLabel)!.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
      },
      [menu, label]
    )
  const shown = (): Promise<boolean> => page.locator('.status-bar .status-item', { hasText: 'Tab moves focus' }).isVisible()

  it('is ticked as Tab is, also when it is chosen while a dialog is in front', async () => {
    expect([await ticked(), await shown()]).toEqual([false, false])
    await choose('Help', 'Keyboard Shortcuts')
    await page.locator('dialog.shortcuts').waitFor()
    await choose('View', 'Tab Moves Focus')
    // Before Escape, which goes to the page by another way and could close the dialog first.
    await expect.poll(shown).toBe(true)
    await page.keyboard.press('Escape')
    await page.locator('dialog.shortcuts').waitFor({ state: 'detached' })
    expect(await shown()).toBe(true)
    expect(await ticked()).toBe(true)
    await page.locator('.monaco-editor .view-lines').first().click()
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => document.activeElement!.closest('.monaco-editor') === null)).toBe(true)

    await choose('View', 'Tab Moves Focus')
    await expect.poll(shown).toBe(false)
    expect(await ticked()).toBe(false)
  })
})

describe('to a screen reader', () => {
  const label = (): Promise<string | null> => page.evaluate(() => document.activeElement!.getAttribute('aria-label'))

  it('the editor says which query it has and how the keyboard gets out of it', async () => {
    await page.locator('.monaco-editor .view-lines').first().click()
    expect(await label()).toMatch(
      /^SQLQuery\d+\.sql\. Query text\. Press (Ctrl|Control)\+Shift\+M to make Tab move out of the editor, or F6 to go to the next pane\./
    )
  })

  it('it says the query gone to, also where the keyboard was in the editor already, and only then', async () => {
    const said = page.locator('.editor-announced')
    const active = page.locator('.doc-tab.is-active .doc-tab-name')
    const first = await active.innerText()
    await page.locator('.monaco-editor .view-lines').first().click()
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(() => active.innerText()).not.toBe(first)
    const second = await active.innerText()
    await expect.poll(() => said.textContent()).toBe(second)
    await expect.poll(label).toContain(`${second}. Query text.`)
    await page.keyboard.press('Control+Tab')
    await expect.poll(() => said.textContent()).toBe(first)
    await expect.poll(label).toContain(`${first}. Query text.`)
    // Here the tab says it.
    await page.locator('.doc-tab.is-active [role="tab"]').focus()
    await page.keyboard.press('End')
    await expect.poll(() => active.innerText()).toBe(second)
    await expect.poll(() => said.textContent()).toBe('')
    await page.locator('.monaco-editor .view-lines').first().click()
    await page.keyboard.press('ControlOrMeta+F4')
    await expect.poll(() => active.innerText()).toBe(first)
  })

  it('the script can be read once there is one, and is wrapped, closed and suggested to as before', async () => {
    /** Where Chromium does not tell the app of one, as on Linux, the page is told in its place. */
    const screenReader = (on: boolean): Promise<void> =>
      app.evaluate(({ app: electron, BrowserWindow }, use) => {
        if (process.platform === 'linux') BrowserWindow.getAllWindows()[0].webContents.send('app:screenReader', use)
        else electron.setAccessibilitySupportEnabled(use)
      }, on)
    const text = (): Promise<string | null> => page.evaluate(() => document.activeElement!.textContent)
    await put('select 1 as a;\nselect 2 as b;')
    expect(await text()).not.toContain('select')
    try {
      await screenReader(true)
      await expect.poll(text).toContain('select 1 as a;\nselect 2 as b;')
      expect(await label()).toContain('Query text.')
      await put(`select ${'aaaa, '.repeat(200)}1`)
      const lines = page.locator('.monaco-editor .view-line')
      await expect.poll(() => lines.count()).toBe(1)
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('app:command', 'toggleWordWrap'))
      await expect.poll(() => lines.count()).toBeGreaterThan(2)
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('app:command', 'toggleWordWrap'))
      await expect.poll(() => lines.count()).toBe(1)
      await type('select coun')
      await expect.poll(highlighted).toBe('count')
      await page.keyboard.press('Tab')
      await page.keyboard.type('(*) from (')
      await page.keyboard.press('Enter')
      await page.keyboard.type('select 1')
      await page.keyboard.press('Enter')
      await page.keyboard.type(')')
      await expect.poll(script).toBe('select count(*) from (\n    select 1\n)')
      await expect.poll(text).toContain('select count(*) from (')
    } finally {
      await screenReader(false)
    }
    await expect.poll(text).not.toContain('select')
  })

  it("the grid's menu has its keys apart from the names of its items", async () => {
    await put('select 1 as one')
    await runToEnd(page)
    await page.locator('.grid-cell').first().click({ button: 'right' })
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
    const copy = page.getByRole('menuitem', { name: 'Copy', exact: true })
    expect(await copy.getAttribute('aria-keyshortcuts')).toBe(`${mod}+C`)
    const shown = await copy.locator('.context-menu-shortcut').evaluate((element) => getComputedStyle(element, '::after').content)
    expect(shown).toBe(process.platform === 'darwin' ? '"⌘C"' : '"Ctrl+C"')
    expect(await page.getByRole('menuitem', { name: 'Select All', exact: true }).getAttribute('aria-keyshortcuts')).toBe(`${mod}+A`)
    await page.keyboard.press('Escape')
  })
})

describe('the colours of a script', () => {
  const colourOf = (text: string): Promise<string> =>
    page.evaluate((wanted) => {
      const spans = [...document.querySelectorAll('.monaco-editor .view-line span span')]
      return getComputedStyle(spans.find((span) => span.textContent!.replaceAll('\u00a0', ' ').trim() === wanted)!).color
    }, text)
  // Another colour for each kind, in either theme.
  const script = "select day from t\nqualify a ilike 'red' -- said"

  it('are those of the theme, for the words of DuckDB', async () => {
    await put(script)
    await expect.poll(() => colourOf('qualify')).toBe('rgb(0, 0, 255)')
    expect(await colourOf('ilike')).toBe('rgb(79, 91, 103)')
    expect(await colourOf("'red'")).toBe('rgb(184, 0, 0)')
    expect(await colourOf('-- said')).toBe('rgb(0, 100, 0)')
    expect(await colourOf('day')).toBe('rgb(0, 0, 0)')
    const toggle = page.getByRole('button', { name: 'Dark Mode' })
    await toggle.click()
    await expect.poll(() => colourOf('qualify')).toBe('rgb(101, 172, 228)')
    expect(await colourOf("'red'")).toBe('rgb(214, 157, 133)')
    // Until the button is drawn as on, a click on it asks for dark again.
    await expect.poll(() => toggle.getAttribute('aria-pressed')).toBe('true')
    await toggle.click()
    await expect.poll(() => colourOf('qualify')).toBe('rgb(0, 0, 255)')
  })
})

describe('a newer text of a file', () => {
  const lines = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, k) => `select ${from + k};`)

  let files = 0
  /** Opens a new file with a text in a query window of its own, and gives the window's id. */
  async function opened(text: string): Promise<string> {
    const name = `script${++files}.sql`
    writeFileSync(join(dir, name), text)
    const data = { items: [], files: [join(dir, name)], dragOperationsMask: 1 }
    for (const step of ['dragEnter', 'dragOver', 'drop'] as const) {
      await cdp.send('Input.dispatchDragEvent', { type: step, x: 600, y: 200, data })
    }
    await expect.poll(activeTitle).toBe(name)
    await expect.poll(written).toBe(text)
    await expect.poll(inEditor).toBe(text)
    return activeId()
  }

  it('is put in with the cursor and the view where they were, and Undo takes it back', async () => {
    const id = await opened(lines(1, 90).join('\n'))
    await editor('goTo', { line: 60, column: 4 }, undefined)
    const y = (await pointAt('select 60;')).y
    const newer = ['-- new', '-- and more', ...lines(1, 90)].join('\n')
    expect(await editor('replaceText', id, newer)).toBe('replaced')
    expect(await script()).toBe(newer)
    // The editor draws it in the next frame, and until then has the lines where they were.
    await page.evaluate(() => new Promise((drawn) => requestAnimationFrame(drawn)))
    expect(await activeTitle()).not.toContain('*')
    await expect.poll(async () => (await pointAt('select 60;')).y).toBeCloseTo(y, 0)
    // The cursor is in the line it was in.
    await page.keyboard.type('X')
    await expect.poll(script).toContain('selXect 60;')
    await expect.poll(activeTitle).toContain('*')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(activeTitle).not.toContain('*')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(script).toBe(lines(1, 90).join('\n'))
    // The file holds the newer text: the tab has something to save again.
    await expect.poll(activeTitle).toContain('*')
  })

  it('leaves unsaved changes alone, unless it is to go over them', async () => {
    const id = await opened('select 1')
    await page.keyboard.press(END_OF_SCRIPT)
    await page.keyboard.type('2')
    await expect.poll(activeTitle).toContain('*')
    expect(await editor('replaceText', id, 'select 3')).toBe('changed')
    expect(await script()).toBe('select 12')
    expect(await editor('replaceText', id, 'select 3', true)).toBe('replaced')
    expect(await script()).toBe('select 3')
    await expect.poll(activeTitle).not.toContain('*')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(script).toBe('select 12')
    await expect.poll(activeTitle).toContain('*')
  })

  it('is not put in where it would change the text selected, which F5 runs, and keeps a selection it leaves as it was', async () => {
    const id = await opened('select 1;\nselect 2;\nselect 3;')
    await editor('goTo', { line: 2, column: 1 }, undefined)
    await page.keyboard.press('Shift+End')
    expect((await editor('getRunText')).sql).toBe('select 2;')
    expect(await editor('replaceText', id, 'select 1;\ndelete from t;\nselect 3;')).toBe('selected')
    expect(await script()).toBe('select 1;\nselect 2;\nselect 3;')
    expect(await editor('replaceText', id, 'select 1;\nselect 2;\nselect 33;')).toBe('replaced')
    expect((await editor('getRunText')).sql).toBe('select 2;')
    expect(await editor('replaceText', id, '-- new\nselect 1;\nselect 2;\nselect 33;')).toBe('replaced')
    expect((await editor('getRunText')).sql).toBe('select 2;')
    // Chosen over the selection, the newer text lets it go, also where the change is all inside it: F5 then runs
    // nothing once, as the user may not have seen that, and the whole script after that.
    expect(await editor('replaceText', id, '-- new\nselect 1;\nselect 22;\nselect 33;', true)).toBe('unselected')
    expect(await editor('getRunText')).toEqual({ sql: '', unselected: true })
    expect((await editor('getRunText')).sql).toBe('-- new\nselect 1;\nselect 22;\nselect 33;')
    await editor('goTo', { line: 3, column: 1 }, undefined)
    await page.keyboard.press('Shift+End')
    expect(await editor('replaceText', id, 'select 1;\ndelete from t;', true)).toBe('unselected')
    // Once the cursor has been moved, the user has seen where it is.
    await page.keyboard.press('ArrowLeft')
    expect((await editor('getRunText')).sql).toBe('select 1;\ndelete from t;')
  })

  it('brings its own line ends', async () => {
    const id = await opened('select 1;\nselect 2;\nselect 3;')
    expect(await editor('replaceText', id, 'select 1;\r\nselect 22;\r\nselect 3;')).toBe('replaced')
    expect(await written()).toBe('select 1;\r\nselect 22;\r\nselect 3;')
    expect(await editor('replaceText', id, 'select 0;\nselect 1;\nselect 22;\nselect 3;')).toBe('replaced')
    expect(await written()).toBe('select 0;\nselect 1;\nselect 22;\nselect 3;')
    // Each newer text is one step of Undo, its line ends with it, so that no step has a mix of the two.
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(written).toBe('select 1;\r\nselect 22;\r\nselect 3;')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(written).toBe('select 1;\nselect 2;\nselect 3;')
    await page.keyboard.press('ControlOrMeta+Shift+Z')
    await expect.poll(written).toBe('select 1;\r\nselect 22;\r\nselect 3;')
    await page.keyboard.press('ControlOrMeta+Shift+Z')
    await expect.poll(written).toBe('select 0;\nselect 1;\nselect 22;\nselect 3;')
  })

  it('goes in a query window that is not the one in front, or has not been shown yet', async () => {
    const id = await opened(lines(1, 90).join('\n'))
    await editor('goTo', { line: 70, column: 4 }, undefined)
    const name = await activeTitle()
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(activeId).not.toBe(id)
    await expect.poll(inEditor).toBe('')
    const behind = ['-- new', ...lines(1, 90)].join('\n')
    expect(await editor('replaceText', id, behind)).toBe('replaced')
    const show = (): Promise<void> => page.locator('.doc-tabs [role="tab"]', { hasText: name }).click()
    await show()
    await expect.poll(script).toBe(behind)
    await expect.poll(inEditor).toBe(behind)
    await page.keyboard.type('X')
    await expect.poll(script).toContain('selXect 70;')
    await page.keyboard.press('ControlOrMeta+Z')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(script).toBe(lines(1, 90).join('\n'))
    await editor('markSaved', id, null)
    await expect.poll(activeTitle).not.toContain('*')

    // After a reload only the window in front has its text in the editor.
    await page.locator('.doc-tabs [role="tab"]').first().click()
    await expect.poll(activeId).not.toBe(id)
    // The page notes which window is in front as the editor shows it.
    await expect.poll(inEditor).not.toBe(lines(1, 90).join('\n'))
    await editor('flushSaves')
    await page.reload()
    await page.locator('.monaco-editor').first().waitFor()
    await status('DuckDB v')
    expect(await editor('replaceText', id, behind)).toBe('replaced')
    await show()
    await expect.poll(script).toBe(behind)
    await expect.poll(inEditor).toBe(behind)
    await expect.poll(activeTitle).not.toContain('*')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(script).toBe(lines(1, 90).join('\n'))
    await expect.poll(activeTitle).toContain('*')
  })
})

it('has nothing to complain about', () => {
  expect(problems).toEqual([])
})
