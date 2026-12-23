import { isMac } from './platform'

/**
 * The letter a key press stands for. Uses the character the layout produces,
 * so Ctrl+E is the key labelled E on Dvorak or Colemak too; falls back to the
 * key's position only for layouts without Latin letters.
 */
export function letterOf(event: KeyboardEvent): string {
  const key = event.key.length === 1 ? event.key.toLowerCase() : ''
  if (/^[a-z]$/.test(key)) return key
  if (key === '' || key.charCodeAt(0) > 127) return event.code.startsWith('Key') ? event.code.slice(3).toLowerCase() : ''
  return ''
}

/**
 * Whether a key press asks for the right-click menu of what has the keyboard: Shift+F10 or the
 * ContextMenu key, with nothing else held. Chromium makes a right-click of both, but not on macOS,
 * so what has a menu opens it on the key itself, and prevents the key's default so that Shift+F10
 * is not a right-click as well. On Windows the ContextMenu key still is one, as it is let go: by
 * then the keyboard is in the menu, where a right-click opens nothing.
 */
export function asksForMenu(event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey'>): boolean {
  if (event.ctrlKey || event.altKey || event.metaKey) return false
  return event.shiftKey ? event.key === 'F10' : event.key === 'ContextMenu'
}

/**
 * The event that asks what has the keyboard to select everything in it, for Edit > Select All.
 * Sent to the focused element, it bubbles; the grid or editor that does so prevents its default,
 * and where nothing has, the browser's own Select All is used.
 */
export const SELECT_ALL_EVENT = 'queryworkshop:select-all'

/**
 * The event that asks what has the keyboard to find a text in it, for Ctrl+F and Edit > Find. Sent as
 * `SELECT_ALL_EVENT` is; where nothing takes it, the editor's own Find is opened.
 */
export const FIND_EVENT = 'queryworkshop:find'

/** The event that has a grid put its active cell somewhere and show it; `detail` is the cell, with row -1 for the name of a column. */
export const GO_TO_CELL_EVENT = 'queryworkshop:go-to-cell'

/** What the Edit menu does to a text that Chromium's own commands, as Edit > Cut is, do not reach in the editor. */
export type EditCommand = 'undo' | 'redo' | 'delete'

/** What the Edit and View menus have the editor do, by its own commands. */
export type EditorCommand = 'find' | 'replace' | 'goToLine' | 'toggleComment' | 'upperCase' | 'lowerCase' | 'toggleTabFocus'

const MAC_KEYS: Record<string, string> = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Mod: '⌘' }

/**
 * How the keys of a command are shown: `Mod+Shift+C` is Ctrl+Shift+C, and on macOS ⇧⌘C, with the signs in the order
 * its menus have them. `Mod` is Cmd there and Ctrl elsewhere.
 */
export function keyHint(keys: string, mac = isMac()): string {
  const parts = keys.split('+')
  if (!mac) return parts.map((part) => (part === 'Mod' ? 'Ctrl' : part)).join('+')
  const signs = Object.keys(MAC_KEYS).filter((name) => parts.includes(name))
  return signs.map((name) => MAC_KEYS[name]).join('') + parts.filter((part) => !(part in MAC_KEYS)).join('')
}

/** The keys `keyHint` shows, as `aria-keyshortcuts` has them: `Control+Shift+C`, and on macOS `Shift+Meta+C`. */
export function ariaKeys(hint: string): string {
  return hint
    .replace('⌃', 'Control+')
    .replace('⌥', 'Alt+')
    .replace('⇧', 'Shift+')
    .replace('⌘', 'Meta+')
    .replace(/\bCtrl\b/, 'Control')
}

/** Whether a key press is one the Edit menu shows for Undo or Redo. */
export function undoKey(event: KeyboardEvent): 'undo' | 'redo' | null {
  if (event.altKey || event.ctrlKey === event.metaKey) return null
  const letter = letterOf(event)
  if (letter === 'z') return event.shiftKey ? 'redo' : 'undo'
  return letter === 'y' && !event.shiftKey ? 'redo' : null
}

/**
 * The event that asks what has the keyboard to undo, redo or delete, for the Edit menu; `detail` is the
 * `EditCommand`. Sent as `SELECT_ALL_EVENT` is. The editor does it, and for a plain text box the page does.
 */
export const EDIT_EVENT = 'queryworkshop:edit'

/**
 * What the Edit menu does to a plain text box, by the browser's own commands. Its Delete takes away what is
 * selected and nothing else, where the browser's would take the character before the cursor.
 */
export function editTextBox(command: EditCommand): void {
  const box = document.activeElement
  if (!(box instanceof HTMLInputElement || box instanceof HTMLTextAreaElement)) return
  if (command === 'delete' && box.selectionStart === box.selectionEnd) return
  document.execCommand(command)
}
