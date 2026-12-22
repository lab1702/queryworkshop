/** The toolbar in a window with little room, and what the mouse takes hold of at and beside the smallest things in the window. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Locator, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { closeAndRemove, launchApp } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-small-'))
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await page.locator('.status-bar', { hasText: 'DuckDB v' }).waitFor()
})

afterAll(() => closeAndRemove(app, userData))

/** Has the page this many pixels across, by its zoom: however wide the window is, or the screen lets it be. */
async function across(width: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, wanted) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.webContents.setZoomFactor(window.getContentSize()[0] / wanted)
  }, width)
  await expect.poll(async () => Math.abs((await page.evaluate(() => window.innerWidth)) - width)).toBeLessThanOrEqual(1)
}

/** What edges that touch can be apart by, in pixels, as a zoomed page has them at parts of a pixel. */
const ROUNDING = 0.5

const NAMES = ['New Query', 'Execute', 'Cancel Executing Query', 'Estimated Plan', 'Actual Plan', 'Format', 'Dark Mode']
const button = (name: string): Locator => page.getByRole('toolbar').getByRole('button', { name, exact: true })

/** Which of the buttons show their label. */
const labelled = (): Promise<string[]> =>
  page.locator('.toolbar .tool-label').evaluateAll((labels) =>
    labels.filter((label) => label.getBoundingClientRect().width > 1).map((label) => label.textContent)
  )

describe('the toolbar', () => {
  it('has its labels where there is room for them', async () => {
    await across(1280)
    await expect.poll(labelled).toEqual(['New Query', 'Execute', 'Estimated Plan', 'Actual Plan', 'Format'])
  })

  // As wide as a window of 1280 pixels at 200%, and one of 800 at 150% and at 200%.
  it.each([640, 533, 400])('has every button in a window %i pixels wide, with its name', async (width) => {
    await across(width)
    // The last of them is the one the others would push out.
    await expect.poll(() => button('Dark Mode').evaluate((element) => element.getBoundingClientRect().right <= innerWidth + 0.5)).toBe(true)
    let end = 0
    for (const name of NAMES) {
      const at = await button(name).evaluate((element) => {
        const { left, right, width: wide, top, height } = element.getBoundingClientRect()
        const inside = element.contains(document.elementFromPoint(left + wide / 2, top + height / 2))
        return { left, right, wide, high: height, inside, tip: (element as HTMLElement).title, all: innerWidth }
      })
      expect(at.left, name).toBeGreaterThanOrEqual(end - ROUNDING)
      expect(at.right, name).toBeLessThanOrEqual(at.all + ROUNDING)
      expect(at.wide, name).toBeGreaterThanOrEqual(20 - ROUNDING)
      expect(at.inside, name).toBe(true)
      expect(at.tip, name).not.toBe('')
      end = at.right
    }
    expect((await labelled()).length).toBeLessThan(5)
    if (width === 400) expect(await labelled()).toEqual([])
  })

  it('has the title of Object Explorer above it on one line, cut short, at the narrowest', async () => {
    await across(400)
    const title = await page.locator('.explorer-title').evaluate((element) => {
      const [text, buttons] = [...element.children].map((child) => child.getBoundingClientRect())
      const box = element.getBoundingClientRect()
      return { text: text.height, high: box.height, room: buttons.left - text.right, out: buttons.right - box.right }
    })
    expect(title.text).toBeLessThanOrEqual(title.high + ROUNDING)
    expect(title.room).toBeGreaterThanOrEqual(-ROUNDING)
    expect(title.out).toBeLessThanOrEqual(ROUNDING)
  })
})

describe('the mouse', () => {
  const box = async (what: Locator) => (await what.boundingBox())!

  // As the tests above do not leave it: with its own pixels, which is when the lines are the thinnest.
  beforeAll(async () => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1))
    // Not expect.poll, which cannot be used where a test file prepares its tests.
    await vi.waitFor(async () => {
      const inside = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize()[0])
      const wide = await page.evaluate(() => window.innerWidth)
      if (Math.abs(wide - inside) > 1) throw new Error(`The page is ${wide} pixels wide, and the window ${inside}.`)
      // The panes take their sizes after the page has: until then Object Explorer is still as wide as it could be at the narrowest.
      const [now, most] = await page
        .getByRole('separator', { name: 'Object Explorer width' })
        .evaluate((splitter) => [splitter.ariaValueNow, splitter.ariaValueMax].map(Number))
      if (now >= most) throw new Error(`Object Explorer is ${now} pixels wide, and can be ${most}.`)
    }, 10_000)
  })

  /**
   * What a click would be on at each of these points: `dx` and `dy` from the top left corner of `what`, or from its right
   * and bottom edge where they are written as `end`. Measured in one go, as the panes may still be taking their sizes.
   */
  const around = (what: Locator, points: [number | { end: number }, number | { end: number }][]): Promise<(string | undefined)[]> =>
    what.evaluate((element, all) => {
      const { left, right, top, bottom } = element.getBoundingClientRect()
      const parts = ['.splitter', '.doc-tab-close', '.doc-tab-title', '.pane-tab', '.editor-wrap', '.explorer']
      return all.map(([dx, dy]) => {
        const x = typeof dx === 'number' ? left + dx : right + dx.end
        const y = typeof dy === 'number' ? top + dy : bottom + dy.end
        return parts.find((part) => document.elementFromPoint(x, y)?.closest(part))
      })
    }, points)

  it('takes hold of a splitter a little beside it, and of what is there a little further', async () => {
    const across = page.getByRole('separator', { name: 'Results height' })
    await expect
      .poll(() => around(across, [[40, -5], [40, -1], [40, 2], [40, { end: 1 }], [40, { end: 5 }]]))
      .toEqual(['.editor-wrap', '.splitter', '.splitter', '.splitter', '.pane-tab'])
    const down = page.getByRole('separator', { name: 'Object Explorer width' })
    await expect
      .poll(() => around(down, [[-5, 60], [-2, 60], [2, 60], [{ end: 1 }, 60], [{ end: 5 }, 60]]))
      .toEqual(['.explorer', '.splitter', '.splitter', '.splitter', '.editor-wrap'])
  })

  it('drags a splitter from beside it', async () => {
    const splitter = page.getByRole('separator', { name: 'Object Explorer width' })
    const said = async (): Promise<number> => Number(await splitter.getAttribute('aria-valuenow'))
    // Again where it was cut short: the computer's own pointer, when it is over the window, can have the browser take
    // the button for let go in the middle of a drag.
    await vi.waitFor(async () => {
      const before = await said()
      const { x, y, height } = await box(splitter)
      await page.mouse.move(x - 2, y + height / 2)
      await page.mouse.down()
      await page.mouse.move(x - 32, y + height / 2, { steps: 3 })
      await page.mouse.up()
      await expect.poll(said, { timeout: 3000 }).toBe(before - 30)
    }, 30_000)
  })

  it('closes a tab right to the edges of its button, and nowhere on the name', async () => {
    const button = page.locator('.doc-tab.is-active .doc-tab-close')
    const close = await box(button)
    expect(close.width).toBeGreaterThanOrEqual(20 - ROUNDING)
    expect(close.height).toBeGreaterThanOrEqual(20 - ROUNDING)
    const tab = await box(page.locator('.doc-tab.is-active'))
    expect(close.y).toBeGreaterThanOrEqual(tab.y - ROUNDING)
    expect(close.y + close.height).toBeLessThanOrEqual(tab.y + tab.height + ROUNDING)
    expect(await around(button, [[1, 10], [{ end: -2 }, 10], [-2, 10]])).toEqual(['.doc-tab-close', '.doc-tab-close', '.doc-tab-title'])
  })

  it('has no gap between the buttons of Object Explorer, and more than what is drawn of them', async () => {
    const reach = await page.evaluate(() =>
      ['Open Database', 'Refresh Object Explorer'].map((name) => {
        const element = document.querySelector(`.explorer-title [aria-label="${name}"]`)!
        const { left, top, width, height } = element.getBoundingClientRect()
        const [x, y] = [left + width / 2, top + height / 2]
        const hit = (dx: number, dy: number): boolean => document.elementFromPoint(x + dx, y + dy) === element
        return [hit(-11, 0), hit(11, 0), hit(0, -11), hit(0, 11)]
      })
    )
    expect(reach).toEqual([
      [true, true, true, true],
      [true, true, true, true]
    ])
  })
})
