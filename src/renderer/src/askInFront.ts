import { flushSync } from 'react-dom'
import type { Page } from './page'

/**
 * Asks something about a query window while that window is in front, so that the user sees what the question is about,
 * and goes back to the one that was in front once it is answered. The keyboard goes back with it, where what had it is
 * still there. Both are drawn at once: what is asked next goes by the state as it was last drawn.
 */
export async function askInFront<T>({ state, dispatch }: Pick<Page, 'state' | 'dispatch'>, tabId: string, ask: () => Promise<T>): Promise<T> {
  const before = state().activeId
  if (before === tabId || !state().tabs.some((tab) => tab.id === tabId)) return ask()
  const held = document.activeElement
  const show = (id: string): void => flushSync(() => dispatch({ type: 'activate', id, quietly: true }))
  show(tabId)
  try {
    return await ask()
  } finally {
    // Not where something else has come in front meanwhile, such as a file the app was given to open.
    if (state().activeId === tabId) {
      show(before)
      if (held instanceof HTMLElement && held !== document.body && held.isConnected) held.focus({ preventScroll: true })
    }
  }
}
