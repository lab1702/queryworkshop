/** Whether a dialog is in front of the page. The shortcuts and commands are for what is behind it. */
export const dialogOpen = (): boolean => document.querySelector('dialog[open]') !== null

/**
 * Resolves once no dialog is open in the page: at once when none is. `open` says whether one
 * is. It is asked again every so often and not told by an event, because a dialog can also go
 * by being taken off the page, which no event tells of.
 */
export async function dialogsClosed(open: () => boolean, everyMs = 200): Promise<void> {
  while (open()) await new Promise((resolve) => setTimeout(resolve, everyMs))
}

/**
 * To be called as a modal dialog has closed. The browser gives the keyboard back by itself to what had it; where
 * that has gone meanwhile, `lost` is called. But a click in the dialog, on its text or a button, has put the page's
 * selection there, and the editor or a text box that is given the keyboard back leaves it outside: what is copied, cut
 * or pasted then goes to the page and not to the editor, also after a click in it, and a text box takes no typing
 * either. Taking the keyboard from it and giving it back once more puts the selection in it. A grid and the tree,
 * which have no text to select, need nothing of the kind.
 */
export function keyboardBack(lost?: () => void): void {
  const held = document.activeElement
  if (!(held instanceof HTMLElement) || held === document.body || held.closest('dialog')) lost?.()
  else if (held.closest('.monaco-editor, input, textarea')) {
    held.blur()
    held.focus({ preventScroll: true })
  }
}
