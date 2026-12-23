/** The parts of the window F6 and Shift+F6 go round, as each is drawn now: null for one that is hidden. */
export interface Panes {
  /** The query window's editor. */
  editor: Element | null
  /** The results pane, with the splitter above it. */
  results: Element | null
  /** Object Explorer. */
  explorer: Element | null
}

/**
 * Per panel of a pane, what in it had the keyboard last: of several grids, the one the user was in, which is also the
 * one Save Results As saves. Noted however it got the keyboard, by a click as well as by a key.
 */
const lastIn = new WeakMap<Element, HTMLElement>()
if (typeof document !== 'undefined') {
  document.addEventListener('focusin', ({ target }) => {
    if (!(target instanceof HTMLElement) || !target.matches('[tabindex="0"]')) return
    const panel = target.parentElement?.closest('[role="tabpanel"]')
    if (panel) lastIn.set(panel, target)
  })
}

/** The grid that shows a result, by its key. */
export function gridOf(within: Element | null, key: string | undefined): HTMLElement | null {
  const slots = [...(within?.querySelectorAll<HTMLElement>('.result-slot') ?? [])]
  return slots.find((slot) => slot.dataset.result === key)?.querySelector<HTMLElement>('.grid') ?? null
}

/**
 * Where the keyboard goes in a pane other than the editor: to the row, grid or tab that Tab would stop at. `usedResult`
 * is the key of the result in use, whose grid is another element after a run or after another query window was in front.
 */
export function stopIn(pane: Element, usedResult: string | undefined): HTMLElement | null {
  const tree = pane.querySelector<HTMLElement>('[role="tree"] [tabindex="0"]')
  if (tree) return tree
  const panel = pane.querySelector<HTMLElement>('[role="tabpanel"]')
  if (panel?.matches('[tabindex="0"]')) return panel
  // Back where it was in the panel, if that is still there to go to.
  const last = panel ? lastIn.get(panel) : undefined
  if (last && panel?.contains(last) && last.matches('[tabindex="0"]')) return last
  // The grid, or the chosen operator of a plan. A pane with nothing in it yet has its tab.
  return (
    gridOf(panel, usedResult) ??
    panel?.querySelector<HTMLElement>('[tabindex="0"]') ??
    pane.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
  )
}

/**
 * Takes the keyboard from the pane it is in, that of `from`, to the next one, or with `step` -1 to the one before:
 * the editor, the results and Object Explorer, and round again. From anywhere else, as the toolbar, to the editor.
 * `usedResult` is as for `stopIn`.
 */
export function nextPane(panes: Panes, from: Element | null, step: 1 | -1, usedResult: string | undefined, focusEditor: () => void): void {
  const round = [panes.editor, panes.results, panes.explorer].filter((pane) => pane !== null)
  const at = round.findIndex((pane) => pane.contains(from))
  for (let steps = 1; at !== -1 && steps < round.length; steps++) {
    const pane = round[(at + step * steps + round.length * steps) % round.length]
    if (pane === panes.editor) break
    const stop = stopIn(pane, usedResult)
    if (!stop) continue
    stop.focus()
    return
  }
  focusEditor()
}
