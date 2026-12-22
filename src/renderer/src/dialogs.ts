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
