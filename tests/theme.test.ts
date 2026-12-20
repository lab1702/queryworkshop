/** The theme: kept by the main process between starts, read by the page from prefers-color-scheme. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isTheme, readTheme, WINDOW_BACKGROUND, writeTheme } from '../src/main/theme'
import { currentTheme, editorTheme, onThemeChange } from '../src/renderer/src/theme'

describe('the saved theme', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qw-theme-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('is light until dark is picked, whatever is or is not in the file', () => {
    const path = join(dir, 'theme.json')
    expect(readTheme(path)).toBe('light')
    for (const text of ['', 'not json', '{}', '{"theme":"blue"}', '"dark"', 'null', '{"theme":null}']) {
      writeFileSync(path, text)
      expect(readTheme(path)).toBe('light')
    }
  })

  it('comes back as it was saved', () => {
    const path = join(dir, 'theme.json')
    writeTheme(path, 'dark')
    expect(readTheme(path)).toBe('dark')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ theme: 'dark' })
    writeTheme(path, 'light')
    expect(readTheme(path)).toBe('light')
  })

  it('does not stop the app when it cannot be saved', () => {
    expect(() => writeTheme(join(dir, 'missing', 'theme.json'), 'dark')).not.toThrow()
  })

  it('takes only light or dark from the page', () => {
    expect(isTheme('light')).toBe(true)
    expect(isTheme('dark')).toBe(true)
    for (const value of ['system', 'Dark', '', null, undefined, 1, { theme: 'dark' }]) expect(isTheme(value)).toBe(false)
  })

  it('gives the window the background the page has in that theme', () => {
    const css = readFileSync(join(__dirname, '../src/renderer/src/styles.css'), 'utf8')
    expect(css).toContain(`--chrome: light-dark(${WINDOW_BACKGROUND.light}, ${WINDOW_BACKGROUND.dark});`)
  })
})

describe('the theme the page is in', () => {
  afterEach(() => vi.unstubAllGlobals())

  function stubMedia(dark: boolean): { change(dark: boolean): void; listeners: number } {
    const listeners = new Set<(event: { matches: boolean }) => void>()
    const list = {
      get matches() {
        return dark
      },
      addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => listeners.delete(listener)
    }
    vi.stubGlobal('matchMedia', (query: string) => {
      if (query === '(forced-colors: active)') return { matches: false, addEventListener() {}, removeEventListener() {} }
      expect(query).toBe('(prefers-color-scheme: dark)')
      return list
    })
    return {
      change(next) {
        dark = next
        for (const listener of listeners) listener({ matches: next })
      },
      get listeners() {
        return listeners.size
      }
    }
  }

  it('is read from prefers-color-scheme, and is light where there is no such thing', () => {
    vi.stubGlobal('matchMedia', undefined)
    expect(currentTheme()).toBe('light')
    expect(onThemeChange(() => {})).toBeTypeOf('function')
    stubMedia(true)
    expect(currentTheme()).toBe('dark')
    stubMedia(false)
    expect(currentTheme()).toBe('light')
  })

  it('is heard as it changes, until the listener is stopped', () => {
    const media = stubMedia(false)
    const seen: string[] = []
    const stop = onThemeChange((theme) => seen.push(theme))
    media.change(true)
    media.change(false)
    stop()
    media.change(true)
    expect(seen).toEqual(['dark', 'light'])
    expect(media.listeners).toBe(0)
  })

  it("has the editor in Monaco's theme to match", () => {
    expect(editorTheme('light', false)).toBe('vs')
    expect(editorTheme('dark', false)).toBe('vs-dark')
    // In a contrast theme, Monaco's own high-contrast themes, so that the system's colours stay.
    expect(editorTheme('light', true)).toBe('hc-light')
    expect(editorTheme('dark', true)).toBe('hc-black')
  })
})
