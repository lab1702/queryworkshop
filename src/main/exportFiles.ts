/**
 * The files Save Results As is writing. Each is written under a name of its
 * own and gets the chosen name only when it is complete, so a save that fails,
 * or an app that is closed half-way, leaves nothing half-written behind.
 */
import { randomBytes } from 'node:crypto'
import { open, rename, rm } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { writeAll } from './textFiles'

/** A name of its own, so it cannot be a file that is already there or one another save is writing. */
export function partName(path: string): string {
  return `${path}.${randomBytes(6).toString('hex')}.part`
}

// --- Text files: the page sends the text, and this process writes it ---

interface OpenExport {
  path: string
  /** Written here first, so a failed save does not leave half a file under the chosen name. */
  partPath: string
  file: FileHandle
  /** How many bytes the file has been given so far, which is where the next text goes. */
  written: number
}

const exportsOpen = new Map<number, OpenExport>()
let nextExportId = 1

/** Files being closed, renamed or removed right now. Quitting waits for them. */
const exportsEnding = new Set<Promise<void>>()

/** How many files are being written right now. */
export function exportsOpenCount(): number {
  return exportsOpen.size
}

/** Whether any file is still being written, or being closed, renamed or removed. */
export function exportsBusy(): boolean {
  return exportsOpen.size > 0 || exportsEnding.size > 0
}

/** Opens a file that will be called `path` once it is complete. Gives the number it is written and ended by. */
export async function startExport(path: string): Promise<number> {
  const partPath = partName(path)
  const file = await open(partPath, 'wx')
  const id = nextExportId++
  exportsOpen.set(id, { path, partPath, file, written: 0 })
  return id
}

/**
 * Adds the text to the end of the file: all of it, or it throws. One call to
 * write may take only part of the text and say nothing, and the file would
 * then be cut short and still be reported as saved.
 */
export async function writeExport(id: number, text: string): Promise<void> {
  const open = exportsOpen.get(id)
  if (!open) throw new Error('This file is no longer open for saving.')
  // As bytes: what a write takes is counted in bytes, not in characters.
  const bytes = Buffer.from(text, 'utf8')
  const at = open.written
  // Counted before the write, so text that is sent meanwhile goes after this and not over it.
  open.written += bytes.length
  await writeAll(open.file, bytes, at)
}

/** Closes the file, and gives it its name if it is to be kept or removes it if it is not. */
export function endExport(id: number, keep: boolean): Promise<void> {
  const ending = finishExport(id, keep)
  exportsEnding.add(ending)
  const done = (): void => void exportsEnding.delete(ending)
  ending.then(done, done)
  return ending
}

async function finishExport(id: number, keep: boolean): Promise<void> {
  const open = exportsOpen.get(id)
  if (!open) throw new Error('This file is no longer open for saving.')
  exportsOpen.delete(id)
  try {
    await open.file.close()
    if (keep) await rename(open.partPath, open.path)
  } catch (error) {
    await rm(open.partPath, { force: true }).catch(() => {})
    throw error
  }
  if (!keep) await rm(open.partPath, { force: true })
}

/**
 * Throws away every file that is still being written, and waits for those
 * that were already being ended. Never rejects.
 */
export async function abandonExports(): Promise<void> {
  await Promise.allSettled([...exportsOpen.keys()].map((id) => endExport(id, false)))
  await Promise.allSettled([...exportsEnding])
}

// --- Parquet files: the engine writes them, and they are removed here if it does not live to finish ---

/** How long a file that is still held gets before removing it is tried once more. */
export const REMOVE_RETRY_MS = 250

/**
 * Removes an unfinished file. On Windows a file whose writer has only just
 * ended can still be held for a moment, so one that is busy is tried a second time.
 */
export async function removePart(
  part: string,
  remove: (path: string) => Promise<void> = (path) => rm(path, { force: true }),
  retryMs = REMOVE_RETRY_MS
): Promise<void> {
  try {
    await remove(part)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EBUSY' && code !== 'EPERM') throw error
    await new Promise((resolve) => setTimeout(resolve, retryMs))
    await remove(part)
  }
}

/**
 * Unfinished Parquet files the engine is writing, by the name they have until they are
 * complete, each with the engine process that writes it. An engine that is given up on
 * may report its end only after a newer one has begun a file, which is not its to remove.
 */
const engineParts = new Map<string, object | null>()
let partsRemoved: Promise<void> = Promise.resolve()
let removals = 0

/**
 * The name the engine is to write a Parquet file under until it is complete.
 * It is made here, so the file can be removed if the engine does not live to do it.
 * `owner` is the engine that is to write it, or null if none is running yet: then
 * the end of any engine removes it.
 */
export function expectEnginePart(path: string, owner: object | null = null): string {
  const part = partName(path)
  engineParts.set(part, owner)
  return part
}

/** The engine has finished with the file, one way or the other: it is no longer this process's to remove. */
export function enginePartDone(part: string): void {
  engineParts.delete(part)
}

/**
 * Removes what the engine `owner` was writing, or what every engine was writing if no
 * owner is given. Called once the engine is gone and has let go of the files. Never rejects.
 */
export function removeEngineParts(owner?: object): Promise<void> {
  const parts: string[] = []
  for (const [part, writer] of engineParts) {
    if (owner === undefined || writer === null || writer === owner) parts.push(part)
  }
  for (const part of parts) engineParts.delete(part)
  if (parts.length === 0) return partsRemoved
  removals++
  // After the removal before it, so that waiting for this one is waiting for all of them.
  partsRemoved = Promise.allSettled([partsRemoved, ...parts.map((part) => removePart(part))]).then(() => {
    removals--
  })
  return partsRemoved
}

/** Resolves when every removal that was started has ended. */
export function enginePartsRemoved(): Promise<void> {
  return partsRemoved
}

/** Whether unfinished Parquet files are being removed right now. Quitting waits for that. */
export function removingEngineParts(): boolean {
  return removals > 0
}
