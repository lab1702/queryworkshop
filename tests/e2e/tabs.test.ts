/**
 * The query tabs of the real app: their right-click menu, dragging, renaming, the marks of runs that ended unseen, the
 * names of previews, and how an empty window says to begin.
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, closeForRelaunch, launchApp, succeeded } from './app'

const root = resolve(__dirname, '../..')
const isMac = process.platform === 'darwin'

let app: ElectronApplication
let page: Page
let userData: string
let dir: string

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const names = (): Promise<string[]> => page.locator('.doc-tabs .doc-tab-name').allInnerTexts()
const activeName = (): Promise<string> => page.locator('.doc-tab.is-active .doc-tab-name').innerText()
const tab = (name: string) => page.locator('.doc-tabs [role="tab"]', { hasText: name })
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ')
const keyboardIn = (selector: string): Promise<boolean> =>
  page.evaluate((within) => document.activeElement?.closest(within) != null, selector)

/** Has the Open dialog give these files, and opens them. */
async function open(...paths: string[]): Promise<void> {
  await app.evaluate(({ dialog }, filePaths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
  }, paths)
  await page.keyboard.press('ControlOrMeta+O')
}

async function newQuery(sql: string): Promise<string> {
  const before = await page.locator('.doc-tab').count()
  await page.keyboard.press('ControlOrMeta+N')
  await expect.poll(() => page.locator('.doc-tab').count()).toBe(before + 1)
  // The tab is drawn before the editor shows the empty text of its query.
  await expect.poll(editorText).toBe('')
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.insertText(sql)
  await expect.poll(editorText).toBe(sql)
  return activeName()
}

async function choose(name: string, item: string): Promise<void> {
  await tab(name).click({ button: 'right' })
  await page.getByRole('menuitem', { name: item, exact: true }).click()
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
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-tabs-')))
  for (const folder of ['x', 'y']) {
    mkdirSync(join(dir, folder))
    writeFileSync(join(dir, folder, 'report.sql'), `select '${folder}'`)
  }
  writeFileSync(join(dir, 'orders.txt'), `id|name\n${Array.from({ length: 1200 }, (_each, at) => `${at}|n${at}`).join('\n')}\n`)
  await launch()
})

afterAll(() => closeAndRemove(app, userData, dir))

describe('an empty query window', () => {
  it('says how to begin, and opens a delimited text file from there as a preview named after it', async () => {
    const empty = page.locator('.results-empty')
    await expect.poll(() => empty.innerText()).toContain(isMac ? '(⌘O)' : '(Ctrl+O)')
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, join(dir, 'orders.txt'))
    await empty.getByRole('button', { name: 'Open…' }).click()
    await expect.poll(names).toEqual(['SQLQuery1.sql', 'orders.txt'])
    // The rows end at the limit, which the first line says.
    await page.locator('.status-bar .status-item', { hasText: /^1,000 rows$/ }).waitFor()
    await succeeded(page)
    await expect.poll(editorText).toContain('-- orders.txt: its first 1,000 rows at most.')
    // Quoted where the engine has not said yet which words SQL keeps for itself, as just after the launch.
    expect(await editorText()).toMatch(/^-- CREATE TABLE "?orders"? AS SELECT \* FROM system\.main\.read_csv\(/m)
  })

  it('goes back to the first window, which has not run, and there says only how to execute what is typed', async () => {
    await tab('SQLQuery1.sql').click()
    await expect.poll(() => page.locator('.results-open').count()).toBe(1)
    await expect.poll(editorText).toBe('')
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.insertText('select 1')
    await expect.poll(() => page.locator('.results-empty').innerText()).toBe('Press F5 to execute the query.')
  })
})

describe('names of query windows', () => {
  it('have the folder of the file where two are the same, in the strip and in the list', async () => {
    await open(join(dir, 'x', 'report.sql'), join(dir, 'y', 'report.sql'))
    await expect.poll(names).toEqual(['SQLQuery1.sql', 'orders.txt', 'report.sql (x)', 'report.sql (y)'])
    await page.getByRole('button', { name: 'Open queries' }).click()
    const item = page.getByRole('menuitem', { name: 'report.sql (x)' })
    expect(await item.getAttribute('aria-description')).toBe("select 'x', memory")
    // Said beside the name too, with room for it.
    const seen = await item.locator('.context-menu-detail').evaluateAll((all) => all.map((each) => each.getBoundingClientRect().width))
    expect(Math.min(...seen)).toBeGreaterThan(30)
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByRole('menu').count()).toBe(0)
  })

  it('are changed in place, by a double-click and from the menu', async () => {
    await tab('SQLQuery1.sql').dblclick()
    await page.locator('.doc-tab-rename').waitFor()
    await page.keyboard.insertText('load')
    await page.keyboard.press('Enter')
    // Typed over all but the extension.
    await expect.poll(activeName).toBe('load.sql')
    await expect.poll(() => keyboardIn('.monaco-editor')).toBe(true)

    await choose('orders.txt', 'Rename')
    await page.locator('.doc-tab-rename').waitFor()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText('big orders')
    await page.keyboard.press('Enter')
    await expect.poll(names).toEqual(['load.sql', 'big orders', 'report.sql (x)', 'report.sql (y)'])
  })

  it('are changed one after the other by double-clicks, though the end of the first renaming moves the tabs', async () => {
    const long = 'monthly report of the sales by region.sql'
    const under = (x: number, y: number, selector: string): Promise<string | undefined> =>
      page.evaluate(([left, top, within]) => document.elementFromPoint(left, top)?.closest(within)?.textContent, [x, y, selector] as const)
    await tab('load.sql').dblclick()
    await page.locator('.doc-tab-rename').waitFor()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText(long)
    await page.keyboard.press('Enter')
    await expect.poll(activeName).toBe(long)
    // With the box in it the tab is not as wide, and where its close button was there is the name of the next.
    const close = (await page.locator('.doc-tab', { hasText: long }).locator('.doc-tab-close').boundingBox())!
    const [x, y] = [close.x + close.width / 2, close.y + close.height / 2]
    await tab(long).dblclick()
    await page.locator('.doc-tab-rename').waitFor()
    await expect.poll(() => under(x, y, '[role="tab"]')).toBe('big orders')
    await page.mouse.move(x, y)
    await page.mouse.down()
    // The box is gone, and the close button is there again.
    await expect.poll(() => under(x, y, '.doc-tab-close')).toBe('×')
    await page.mouse.up()
    await expect.poll(activeName).toBe('big orders')
    await page.mouse.down({ clickCount: 2 })
    await page.mouse.up({ clickCount: 2 })
    await page.locator('.doc-tab-rename').waitFor()
    expect(await page.locator('.doc-tab-rename').inputValue()).toBe('big orders')
    await page.keyboard.press('Escape')
    await expect.poll(names).toEqual([long, 'big orders', 'report.sql (x)', 'report.sql (y)'])

    // As the tests after this one know it.
    await tab(long).dblclick()
    await page.locator('.doc-tab-rename').waitFor()
    await page.keyboard.insertText('load')
    await page.keyboard.press('Enter')
    await expect.poll(activeName).toBe('load.sql')
  })
})

describe('moving a tab', () => {
  /** Presses the mouse on one tab and takes it to the right or left end of another. */
  async function drag(from: string, to: string, end: 'left' | 'right'): Promise<void> {
    const [a, b] = [(await tab(from).boundingBox())!, (await page.locator('.doc-tab', { hasText: to }).boundingBox())!]
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
    await page.mouse.down()
    await page.mouse.move(end === 'left' ? b.x + 3 : b.x + b.width - 3, b.y + b.height / 2, { steps: 8 })
  }

  it('is done by dragging it, with a mark where it would go, and does not go to it', async () => {
    await drag('big orders', 'report.sql (y)', 'right')
    await page.locator('.doc-tab.is-drop-after').waitFor()
    // It is no drag of files.
    expect(await page.locator('.drop-overlay').count()).toBe(0)
    await page.mouse.up()
    await expect.poll(names).toEqual(['load.sql', 'report.sql (x)', 'report.sql (y)', 'big orders'])
    expect(await page.locator('.is-drop-after, .is-drop-before').count()).toBe(0)
    expect(await activeName()).toBe('load.sql')
    await expect.poll(() => keyboardIn('.monaco-editor')).toBe(true)
  })

  it('is called off with Escape', async () => {
    await drag('big orders', 'load.sql', 'left')
    await page.locator('.doc-tab.is-drop-before').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.doc-tab.is-drop-before').waitFor({ state: 'detached' })
    // The button is held until all that the page had put off is done.
    await page.evaluate(() => new Promise((done) => setTimeout(done)))
    await page.mouse.up()
    expect(await names()).toEqual(['load.sql', 'report.sql (x)', 'report.sql (y)', 'big orders'])
    // Letting go does not go to it either, and the next click on it does.
    expect(await activeName()).toBe('load.sql')
    await tab('big orders').click()
    await expect.poll(activeName).toBe('big orders')
    await tab('load.sql').click()
    await expect.poll(activeName).toBe('load.sql')
  })

  it('does not rename it when the drag comes right after a click on it, which makes a double-click of the two', async () => {
    const [from, to] = [(await tab('big orders').boundingBox())!, (await tab('report.sql (y)').boundingBox())!]
    const y = from.y + from.height / 2
    await page.mouse.click(from.x + from.width / 2, y)
    await expect.poll(activeName).toBe('big orders')
    await page.mouse.down({ clickCount: 2 })
    await page.mouse.move(to.x + 3, y, { steps: 8 })
    await page.locator('.doc-tab.is-drop-before').waitFor()
    await page.mouse.up({ clickCount: 2 })
    await expect.poll(names).toEqual(['load.sql', 'report.sql (x)', 'big orders', 'report.sql (y)'])
    expect(await page.locator('.doc-tab-rename').count()).toBe(0)
    // As the tests after this one know it.
    await drag('big orders', 'report.sql (y)', 'right')
    await page.locator('.doc-tab.is-drop-after').waitFor()
    await page.mouse.up()
    await expect.poll(names).toEqual(['load.sql', 'report.sql (x)', 'report.sql (y)', 'big orders'])
  })

  it('is done with the keys, and is there at the next launch as the new names are', async () => {
    await tab('load.sql').focus()
    await page.keyboard.press('Alt+ArrowRight')
    const moved = ['report.sql (x)', 'load.sql', 'report.sql (y)', 'big orders']
    await expect.poll(names).toEqual(moved)
    await expect.poll(() => tab('load.sql').evaluate((element) => element === document.activeElement)).toBe(true)
    // The list of windows is kept as the page is drawn, just after the tabs are.
    await expect
      .poll(() => page.evaluate(() => (JSON.parse(localStorage.getItem('queryworkshop.tabs')!) as { tabs: { title: string }[] }).tabs[1].title))
      .toBe('load.sql')
    await closeForRelaunch(app)
    await launch()
    await expect.poll(names).toEqual(moved)
  })
})

describe('a run that ends while another query is in front', () => {
  it('leaves a mark on its tab, another for a failure than for a success, until that is gone to', async () => {
    const other = 'report.sql (x)'
    // Long enough for the key pressed right after F5 to be there first, also on a slow machine.
    const slow = 'select sum(hash(range)) from range(400000000)'
    for (const [sql, said] of [[slow, 'Finished'], [`${slow}; select * from nowhere`, 'Finished with errors']]) {
      const name = await newQuery(sql)
      await page.keyboard.press('F5')
      // From the last tab round to the first.
      await page.keyboard.press('Control+Tab')
      await expect.poll(activeName).toBe(other)
      await tab(name).getByRole('img', { name: said, exact: true }).waitFor({ timeout: 60_000 })
      expect(await tab(name).getAttribute('title')).toBe(`${name}\n${said}`)
      await tab(name).click()
      await expect.poll(() => tab(name).getByRole('img').count()).toBe(0)
    }
  })
})

describe('a double-click whose first click moves the tab', () => {
  /** Clicks where the name of a tab ends, and once the tab is in front, a second time there, as a double-click does. */
  async function doubleClickAt(x: number, y: number, name: string): Promise<void> {
    await page.mouse.click(x, y)
    await expect.poll(activeName).toBe(name)
    // The tab has moved: its close button is under the pointer now.
    await expect.poll(() => page.evaluate(([left, top]) => document.elementFromPoint(left, top)?.className, [x, y])).toBe('doc-tab-close')
    await page.mouse.down({ clickCount: 2 })
    await page.mouse.up({ clickCount: 2 })
  }

  it('renames it, and does not close it, where that brings the rest of it into view', async () => {
    const before = await names()
    const strip = page.locator('.doc-tabs')
    while (await strip.evaluate((element) => element.scrollWidth < element.clientWidth + 200)) {
      const count = await page.locator('.doc-tab').count()
      await page.keyboard.press('ControlOrMeta+N')
      await expect.poll(() => page.locator('.doc-tab').count()).toBe(count + 1)
    }
    const all = await names()
    await page.keyboard.press('Control+Tab')
    await expect.poll(activeName).toBe(all[0])
    // Half of the last tab shows.
    const at = await strip.evaluate((element) => {
      const last = element.lastElementChild!
      element.scrollLeft += last.getBoundingClientRect().left + last.getBoundingClientRect().width / 2 - element.getBoundingClientRect().right
      const { right, top, height } = element.getBoundingClientRect()
      return { x: right - 12, y: top + height / 2 }
    })
    await doubleClickAt(at.x, at.y, all.at(-1)!)
    await page.locator('.doc-tab-rename').waitFor()
    expect(await page.locator('.doc-tab').count()).toBe(all.length)
    await page.keyboard.press('Escape')
    await expect.poll(names).toEqual(all)
    // Not wanted for the tests after this one. An empty query leaves nothing behind.
    for (let count = all.length - 1; count >= before.length; count--) {
      await page.locator('.doc-tab.is-active .doc-tab-close').click()
      await expect.poll(() => page.locator('.doc-tab').count()).toBe(count)
    }
    expect(await names()).toEqual(before)
  })

  it('renames it, and does not close it, where that takes the mark of a run that ended away', async () => {
    const name = await newQuery('select sum(hash(range)) from range(400000000)')
    // To the front, where it is in view and stays where it begins, also in a window too narrow for all the tabs.
    await tab(name).focus()
    for (let at = (await names()).length - 2; at >= 0; at--) {
      await page.keyboard.press('Alt+ArrowLeft')
      await expect.poll(async () => (await names())[at]).toBe(name)
    }
    const all = await names()
    await page.keyboard.press('F5')
    await page.keyboard.press('Control+Tab')
    await expect.poll(activeName).toBe(all[1])
    await tab(name).getByRole('img', { name: 'Finished', exact: true }).waitFor({ timeout: 60_000 })
    // Going to the one beside it may have moved the strip.
    await page.locator('.doc-tabs').evaluate((element) => void (element.scrollLeft = 0))
    const box = (await tab(name).boundingBox())!
    await doubleClickAt(box.x + box.width - 6, box.y + box.height / 2, name)
    await page.locator('.doc-tab-rename').waitFor()
    await page.keyboard.press('Escape')
    await expect.poll(names).toEqual(all)
  })
})

describe('a strip too narrow for all the tabs', () => {
  const strip = () => page.locator('.doc-tabs')
  /** Whether all of the tab in front is in view. */
  const inView = (): Promise<boolean> =>
    strip().evaluate((element) => {
      const [box, front] = [element, element.querySelector('.doc-tab.is-active')!].map((each) => each.getBoundingClientRect())
      return front.left >= box.left - 1 && front.right <= box.right + 1
    })
  const resize = (change: number): Promise<void> =>
    app.evaluate(({ BrowserWindow }, by) => {
      const window = BrowserWindow.getAllWindows()[0]
      const { width, height } = window.getBounds()
      window.setSize(width + by, height)
    }, change)

  it('keeps the tab in front in view as the window becomes narrower, and closes one with the wheel’s button', async () => {
    const before = await names()
    while (await strip().evaluate((element) => element.scrollWidth < element.clientWidth + 200)) {
      const count = await page.locator('.doc-tab').count()
      await page.keyboard.press('ControlOrMeta+N')
      await expect.poll(() => page.locator('.doc-tab').count()).toBe(count + 1)
    }
    await expect.poll(inView).toBe(true)
    const was = await strip().evaluate((element) => element.clientWidth)
    await resize(-250)
    await expect.poll(() => strip().evaluate((element) => element.clientWidth)).toBeLessThan(was - 100)
    await expect.poll(inView).toBe(true)
    await resize(250)
    await expect.poll(() => strip().evaluate((element) => element.clientWidth)).toBe(was)
    // An empty query leaves nothing behind.
    for (let count = (await names()).length - 1; count >= before.length; count--) {
      await page.locator('.doc-tab.is-active').click({ button: 'middle' })
      await expect.poll(() => page.locator('.doc-tab').count()).toBe(count)
    }
    expect(await names()).toEqual(before)
  })
})

describe('the right-click menu of a tab', () => {
  it('copies the path of a file and opens its folder', async () => {
    await app.evaluate(({ clipboard, shell }) => {
      const noted = globalThis as { copied?: string; shown?: string }
      clipboard.writeText = ((text: string) => void (noted.copied = text)) as never
      // Read back by the app on Windows, to see that it got there.
      clipboard.readText = async () => noted.copied ?? ''
      shell.showItemInFolder = (path) => void (noted.shown = path)
    })
    const noted = (key: 'copied' | 'shown'): Promise<string | undefined> =>
      app.evaluate((_electron, name) => (globalThis as { copied?: string; shown?: string })[name], key)
    const path = join(dir, 'y', 'report.sql')
    await choose('report.sql (y)', 'Copy Full Path')
    await expect.poll(() => noted('copied')).toBe(path)
    await choose('report.sql (y)', 'Open Containing Folder')
    await expect.poll(() => noted('shown')).toBe(path)
  })

  it('closes the other queries, all of which can be brought back', async () => {
    const before = await names()
    // With the keys: from the tab that has the keyboard, which is another than the one in front.
    await tab('report.sql (x)').focus()
    await page.keyboard.press('Shift+F10')
    await page.getByRole('menuitem', { name: 'Close Others' }).click()
    // The name alone now, as no other is called the same.
    await expect.poll(names).toEqual(['report.sql'])
    await status(`Closed ${before.length - 1} queries.`)
    for (let count = 2; count <= before.length; count++) {
      await page.keyboard.press('ControlOrMeta+Shift+T')
      await expect.poll(() => page.locator('.doc-tab').count()).toBe(count)
    }
    expect((await names()).sort()).toEqual(before.sort())
  })
})
