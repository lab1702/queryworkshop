/** Whether closing asks about tables in the memory database, which the user can have it stop doing. */
import { readFileSync, writeFileSync } from 'node:fs'

/** The file in the app's own folder that says so. Without it, closing asks. */
export const MEMORY_QUESTION_FILE = 'memory-question.json'

/** Whether to ask, as saved at `path`; true when nothing is saved there or it cannot be read. */
export function readAsksAboutMemory(path: string): boolean {
  try {
    const saved: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return !(typeof saved === 'object' && saved !== null && 'ask' in saved && saved.ask === false)
  } catch {
    return true
  }
}

/** Has closing no longer ask. A failure only means that it asks again. */
export function stopAskingAboutMemory(path: string): void {
  try {
    writeFileSync(path, JSON.stringify({ ask: false }))
  } catch {
    // Asked again the next time.
  }
}
