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
