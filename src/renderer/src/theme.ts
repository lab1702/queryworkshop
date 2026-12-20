/**
 * Which theme the window is in. The main process decides it and hands it to
 * Chromium, so the page reads it from `prefers-color-scheme`, as its styles
 * do, and hears when it changes there too.
 */
import type { Theme } from '../../shared/protocol'

const DARK = '(prefers-color-scheme: dark)'

function query(): MediaQueryList | null {
  // A page without matchMedia, as in the unit tests, is light.
  return typeof matchMedia === 'function' ? matchMedia(DARK) : null
}

export function currentTheme(): Theme {
  return query()?.matches ? 'dark' : 'light'
}

/** Calls `callback` with each theme the window changes to. Returns a function that stops it. */
export function onThemeChange(callback: (theme: Theme) => void): () => void {
  const list = query()
  if (!list) return () => {}
  const listener = (event: MediaQueryListEvent): void => callback(event.matches ? 'dark' : 'light')
  list.addEventListener('change', listener)
  return () => list.removeEventListener('change', listener)
}

const FORCED = '(forced-colors: active)'

/**
 * Monaco's own theme to go with the window's. In a contrast theme, as Windows
 * has, it is one of Monaco's high-contrast ones: the plain ones would put back
 * the colours the system took away.
 */
export function editorTheme(theme: Theme, forced = typeof matchMedia === 'function' && matchMedia(FORCED).matches): string {
  if (forced) return theme === 'dark' ? 'hc-black' : 'hc-light'
  return theme === 'dark' ? 'vs-dark' : 'vs'
}

/** Calls `callback` when a contrast theme is turned on or off. Returns a function that stops it. */
export function onForcedColorsChange(callback: () => void): () => void {
  if (typeof matchMedia !== 'function') return () => {}
  const list = matchMedia(FORCED)
  list.addEventListener('change', callback)
  return () => list.removeEventListener('change', callback)
}
