/** Puts text on the clipboard, and finds out whether it got there. */
import type { Clipboard } from 'electron'

/** How often it is tried in all, and how long it waits in between: whoever holds the clipboard mostly does so for a moment. */
const TRIES = 5
const PAUSE_MS = 120

/** What is said when another program keeps the clipboard, for the status bar. */
export const CLIPBOARD_HELD = 'another program is using the clipboard'

/** Text as Windows gives it back: up to the first NUL character, and without half characters. */
const asKept = (text: string): string => text.split('\0', 1)[0].replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')

/**
 * A function that puts text on the clipboard and throws when it cannot. On Windows only one program at a time has the
 * clipboard, and while another one has it Electron writes nothing, but its promise is kept all the same. So there the
 * text is read back, and written again for a while when it is not there. Elsewhere nobody can keep it, and it is not
 * read: a system may ask the user about that.
 */
export function clipboardWriter(
  clipboard: Pick<Clipboard, 'readText' | 'writeText'>,
  platform: string,
  pause = (): Promise<void> => new Promise((done) => setTimeout(done, PAUSE_MS))
): (text: string) => Promise<void> {
  let newest = 0
  return async (text) => {
    const turn = ++newest
    for (let tries = 1; ; tries++) {
      await clipboard.writeText(text)
      if (platform !== 'win32' || (await clipboard.readText()) === asKept(text)) return
      if (tries === TRIES) throw new Error(CLIPBOARD_HELD)
      await pause()
      // Something else was copied meanwhile, which must not be written over.
      if (turn !== newest) return
    }
  }
}
