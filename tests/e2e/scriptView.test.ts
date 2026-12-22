/** What the editor shows of a script in the real app beside its text: where an error is, long lines wrapped, and the text larger. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, closeApp, launchApp, runToEnd, START_OF_SCRIPT } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string

async function launch(): Promise<void> {
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await page.locator('.status-bar', { hasText: 'DuckDB v' }).waitFor()
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  await launch()
})
afterAll(() => closeAndRemove(app, userData))

const marks = () => page.locator('.monaco-editor .squiggly-error')
const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()

async function put(sql: string): Promise<void> {
  await page.keyboard.press('Escape')
  await page.locator('.monaco-editor .view-lines').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(sql)
}

/** The text the first mark is under, by where both are on the screen. */
const underlined = (): Promise<string> =>
  marks()
    .first()
    .evaluate((mark) => {
      const { left, right, top, bottom } = mark.getBoundingClientRect()
      const walk = document.createTreeWalker(document.querySelector('.monaco-editor .view-lines')!, NodeFilter.SHOW_TEXT)
      let text = ''
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        for (let at = 0; at < node.nodeValue!.length; at++) {
          const range = document.createRange()
          range.setStart(node, at)
          range.setEnd(node, at + 1)
          const box = range.getBoundingClientRect()
          const x = (box.left + box.right) / 2
          const y = (box.top + box.bottom) / 2
          if (x > left && x < right && y > top && y < bottom) text += node.nodeValue![at]
        }
      }
      return text
    })

/** Clicks an item of the View menu, by its labels. */
const view = (...labels: string[]): Promise<void> =>
  app.evaluate(({ Menu, BrowserWindow }, names) => {
    let items = Menu.getApplicationMenu()!.items
    for (const [index, name] of ['View', ...names].entries()) {
      const item = items.find(({ label }) => label.replace('&', '') === name)!
      if (index === names.length) item.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
      else items = item.submenu!.items
    }
  }, labels)
const wrapTicked = (): Promise<boolean> =>
  app.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu()!.items.find(({ label }) => label.replace('&', '') === 'View')!
    return menu.submenu!.items.find(({ label }) => label.replace('&', '') === 'Word Wrap')!.checked
  })
const linesDrawn = (): Promise<number> => page.locator('.monaco-editor .view-lines .view-line').count()
const textSize = (): Promise<number> =>
  page.locator('.monaco-editor .view-lines').first().evaluate((lines) => parseFloat(getComputedStyle(lines).fontSize))

const LONG = `select '${'wide '.repeat(70)}' as a, citi from (select 1 as city)`

describe('an error of a run', () => {
  it('is underlined, says what is wrong, and is there again after another query window', async () => {
    await put('select 1 as one;\nselect city, citi\nfrom (select 1 as city)')
    await runToEnd(page)
    await marks().first().waitFor()
    expect(await underlined()).toBe('citi')
    // By force: the text itself, which is what the mouse meets, is drawn over the mark.
    await marks().first().hover({ force: true })
    await page.locator('.monaco-hover', { hasText: 'Referenced column "citi" not found' }).first().waitFor()

    await page.getByRole('button', { name: 'New Query' }).click()
    await marks().first().waitFor({ state: 'detached' })
    await page.locator('.doc-tabs [role="tab"]').first().click()
    await marks().first().waitFor()
    expect(await underlined()).toBe('citi')
  })

  it('is underlined until its text is edited, and no longer once the next run starts', async () => {
    await page.locator('.monaco-editor .view-lines').first().click()
    await page.keyboard.press(START_OF_SCRIPT)
    await page.keyboard.insertText('-- why\n')
    await page.locator('.monaco-editor .view-line', { hasText: 'why' }).waitFor()
    await expect.poll(underlined).toBe('citi')
    await page.locator('.message-place').click()
    await page.keyboard.insertText('x')
    await marks().first().waitFor({ state: 'detached' })

    await put('select citi from (select 1 as city)')
    await runToEnd(page)
    await marks().first().waitFor()
    await page.keyboard.press(START_OF_SCRIPT)
    // Only the statement above it is run, and the mark is below that.
    await page.keyboard.insertText('select 2 as two;\n')
    await expect.poll(underlined).toBe('citi')
    await page.keyboard.press(START_OF_SCRIPT)
    await runToEnd(page, () => page.keyboard.press('ControlOrMeta+Enter'))
    await marks().first().waitFor({ state: 'detached' })
  })
})

describe('a script that cannot be formatted', () => {
  it('has its line named in the status bar, and the whole message goes there', async () => {
    await put('select 1;\nselect city,, email')
    await page.getByRole('button', { name: 'Format' }).click()
    await status('Not formatted: line 2: syntax error at or near ","')
    await page.locator('.status-text button').click()
    const detail = page.locator('.notice-detail-text')
    expect((await detail.innerText()).match(/syntax error/g)).toHaveLength(1)
    await detail.getByRole('link', { name: 'LINE 2' }).click()
    await detail.waitFor({ state: 'detached' })
    await page.keyboard.insertText('HERE')
    await page.locator('.monaco-editor .view-line', { hasText: 'HERE' }).waitFor()
    expect((await page.locator('.monaco-editor .view-line', { hasText: 'HERE' }).innerText()).replaceAll('\u00a0', ' ')).toBe('select city,HERE, email')
  })
})

describe('Word Wrap and the size of the query text', () => {
  it('wraps with Alt+Z or from the menu, where errors keep their places', async () => {
    await put(LONG)
    await expect.poll(linesDrawn).toBe(1)
    // On macOS it has no key.
    if (process.platform === 'darwin') await view('Word Wrap')
    else await page.keyboard.press('Alt+Z')
    await expect.poll(linesDrawn).toBeGreaterThan(1)
    await expect.poll(wrapTicked).toBe(true)
    await runToEnd(page)
    await marks().first().waitFor()
    expect(await underlined()).toBe('citi')
    await page.locator('.message-place').click()
    await page.keyboard.insertText('HERE')
    await page.locator('.monaco-editor .view-line', { hasText: 'HEREciti' }).waitFor()
  })

  it('makes the text larger with Ctrl and the wheel and from the menu, and has both at the next launch', async () => {
    const usual = await textSize()
    await page.locator('.monaco-editor .view-lines').first().hover()
    await page.keyboard.down('Control')
    await page.mouse.wheel(0, -120)
    await page.keyboard.up('Control')
    await expect.poll(textSize).toBeGreaterThan(usual)
    await view('Query Text Size', 'Normal')
    await expect.poll(textSize).toBe(usual)
    await view('Query Text Size', 'Larger')
    await expect.poll(textSize).toBeGreaterThan(usual)
    const larger = await textSize()

    await closeApp(app)
    await launch()
    await expect.poll(textSize).toBe(larger)
    await expect.poll(wrapTicked).toBe(true)
    await put(LONG)
    await expect.poll(linesDrawn).toBeGreaterThan(1)
    await view('Word Wrap')
    await expect.poll(linesDrawn).toBe(1)
    await expect.poll(wrapTicked).toBe(false)
  })
})
