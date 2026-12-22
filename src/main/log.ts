/**
 * A small log of what the app's processes did, for a report of a problem that left nothing else to
 * see: a crashed engine, a page that went away, an error nobody caught. It is kept in two files, so
 * that it never grows past a known size. What users work with is not for it: no SQL, no values, and
 * no names of files or databases (see logText.ts).
 *
 * Nothing waits for the log, and nothing fails because of it. Lines are written in the background,
 * and are lost where they cannot be written, as on a full disk.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { appendFile, mkdir, rename, stat, truncate } from 'node:fs/promises'
import { join } from 'node:path'

export const LOG_NAME = 'queryworkshop.log'
/** The log before this one: what LOG_NAME held when it was full. */
export const OLD_LOG_NAME = 'queryworkshop.old.log'
/** How large each of the two files may get. */
export const LOG_BYTES = 512 * 1024
/** The longest entry that is kept whole, in characters. */
const ENTRY_LENGTH = 4000
/**
 * How many entries wait for a slow disk, or for a burst of them to be written. Past that the oldest
 * are counted and left out: the newest say how something ended, as a crash's cause does.
 */
const MOST_WAITING = 100
/** How long quitting waits for the last lines, on a drive that does not answer. */
export const FLUSH_LIMIT_MS = 500

export interface Log {
  /** Where the files are. The folder is made with the first line. */
  readonly folder: string
  /** Adds an entry, with the time. A text of several lines is one entry. */
  write(text: string): void
  /** Adds an entry and has it on disk when it returns, for when the app may be about to end. */
  writeNow(text: string): void
  /** Resolves once everything is written, or after `limitMs`. Never rejects. */
  flushed(limitMs?: number): Promise<void>
}

export function openLog(folder: string, maxBytes = LOG_BYTES, now = (): Date => new Date()): Log {
  const path = join(folder, LOG_NAME)
  /** Entries yet to be written, oldest first. Those that were to be on disk at once are never left out. */
  const waiting: { text: string; now: boolean }[] = []
  /** How many were left out before the first of those waiting. */
  let leftOut = 0
  /** The write under way, or null. */
  let writing: Promise<void> | null = null
  /** How large the file is, or null while that is not known. */
  let size: number | null = null

  const entry = (text: string): string => {
    const short = text.length > ENTRY_LENGTH ? `${text.slice(0, ENTRY_LENGTH)}…` : text
    // The lines after the first are set in, so that a line that starts with a time starts an entry.
    return `${now().toISOString()} ${short.trimEnd().replace(/\r?\n/g, '\n  ')}\n`
  }

  const take = (): string => {
    // Where they would have been: what came before was written, and what waits came after them.
    const missing = leftOut > 0 ? entry(`${leftOut} entries were left out here: the log could not keep up.`) : ''
    leftOut = 0
    return missing + waiting.splice(0).map((each) => each.text).join('')
  }

  const writeOut = async (): Promise<void> => {
    while (waiting.length > 0) {
      const lines = take()
      const bytes = Buffer.byteLength(lines)
      try {
        if (size === null) {
          await mkdir(folder, { recursive: true })
          size = await stat(path).then(
            (stats) => stats.size,
            () => 0
          )
        }
        if (size > 0 && size + bytes > maxBytes) {
          // Where the old log cannot be replaced, as when a program has it open, this one starts over all
          // the same: it must not grow without end, and the newest lines are those that matter.
          await rename(path, join(folder, OLD_LOG_NAME)).catch(() => truncate(path))
          size = 0
        }
        await appendFile(path, lines)
        size += bytes
      } catch {
        // These lines are lost. The next ones are tried afresh: the folder may have been removed meanwhile.
        size = null
      }
    }
  }

  const start = (): void => {
    writing ??= writeOut().finally(() => {
      writing = null
      // Something may have been added as the last round ended.
      if (waiting.length > 0) start()
    })
  }

  return {
    folder,
    write(text) {
      if (waiting.length >= MOST_WAITING) {
        const oldest = waiting.findIndex((each) => !each.now)
        if (oldest >= 0) {
          waiting.splice(oldest, 1)
          leftOut++
        }
      }
      waiting.push({ text: entry(text), now: false })
      start()
    },
    writeNow(text) {
      waiting.push({ text: entry(text), now: true })
      // While a write is under way its drive may be the one that does not answer, and this must not
      // hang on it too: the entry goes with those that wait.
      if (writing !== null) return
      try {
        mkdirSync(folder, { recursive: true })
        appendFileSync(path, take())
      } catch {
        // Lost, as above.
      }
      size = null
    },
    async flushed(limitMs = FLUSH_LIMIT_MS) {
      const limit = Date.now() + limitMs
      while (writing !== null && Date.now() < limit) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const late = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, limit - Date.now()))
        })
        await Promise.race([writing, late])
        clearTimeout(timer)
      }
    }
  }
}
