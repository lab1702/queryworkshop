/**
 * Light or dark. The main process keeps the choice and hands it to Chromium as
 * nativeTheme.themeSource, which is what the page's `prefers-color-scheme`
 * answers with. So the page has the right colours from its first frame, before
 * any of its scripts run, and its scrollbars and controls match it, as do the
 * parts of the window Electron draws itself. The dialogs the system draws follow
 * it on macOS only. It is light until the user picks dark, whatever the system uses.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import type { Theme } from '../shared/protocol'

/** What the window shows before the page has drawn: the page's own background in that theme. */
export const WINDOW_BACKGROUND: Record<Theme, string> = {
  light: '#eeeef2',
  dark: '#2b2b2f'
}

export function isTheme(value: unknown): value is Theme {
  return value === 'light' || value === 'dark'
}

/** The theme saved at `path`; light when there is none or it cannot be read. */
export function readTheme(path: string): Theme {
  try {
    const saved: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof saved === 'object' && saved !== null && 'theme' in saved && isTheme(saved.theme)) return saved.theme
  } catch {
    // Not saved yet, which is the usual case on a first start.
  }
  return 'light'
}

/** Saves the theme for the next start. A failure only means the next start is light. */
export function writeTheme(path: string, theme: Theme): void {
  try {
    writeFileSync(path, JSON.stringify({ theme }))
  } catch {
    // The theme still applies now.
  }
}
