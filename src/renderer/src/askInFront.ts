import { flushSync } from 'react-dom'
import type { Page } from './page'
import { stopIn } from './panes'
import { usedResult } from './state/rows'

/**
 * Asks something about a query window while that window is in front, so that the user sees what the question is about,
 * and goes back to the one that was in front once it is answered. The keyboard goes back with it, to what had it: the
 * results of a query window are made anew as it comes in front, and it is then for the same part of the new ones. Both
 * windows are drawn at once: what is asked next goes by the state as it was last drawn.
 */
export async function askInFront<T>({ state, dispatch }: Pick<Page, 'state' | 'dispatch'>, tabId: string, ask: () => Promise<T>): Promise<T> {
  const before = state().activeId
  if (before === tabId || !state().tabs.some((tab) => tab.id === tabId)) return ask()
  const held = document.activeElement
  const inResults = held?.closest('.results-pane') != null
  const onItsTab = held?.matches('[role="tab"]') === true
  const show = (id: string): void => flushSync(() => dispatch({ type: 'activate', id, quietly: true }))
  show(tabId)
  try {
    return await ask()
  } finally {
    // Not where something else has come in front meanwhile, such as a file the app was given to open.
    if (state().activeId === tabId) {
      show(before)
      if (held instanceof HTMLElement && held !== document.body && held.isConnected) held.focus({ preventScroll: true })
      else if (inResults) {
        const pane = document.querySelector('.results-pane')
        const tab = state().tabs.find(({ id }) => id === before)
        const now = onItsTab
          ? pane?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
          : pane && stopIn(pane, tab && usedResult(tab)?.key)
        now?.focus({ preventScroll: true })
      }
    }
  }
}
