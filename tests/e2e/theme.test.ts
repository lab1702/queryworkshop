/** Dark Mode in the real app: the toolbar button, View > Dark Mode, and the next start. */
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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

const toggle = () => page.getByRole('button', { name: 'Dark Mode' })

/**
 * What the page shows: its colour scheme, the toolbar's background, the editor's theme, and the button. That is drawn
 * after the rest, and a click on it before then asks for the theme there is already.
 */
const looks = (): Promise<{ dark: boolean; scheme: string; background: string; editorDark: boolean; pressed: string | null }> =>
  page.evaluate(() => ({
    dark: matchMedia('(prefers-color-scheme: dark)').matches,
    scheme: getComputedStyle(document.documentElement).colorScheme,
    background: getComputedStyle(document.querySelector('.toolbar')!).backgroundColor,
    editorDark: document.querySelector('.monaco-editor')!.classList.contains('vs-dark'),
    pressed: document.querySelector('.toolbar [aria-label="Dark Mode"]')!.getAttribute('aria-pressed')
  }))

const LIGHT = { dark: false, scheme: 'light', background: 'rgb(238, 238, 242)', editorDark: false, pressed: 'false' }
const DARK = { dark: true, scheme: 'dark', background: 'rgb(43, 43, 47)', editorDark: true, pressed: 'true' }

/** Whether View > Dark Mode is ticked. */
const menuTicked = (): Promise<boolean> =>
  app.evaluate(({ Menu }) => {
    const view = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'View')!
    return view.submenu!.items.find((item) => item.label.replace('&', '') === 'Dark Mode')!.checked
  })

async function clickMenu(): Promise<void> {
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const view = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'View')!
    const item = view.submenu!.items.find((entry) => entry.label.replace('&', '') === 'Dark Mode')!
    item.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
  })
}

describe('Dark Mode', () => {
  beforeAll(async () => {
    userData = mkdtempSync(join(tmpdir(), 'qw-theme-e2e-'))
    await launch()
  })

  afterAll(async () => {
    await closeAndRemove(app, userData)
  })

  it('starts light, with its button at the right-hand end of the toolbar', async () => {
    // Light because the app says so, not because the system running the test happens to be.
    expect(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('light')
    expect(await looks()).toEqual(LIGHT)
    expect(await toggle().getAttribute('aria-pressed')).toBe('false')
    expect(await menuTicked()).toBe(false)
    const [button, toolbar] = await Promise.all([toggle().boundingBox(), page.locator('.toolbar').boundingBox()])
    expect(toolbar!.x + toolbar!.width - (button!.x + button!.width)).toBeLessThan(16)
  })

  it("gives the editor's right-click menu a background and text that can be read on it, light and dark", async () => {
    /** How light a colour is, from 0 to 1; null for one that is transparent. */
    const lightness = (color: string): number | null => {
      const [red, green, blue, alpha = 1] = color.match(/[\d.]+/g)!.map(Number)
      return alpha === 0 ? null : (red + green + blue) / 3 / 255
    }
    const colours = async (): Promise<{ background: number | null; text: number | null }> => {
      await page.locator('.monaco-editor .view-lines').first().click({ button: 'right' })
      const item = page.locator('.monaco-menu .action-label', { hasText: 'Paste' })
      await item.waitFor()
      const found = await item.evaluate((element) => {
        // What is behind the text: the first thing around it, within the menu, that has a colour.
        let background = 'rgba(0, 0, 0, 0)'
        for (let around: Element | null = element; around && background === 'rgba(0, 0, 0, 0)'; around = around.parentElement) {
          background = getComputedStyle(around).backgroundColor
        }
        return { background, text: getComputedStyle(element).color }
      })
      await page.keyboard.press('Escape')
      await item.waitFor({ state: 'detached' })
      return { background: lightness(found.background), text: lightness(found.text) }
    }
    const light = await colours()
    expect(light.background).toBeGreaterThan(0.8)
    expect(light.text).toBeLessThan(0.5)
    await toggle().click()
    await expect.poll(looks).toEqual(DARK)
    const dark = await colours()
    expect(dark.background).toBeLessThan(0.3)
    expect(dark.background).not.toBeNull()
    expect(dark.text).toBeGreaterThan(0.6)
    await toggle().click()
    await expect.poll(looks).toEqual(LIGHT)
  })

  it('turns the window, the editor and the menu dark from the button, and back', async () => {
    await toggle().click()
    await expect.poll(looks).toEqual(DARK)
    expect(await toggle().getAttribute('aria-pressed')).toBe('true')
    expect(await menuTicked()).toBe(true)
    expect(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('dark')

    await toggle().click()
    await expect.poll(looks).toEqual(LIGHT)
    expect(await toggle().getAttribute('aria-pressed')).toBe('false')
    expect(await menuTicked()).toBe(false)
  })

  it('does the same from View > Dark Mode', async () => {
    await clickMenu()
    await expect.poll(looks).toEqual(DARK)
    await expect.poll(() => toggle().getAttribute('aria-pressed')).toBe('true')
    expect(await menuTicked()).toBe(true)
  })

  it('is dark again on the next start, with the window dark before the page has drawn', async () => {
    expect(JSON.parse(readFileSync(join(userData, 'theme.json'), 'utf8'))).toEqual({ theme: 'dark' })
    await closeForRelaunch(app)
    await launch()
    expect(await looks()).toEqual(DARK)
    expect(await toggle().getAttribute('aria-pressed')).toBe('true')
    expect(await menuTicked()).toBe(true)
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBackgroundColor().toLowerCase())).toBe('#2b2b2f')
  })
})
