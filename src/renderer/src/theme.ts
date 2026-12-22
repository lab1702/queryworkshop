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

/** The editor's colours in one of the window's themes, as Monaco takes them. */
export interface EditorColours {
  base: 'vs' | 'vs-dark' | 'hc-light' | 'hc-black'
  /** Monaco's kinds of tokens and their colours. The more precise kind wins, so those for SQL alone have `.sql`. */
  rules: { token: string; foreground: string }[]
  colors: Record<string, string>
}

/**
 * The colours SSMS gives SQL, which people who come from it know: blue keywords, red strings, grey operators, magenta
 * functions and green comments. On white they are darkened as far as it takes to read them, which is a contrast of 4.5
 * to 1, on the selection too. On dark, SSMS has no colours of its own: strings, comments, operators and functions have
 * softer and lighter ones, with that contrast on the background and at least 3 to 1 on the selection.
 */
export const EDITOR_COLOURS: Record<Theme, EditorColours> = {
  light: {
    base: 'vs',
    rules: [
      { token: 'keyword', foreground: '0000FF' },
      { token: 'string.sql', foreground: 'B80000' },
      { token: 'operator.sql', foreground: '4F5B67' },
      { token: 'predefined.sql', foreground: 'A000A0' },
      { token: 'comment', foreground: '006400' },
      { token: 'number', foreground: '066045' }
    ],
    colors: {
      // The second of the colours brackets have by how deep they are, a green too light for white.
      'editorBracketHighlight.foreground2': '#277527',
      // As dark as in the app's own menus: the keys beside the items are drawn at 70% of it.
      'menu.foreground': '#1E1E1E',
      'input.placeholderForeground': '#666A73'
    }
  },
  dark: {
    base: 'vs-dark',
    rules: [
      { token: 'keyword', foreground: '65ACE4' },
      { token: 'string.sql', foreground: 'D69D85' },
      { token: 'operator.sql', foreground: '9DA9B5' },
      { token: 'predefined.sql', foreground: 'EE82EE' },
      { token: 'comment', foreground: '7FB06C' },
      { token: 'number', foreground: 'B5CEA8' }
    ],
    // 'Find' and 'Replace' in their empty boxes, the only names those have on screen. The boxes are lighter than the
    // app's own, so its dim text would be a little too dark there.
    colors: { 'input.placeholderForeground': '#A8ACB5' }
  }
}

/**
 * The same for a contrast theme, as Windows has: Monaco's high-contrast themes, with the app's colours for SQL. Their
 * own are fainter than those, the grey of JOIN, AND and NULL down to 3.6 to 1 on white.
 */
export const CONTRAST_COLOURS: Record<Theme, EditorColours> = {
  light: {
    base: 'hc-light',
    rules: EDITOR_COLOURS.light.rules,
    colors: { 'editorBracketHighlight.foreground2': EDITOR_COLOURS.light.colors['editorBracketHighlight.foreground2'] }
  },
  dark: { base: 'hc-black', rules: EDITOR_COLOURS.dark.rules, colors: {} }
}

/**
 * The editor's theme to go with the window's, which is one of `EDITOR_COLOURS` under this name, or in a contrast theme
 * one of `CONTRAST_COLOURS`: any other would put back the backgrounds and lines the system took away.
 */
export function editorTheme(theme: Theme, forced = typeof matchMedia === 'function' && matchMedia(FORCED).matches): string {
  return `queryworkshop-${forced ? 'contrast-' : ''}${theme}`
}

/** Calls `callback` when a contrast theme is turned on or off. Returns a function that stops it. */
export function onForcedColorsChange(callback: () => void): () => void {
  if (typeof matchMedia !== 'function') return () => {}
  const list = matchMedia(FORCED)
  list.addEventListener('change', callback)
  return () => list.removeEventListener('change', callback)
}
