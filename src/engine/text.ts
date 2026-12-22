/** Small pieces of text that several parts of the engine write. */

/** Text as a SQL string literal. */
export function literal(text: string): string {
  return `'${text.replaceAll("'", "''")}'`
}

export function plural(count: number, noun: string): string {
  return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`
}

/** The key that shows an estimated plan, as a message names it. */
export const ESTIMATE_KEY = process.platform === 'darwin' ? 'Cmd+L' : 'Ctrl+L'
/** The key that has each query show its actual plan: on macOS, Cmd+M minimizes the window. */
export const ACTUAL_PLAN_KEY = process.platform === 'darwin' ? 'Cmd+Shift+M' : 'Ctrl+M'
/** The key that runs the statement the cursor is in. */
export const STATEMENT_KEY = process.platform === 'darwin' ? 'Cmd+Enter' : 'Ctrl+Enter'
