/** What Find in Results last looked for in each query window, which F3 goes on with. */

/** Kept here, as the results pane is drawn anew for each window that is gone to, and when it is hidden and shown again. */
const findTexts = new Map<string, string>()

/** The text last looked for in a query window, or an empty one. */
export const findTextOf = (tabId: string): string => findTexts.get(tabId) ?? ''

export const keepFindText = (tabId: string, text: string): void => void findTexts.set(tabId, text)

/** Forgets what is known of a query window that is being closed. */
export const forgetFindText = (tabId: string): void => void findTexts.delete(tabId)
