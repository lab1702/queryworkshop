/** The window of the real app as a whole: where it opens, the keys of its zoom, and that what is typed goes to disk soon. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { clickInScript, closeAndRemove, closeForRelaunch, launchApp } from './app'

const root = resolve(__dirname, '../..')
let app: ElectronApplication
let page: Page
let userData: string

async function launch(): Promise<void> {
  app = await launchApp({ args: [root], cwd: root, env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData } })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
}
const bounds = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds())

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  await launch()
})
afterAll(() => closeAndRemove(app, userData))

it('is zoomed with the keys of browsers: + without Shift, and the number pad', async () => {
  // As the keyboard sends them: Playwright's own keys do not get as far as the menu.
  const press = (keyCode: string): Promise<void> =>
    app.evaluate(
      ({ BrowserWindow }, [key, held]) => {
        const [window] = BrowserWindow.getAllWindows()
        const { webContents } = window
        // The menu hears of keys only in the window in front, which another program may have become meanwhile.
        window.focus()
        webContents.focus()
        for (const type of ['keyDown', 'keyUp'] as const) webContents.sendInputEvent({ type, keyCode: key, modifiers: [held as 'meta' | 'control'] })
      },
      [keyCode, process.platform === 'darwin' ? 'meta' : 'control']
    )
  // By the menu's own items on macOS, whose menu hears only of keys pressed on a real keyboard.
  const accelerators = await app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()!
      .items.flatMap((menu) => menu.submenu?.items ?? [])
      .filter((item) => /zoom/i.test(item.role ?? '') && !item.visible)
      .map((item) => String(item.accelerator))
  )
  expect(accelerators).toEqual(['CmdOrCtrl+=', 'CmdOrCtrl+numadd', 'CmdOrCtrl+numsub', 'CmdOrCtrl+num0'])
  if (process.platform === 'darwin') return
  const zoom = (): Promise<number> => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomLevel())
  await clickInScript(page)
  for (const [key, level] of [['=', 0.5], ['numadd', 1], ['numsub', 0.5], ['num0', 0]] as const) {
    await press(key)
    await expect.poll(zoom, { message: key }).toBe(level)
  }
})

it('sends what is typed to disk without waiting for the app to close', async () => {
  await app.evaluate(({ session }) => {
    const noted = globalThis as { flushed?: number }
    const { defaultSession } = session
    const flush = defaultSession.flushStorageData.bind(defaultSession)
    defaultSession.flushStorageData = () => {
      noted.flushed = Date.now()
      flush()
    }
  })
  await clickInScript(page)
  const typed = await app.evaluate(() => Date.now())
  await page.keyboard.insertText('select 1')
  await expect.poll(() => app.evaluate(() => (globalThis as { flushed?: number }).flushed ?? 0), { timeout: 30_000 }).toBeGreaterThan(typed)
})

it('opens where it was closed, and as large', async () => {
  const before = await bounds()
  const area = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea)
  await app.evaluate(({ BrowserWindow }, [x, y]) => BrowserWindow.getAllWindows()[0].setBounds({ x: x + 40, y: y + 50, width: 800, height: 500 }), [area.x, area.y])
  await expect.poll(async () => (await bounds()).width).toBe(800)
  const placed = await bounds()
  expect(placed).not.toEqual(before)
  await closeForRelaunch(app)
  await launch()
  await expect.poll(bounds).toEqual(placed)
})
