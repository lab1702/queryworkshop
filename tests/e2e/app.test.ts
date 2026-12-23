/**
 * How the end-to-end tests end the app when they are done with it. A test that
 * fails can leave a query running, and the app then asks before it closes: the
 * tests must get past that by themselves, and leave neither a process nor a
 * folder behind.
 */
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterEach, describe, expect, it } from 'vitest'
import { closeAndRemove, closeApp, closeForRelaunch, openApp } from './app'

let app: ElectronApplication | undefined
let userData: string | undefined

const hasEnded = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null

async function launch(): Promise<{ page: Page; child: ChildProcess }> {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  const opened = await openApp(userData)
  app = opened.app
  return { page: opened.page, child: app.process() }
}

// For a test that failed before it ended the app itself.
afterEach(async () => {
  const [left, dir] = [app, userData]
  app = undefined
  userData = undefined
  await closeAndRemove(left, dir)
})

describe('ending the app after the tests', () => {
  it('lets an app with nothing at risk close by itself, and removes its folder', async () => {
    const { child } = await launch()
    const dir = userData!
    await closeAndRemove(app, dir)
    expect(hasEnded(child)).toBe(true)
    expect(existsSync(dir)).toBe(false)
    // Asked again, there is nothing left to do.
    expect(await closeApp(app)).toBe(true)
    expect(await closeApp(undefined)).toBe(true)
  })

  it('closes an app that is to be started again, and fails the test when it had to be killed', async () => {
    const first = await launch()
    await closeForRelaunch(app)
    expect(hasEnded(first.child)).toBe(true)
    await closeAndRemove(undefined, userData)

    const { page, child } = await launch()
    await app!.evaluate(({ dialog }) => {
      dialog.showMessageBox = (() => new Promise(() => undefined)) as unknown as typeof dialog.showMessageBox
    })
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.insertText('select count(*) from range(10000000000) t(i) where i % 7 = 3')
    await page.keyboard.press('F5')
    await page.locator('.status-bar', { hasText: 'Executing query…' }).waitFor()
    await expect(closeForRelaunch(app, 3_000)).rejects.toThrow(/did not close by itself/)
    // Gone all the same, so that the same folder can be used by the app that is started next.
    expect(hasEnded(child)).toBe(true)
  })

  it('kills an app that asks before closing and gets no answer, and removes its folder', async () => {
    const { page, child } = await launch()
    const dir = userData!
    // The question stays open, as it does when nobody is there to answer it.
    await app!.evaluate(({ dialog }) => {
      dialog.showMessageBox = (() => new Promise(() => undefined)) as unknown as typeof dialog.showMessageBox
    })
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.insertText('select count(*) from range(10000000000) t(i) where i % 7 = 3')
    await page.keyboard.press('F5')
    await page.locator('.status-bar', { hasText: 'Executing query…' }).waitFor()

    // It did not go by itself in the time it was given, and is gone all the same.
    expect(await closeApp(app, 3_000)).toBe(false)
    expect(hasEnded(child)).toBe(true)
    await closeAndRemove(app, dir)
    expect(existsSync(dir)).toBe(false)
  })
})
