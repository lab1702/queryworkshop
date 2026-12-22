/**
 * Starting and ending the real app for the end-to-end tests.
 *
 * An app with a query running or a transaction open asks before it closes,
 * and nobody is there to answer. So closing is never simply waited for: the
 * app gets a while to go by itself and is killed if it does not, and the
 * folders it used are removed either way.
 */
import { spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { _electron as electron } from 'playwright-core'
import type { ElectronApplication, Locator, Page } from 'playwright-core'
import { expect, vi } from 'vitest'
import { MEMORY_QUESTION_FILE } from '../../src/main/memoryQuestion'

type LaunchOptions = NonNullable<Parameters<typeof electron.launch>[0]>

/** How long an app gets to close, and then to die, in milliseconds. */
export const CLOSE_MS = 15_000

/**
 * The keys that take the editor's cursor to the start and the end of the script: Ctrl+Home and
 * Ctrl+End, which on macOS are Cmd+Up and Cmd+Down. There Cmd+Home and Cmd+End do nothing.
 */
export const START_OF_SCRIPT = process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home'
export const END_OF_SCRIPT = process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End'

/** The keys that open the right-click menu of what has the keyboard. */
export const MENU_KEYS = ['Shift+F10', 'ContextMenu']

/**
 * Checks that the one menu open is at the bottom of `target`, `inset` in from its left, or as near
 * as the window has room for. A right-click made of the same key would have moved it: Chromium
 * makes those in the middle of what has the keyboard.
 */
export async function expectMenuUnder(page: Page, target: Locator, inset: number): Promise<void> {
  const menu = page.getByRole('menu')
  await menu.waitFor()
  expect(await menu.count()).toBe(1)
  const under = await target.evaluate((element) => {
    const { left, bottom } = element.getBoundingClientRect()
    return { left, bottom }
  })
  const at = await menu.evaluate((element) => {
    const { left, top } = element.getBoundingClientRect()
    const { offsetWidth, offsetHeight } = element as HTMLElement
    return { left, top, mostLeft: innerWidth - offsetWidth - 4, mostTop: innerHeight - offsetHeight - 4 }
  })
  expect(at.left).toBeCloseTo(Math.min(under.left + inset, at.mostLeft), 0)
  // The line under a cell is its row's, so the row ends a pixel below the cell.
  expect(Math.abs(at.top - Math.min(under.bottom, at.mostTop))).toBeLessThanOrEqual(1.5)
}

/**
 * Clicks in the script. What was typed last may open the list of suggestions over the middle of the editor, on a slow
 * machine also after an Escape that was to close it. So Escape is pressed again for as long as the list is in the way.
 */
export async function clickInScript(page: Page): Promise<void> {
  const lines = page.locator('.monaco-editor .view-lines').first()
  // Not expect.poll, which cannot be used where a test file prepares its tests.
  await vi.waitFor(
    async () => {
      await page.keyboard.press('Escape')
      await lines.click({ timeout: 2000 })
    },
    { timeout: RUN_MS, interval: 50 }
  )
}

/** How long a run, or whatever else the engine is asked, gets on a slow machine, in milliseconds. */
const RUN_MS = 30_000

/**
 * Starts a run with `start`, which presses F5 unless told otherwise, and waits until that run has ended. The status bar
 * alone does not tell: until the page has drawn the new run it still says how the one before went, and a machine that is
 * slow can take a while over that. So it is watched from before the start for the run to begin, and then to be over.
 * A run still under way is waited for first: it would have the new one refused, and its end would be taken for that one's.
 */
export async function runToEnd(page: Page, start: () => Promise<unknown> = () => page.keyboard.press('F5')): Promise<void> {
  await page.locator('.status-bar.status-running').waitFor({ state: 'detached', timeout: RUN_MS })
  await page.evaluate(() => {
    const kept = globalThis as { runBegan?: boolean; runWatch?: MutationObserver }
    kept.runBegan = false
    kept.runWatch?.disconnect()
    kept.runWatch = new MutationObserver((changes) => {
      const was = changes.some(({ oldValue }) => oldValue?.includes('status-running'))
      if (was || document.querySelector('.status-bar.status-running')) kept.runBegan = true
    })
    kept.runWatch.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true })
  })
  await start()
  // Not expect.poll, which cannot be used where a test file prepares its tests.
  await vi.waitFor(
    async () => {
      const over = await page.evaluate(
        () => (globalThis as { runBegan?: boolean }).runBegan === true && !document.querySelector('.status-bar.status-running')
      )
      if (!over) throw new Error('The run has not begun, or has not ended.')
    },
    { timeout: RUN_MS, interval: 50 }
  )
}

/**
 * Waits until the status bar says that the script just run was executed. Where it does not, the error says what the
 * window shows instead, which is why it was not and is gone once the app is closed.
 */
export async function succeeded(page: Page): Promise<void> {
  try {
    await page.locator('.status-bar', { hasText: 'Query executed successfully.' }).waitFor()
  } catch (error) {
    const shown = await page.evaluate(() => ({
      ...Object.fromEntries(
        ['.status-bar', '.messages-body', '.doc-tab.is-active', '.monaco-editor .view-lines'].map((part) => [
          part,
          document.querySelector(part)?.textContent?.slice(0, 1000)
        ])
      ),
      keyboard: document.activeElement?.outerHTML.slice(0, 200)
    }))
    throw new Error(`The script did not succeed. The window shows: ${JSON.stringify(shown, null, 1)}`, { cause: error })
  }
}

/**
 * Waits until the page has acted on the answer to a question that has been counted as asked, before it is checked that
 * nothing came of it. What the page asks is answered in turn: the first question here is answered after that one, and
 * the second after what the page has sent since, such as a save that should not be.
 */
export async function answersIn(page: Page): Promise<void> {
  for (let trip = 0; trip < 2; trip++) {
    await page.evaluate(() => (window as unknown as { queryWorkshop: { fileIsGone(path: string): Promise<boolean> } }).queryWorkshop.fileIsGone(''))
  }
}

// Kept from the launch on: an app that has closed can no longer be asked for its process.
const processes = new WeakMap<ElectronApplication, ChildProcess>()

/**
 * Starts the app, and remembers its process for `closeApp`. It does not ask about tables in memory as it closes,
 * which most tests leave behind, unless `asksAboutMemory` says to leave that as it is.
 */
export async function launchApp(options: LaunchOptions, asksAboutMemory = false): Promise<ElectronApplication> {
  const profile = options.env?.QUERY_WORKSHOP_USER_DATA
  if (profile && !asksAboutMemory) {
    mkdirSync(profile, { recursive: true })
    writeFileSync(join(profile, MEMORY_QUESTION_FILE), JSON.stringify({ ask: false }))
  }
  // Playwright would otherwise hold prefers-color-scheme at light, where the app sets it itself for its theme.
  const app = await electron.launch({ colorScheme: null, ...options })
  processes.set(app, app.process())
  return app
}

const hasEnded = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null

/** Whether the process ended within the time. */
const endedWithin = (gone: Promise<void>, ms: number): Promise<boolean> =>
  new Promise((done) => {
    const timer = setTimeout(() => done(false), ms)
    void gone.then(() => {
      clearTimeout(timer)
      done(true)
    })
  })

/**
 * Kills the app and the processes it started. On Windows those outlive the app
 * when only it is killed, and keep its profile folder locked.
 */
function killTree(child: ChildProcess): void {
  const pid = child.pid
  try {
    if (pid !== undefined && process.platform === 'win32') {
      if (spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }).status === 0) return
    } else if (pid !== undefined) {
      // Playwright starts the app as the leader of a process group of its own.
      process.kill(-pid, 'SIGKILL')
      return
    }
  } catch {
    // The app alone, then.
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // It has gone by itself meanwhile.
  }
}

/**
 * Closes the app and waits until its process has ended, killing it if it has
 * not gone within `ms`. Resolves to whether it went by itself. An app that was
 * never started, or has ended already, is left alone.
 */
export async function closeApp(app: ElectronApplication | undefined, ms = CLOSE_MS): Promise<boolean> {
  if (!app) return true
  const child = processes.get(app) ?? (app.process() as ChildProcess | undefined)
  if (!child || hasEnded(child)) return true
  const gone = new Promise<void>((done) => child.once('exit', () => done()))
  // Not waited for: an app that asks before closing, or hangs, never answers.
  void app.close().catch(() => undefined)
  if (await endedWithin(gone, ms)) return true
  killTree(child)
  await endedWithin(gone, ms)
  return false
}

/**
 * Closes the app in the middle of a test that goes on to start it again. Such
 * a test is about what the app kept when it closed, so an app that had to be
 * killed fails it, there and then. The app is gone either way, and the test
 * after this one starts from a profile that is free.
 */
export async function closeForRelaunch(app: ElectronApplication | undefined, ms = CLOSE_MS): Promise<void> {
  if (!(await closeApp(app, ms))) {
    throw new Error('The app did not close by itself and was killed: something was at risk, and it asked before closing.')
  }
}

/**
 * What every test file does when it is done: closes the app as `closeApp` does,
 * then removes the folders it used, also when closing went wrong.
 */
export async function closeAndRemove(app: ElectronApplication | undefined, ...dirs: (string | undefined)[]): Promise<void> {
  try {
    await closeApp(app)
  } finally {
    removeFolders(...dirs)
  }
}

/** Removes each folder that was made. One that cannot be removed does not keep the others. */
export function removeFolders(...dirs: (string | undefined)[]): void {
  const failures: unknown[] = []
  for (const dir of dirs) {
    if (!dir) continue
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) throw failures[0]
}
