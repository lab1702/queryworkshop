/** The sizes of Object Explorer and the results pane: how the real page starts, and what is kept for the next launch. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { closeAndRemove, closeForRelaunch, launchApp } from './app'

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

type Pane = 'Object Explorer width' | 'Results height'
const said = async (pane: Pane): Promise<number> =>
  Number(await page.getByRole('separator', { name: pane }).getAttribute('aria-valuenow'))
/** Presses a key on a splitter, and waits for it to say the size that gives the pane. */
async function size(pane: Pane, key: string, to: number): Promise<void> {
  await page.getByRole('separator', { name: pane }).press(key)
  await expect.poll(() => said(pane)).toBe(to)
}
const heights = (): Promise<{ column: number; results: number }> =>
  page.evaluate(() => ({
    column: document.querySelector('.document')!.clientHeight,
    results: document.querySelector('.results-wrap')!.getBoundingClientRect().height
  }))
/** Makes the window this high, or as high as the screen allows, and waits until the page is as high as the window is then. */
async function windowIs(height: number): Promise<void> {
  const before = (await heights()).column
  await app.evaluate(({ BrowserWindow }, high) => BrowserWindow.getAllWindows()[0].setSize(1000, high), height)
  await expect
    .poll(async () => {
      const inside = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize()[1])
      const { column } = await heights()
      return column !== before && Math.abs((await page.evaluate(() => window.innerHeight)) - inside) <= 1
    })
    .toBe(true)
}
const isShare = async (): Promise<boolean> => {
  const { column, results } = await heights()
  return Math.abs(results - column * 0.45) <= 1
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-panes-'))
  await launch()
})
afterAll(() => closeAndRemove(app, userData))

it('gives the results a share of the height that follows the window, until the user sizes them', async () => {
  await expect.poll(isShare).toBe(true)
  await windowIs(480)
  await expect.poll(isShare).toBe(true)
  await windowIs(700)
  await expect.poll(isShare).toBe(true)
})

it('has the sizes the user gave at the next launch, also after a window too small for them', async () => {
  const width = await said('Object Explorer width')
  const height = await said('Results height')
  await size('Object Explorer width', 'ArrowRight', width + 10)
  for (let step = 1; step <= 6; step++) await size('Results height', 'ArrowUp', height + 10 * step)

  await windowIs(400)
  await expect.poll(() => said('Results height')).toBeLessThan(height + 60)
  expect((await heights()).results).toBeLessThan(height + 60)

  await closeForRelaunch(app)
  await launch()
  await expect.poll(() => said('Object Explorer width')).toBe(width + 10)
  // The window is as small as it was too, until there is room again.
  await windowIs(700)
  await expect.poll(() => said('Results height')).toBe(height + 60)
  expect((await heights()).results).toBeCloseTo(height + 60, 0)
})
