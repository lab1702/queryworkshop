/**
 * The files Save Results As is writing. Each is written under a name of its
 * own and gets the chosen name only when it is complete, so a save that fails,
 * or an app that is closed half-way, leaves nothing half-written behind. An app
 * that is ended without warning, as by a crash or by Windows as it shuts down,
 * gets no chance to remove them, so their names are also kept in a list on disk,
 * and what is on it is removed at the next start.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute } from 'node:path'
import { endWhole, finishFile, wholeName, withinLimit } from './finishFile'
import { removeFile, SAVE_WAIT_LIMIT_MS, writeAll } from './textFiles'

/**
 * A name of its own, so it cannot be a file that is already there or one another save is writing.
 * It is in the same folder as the chosen name, so that giving it that name is a rename on the same disk.
 */
export function partName(path: string): string {
  const suffix = `.${randomBytes(6).toString('hex')}.part`
  const name = basename(path)
  const folder = path.slice(0, path.length - name.length)
  // A chosen name that is close to the limit would be past it with the suffix, and the file
  // could not be made, so it is cut short. The random part keeps the name its own all the same.
  return `${folder}${withinLimit(name, suffix)}${suffix}`
}

/** A name partName made: the only kind of file the list on disk can have removed. */
const PART_NAME = /\.[0-9a-f]{12}\.part$/

// --- The list on disk of files that are not finished ---

/**
 * Every unfinished file this process has made, or has had the engine make, and not yet seen the end
 * of. With those an earlier run left and that could not be removed yet, each with the time of the
 * first start that tried; null for a file of this run. `target` is the file it is to become.
 */
const unfinished = new Map<string, { since: number | null; target?: string }>()
/**
 * For how long each start tries to remove a file that an earlier run left. One on a drive that is
 * away is waited for, but the drive may never come back.
 */
export const GIVE_UP_AFTER_MS = 90 * 24 * 60 * 60_000
/**
 * Where the list is kept. Null until keepUnfinishedList has removed what the
 * last run left; until then the list is kept in memory only, and written then.
 */
let listPath: string | null = null

/**
 * Writes the list at once and without waiting: the app may be ended at any
 * moment, and a list that is written later may never be written at all.
 */
function saveList(): void {
  if (listPath === null) return
  try {
    if (unfinished.size === 0) rmSync(listPath, { force: true })
    else writeFileSync(listPath, JSON.stringify([...unfinished].map(([part, { since, target }]) => [part, since, target])))
  } catch {
    // The list only helps the next start tidy up; saving goes on without it.
  }
}

function listUnfinished(part: string, target: string): void {
  unfinished.set(part, { since: null, target })
  saveList()
}

function unlistUnfinished(part: string): void {
  if (unfinished.delete(part)) saveList()
}

/** The parts being ended right now: both the end of an engine and the page's word that it is done can ask for one. */
const partsEnding = new Map<string, Promise<void>>()

/**
 * Removes a part that whoever wrote it did not see the end of, or keeps it if it is whole: see `endWhole`. Takes it
 * off the list then. Rejects, with it still listed, if that cannot be done yet.
 */
function endPart(part: string, target = unfinished.get(part)?.target): Promise<void> {
  const under = partsEnding.get(part)
  if (under) return under
  const ending = endWhole(part, target)
    .then((whole) => (whole ? undefined : removePart(part)))
    .then(() => unlistUnfinished(part))
    .finally(() => partsEnding.delete(part))
  partsEnding.set(part, ending)
  return ending
}

/**
 * Removes the unfinished files a run of the app that was ended without warning
 * left on the list at `path`, and keeps the list there from now on. One that
 * cannot be removed yet, as on a drive that is away, stays on the list for the
 * starts after, for some months at most. Never rejects.
 */
export async function keepUnfinishedList(path: string): Promise<void> {
  let listed: unknown = []
  try {
    listed = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    // No list, which is the usual case, or one that cannot be read: there is nothing to remove.
  }
  const now = Date.now()
  const left: { part: string; target?: string }[] = []
  for (const entry of Array.isArray(listed) ? listed : []) {
    const [part, listedSince, target] = Array.isArray(entry) ? entry : [entry]
    const since = typeof listedSince === 'number' ? listedSince : now
    if (typeof part !== 'string' || !isAbsolute(part) || !PART_NAME.test(part)) continue
    const file = { part, ...(typeof target === 'string' && isAbsolute(target) ? { target } : {}) }
    left.push(file)
    // On the list from the start: a drive that does not answer can keep a removal waiting for ever,
    // and the list must be kept for the files of this run meanwhile.
    if (now - since < GIVE_UP_AFTER_MS) unfinished.set(part, { since, target: file.target })
  }
  listPath = path
  saveList()
  await Promise.all(left.map(({ part, target }) => endPart(part, target).catch(() => {})))
}

/**
 * Removes every unfinished file at once, without waiting for anything. This is
 * for a Windows session that is ending: the process may be ended as soon as
 * the event that says so has been handled, so nothing that waits would get to
 * run. A file that cannot be removed now, such as one the engine still holds,
 * stays on the list and is removed at the next start.
 */
export function removeUnfinishedNow(): void {
  for (const part of [...unfinished.keys()]) {
    // The only whole copy of results that are being put in place: the next start sees to it.
    if (existsSync(wholeName(part))) continue
    try {
      unlinkSync(part)
      unfinished.delete(part)
    } catch (error) {
      // One that was never made is done with, if its folder is there to tell. Else it is
      // still held, or on a drive that is away; the list has it.
      const gone = (error as NodeJS.ErrnoException).code === 'ENOENT' && existsSync(dirname(part))
      // Nor is it gone if it has only just got the other name.
      if (gone && !existsSync(wholeName(part))) unfinished.delete(part)
    }
  }
  saveList()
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

/**
 * Files that are being made for a save that has just begun, each with whether it was abandoned
 * meanwhile, and with the start of the save, which ends once the file is open or is gone again.
 * Making one can take a while on a network drive, and the page it is for may go meanwhile.
 */
const exportsStarting = new Map<{ abandoned: boolean }, Promise<unknown>>()

/** Files being closed, renamed or removed right now. Quitting waits for them. */
const exportsEnding = new Set<Promise<void>>()

/** What startExport throws when the saves were abandoned while its file was being made. */
export class ExportAbandonedError extends Error {
  constructor() {
    super('The save was abandoned before its file was made.')
    this.name = 'ExportAbandonedError'
  }
}

/** How many files are being written right now, or are being made to be written. */
export function exportsOpenCount(): number {
  let starting = 0
  for (const entry of exportsStarting.keys()) if (!entry.abandoned) starting++
  return exportsOpen.size + starting
}

/** Whether any file is still being made or written, or being closed, renamed or removed. */
export function exportsBusy(): boolean {
  return exportsOpen.size > 0 || exportsStarting.size > 0 || exportsEnding.size > 0
}

/**
 * Opens a file that will be called `path` once it is complete. Gives the number it is written and
 * ended by. Throws ExportAbandonedError if abandonExports was called while the file was being made:
 * the file is removed again then, as those that were open were, and nothing is left open for a
 * page that is gone.
 */
export function startExport(path: string): Promise<number> {
  const entry = { abandoned: false }
  const started = openExport(path, entry)
  const settled = started.then(
    () => undefined,
    () => undefined
  )
  exportsStarting.set(entry, settled)
  void settled.then(() => exportsStarting.delete(entry))
  return started
}

async function openExport(path: string, entry: { abandoned: boolean }): Promise<number> {
  const partPath = partName(path)
  // Listed before it is made, so that there is no moment when it is there and not on the list.
  listUnfinished(partPath, path)
  let file: FileHandle
  try {
    // Where it replaces a file, the rows are its owner's alone to read until it gets that file's
    // permissions, once it is complete: that file may be one that not everybody may read.
    const replaces = await stat(path).then(
      () => true,
      () => false
    )
    file = await open(partPath, 'wx', replaces ? 0o600 : 0o666)
  } catch (error) {
    unlistUnfinished(partPath)
    throw error
  }
  const id = nextExportId++
  exportsOpen.set(id, { path, partPath, file, written: 0 })
  if (entry.abandoned) {
    // Its page went while the file was being made, and nothing will write it or end it now.
    await endExport(id, false).catch(() => undefined)
    throw new ExportAbandonedError()
  }
  // Open now, and counted as such: not also as one being made.
  exportsStarting.delete(entry)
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
    if (keep) await finishFile(open.partPath, open.path)
  } catch (error) {
    await endPart(open.partPath).catch(() => {})
    throw error
  }
  // Finished, it is gone already, or something held it too long for that and is given a moment more.
  await endPart(open.partPath).catch(() => {})
}

/**
 * How long abandoning the saves waits for a file that is still being made. On a network drive
 * that does not answer that can take very long, and quitting waits for the abandoning: a file
 * made after this is still removed once it is, or at the next start if the app is gone by then.
 */
export const ABANDON_START_WAIT_MS = 1000

/**
 * Throws away every file that is still being written, and every file being made
 * for a save that has just begun, once it is made, and waits for those that were
 * already being ended. A file still being made is waited for only a moment (see
 * ABANDON_START_WAIT_MS). Saves started after the call are not touched. Never rejects.
 */
export async function abandonExports(): Promise<void> {
  const starting = [...exportsStarting]
  for (const [entry] of starting) entry.abandoned = true
  const ending = [...exportsOpen.keys()].map((id) => endExport(id, false))
  await Promise.allSettled([...ending, settledWithin(starting.map(([, settled]) => settled), ABANDON_START_WAIT_MS)])
  await Promise.allSettled([...exportsEnding])
}

/**
 * For quitting: abandons the saves as abandonExports does, but waits no longer than `limitMs`,
 * as savesEnded does for scripts. On a network drive that has stopped answering, closing or
 * removing a file can take for ever. What is not removed by then is on the list for the next start.
 */
export function exportsAbandoned(limitMs = SAVE_WAIT_LIMIT_MS): Promise<void> {
  return settledWithin([abandonExports()], limitMs)
}

/** Resolves once all of `waits` have settled, or after `ms`, whichever comes first. */
function settledWithin(waits: Promise<unknown>[], ms: number): Promise<void> {
  if (waits.length === 0) return Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  return Promise.race([Promise.allSettled(waits).then(() => undefined), late]).finally(() => clearTimeout(timer))
}

// --- Parquet files: the engine writes them, and they are removed here if it does not live to finish ---

/** How long a file that is still held gets before removing it is tried once more. */
export const REMOVE_RETRY_MS = 250

/**
 * Removes an unfinished file. On Windows a file whose writer has only just
 * ended can still be held for a moment, so one that is busy is tried a second time.
 * Rejects if the file may still be there, as on a drive that is away: it is to stay on the list then.
 */
export async function removePart(
  part: string,
  remove: (path: string) => Promise<void> = removeFile,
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
  listUnfinished(part, path)
  return part
}

/**
 * The engine has finished with the file, one way or the other: it is no longer this process's to
 * remove. If it is still there, as when another program holds it, or its folder cannot be reached,
 * the engine could not remove it either, and it stays on the list for the next start. Never rejects.
 */
export async function enginePartDone(part: string): Promise<void> {
  engineParts.delete(part)
  if (existsSync(wholeName(part))) return endPart(part).catch(() => {})
  await stat(dirname(part)).then(
    () => {
      if (!existsSync(part)) unlistUnfinished(part)
    },
    () => {}
  )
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
  partsRemoved = Promise.allSettled([partsRemoved, ...parts.map((part) => endPart(part))]).then(() => {
    removals--
  })
  return partsRemoved
}

/** How long quitting waits for the engine's unfinished files to be removed. The next start removes what is left. */
export const PARTS_WAIT_LIMIT_MS = 5000

/** Resolves when every removal that was started has ended, or after `limitMs`, whichever comes first. */
export function enginePartsRemoved(limitMs = PARTS_WAIT_LIMIT_MS): Promise<void> {
  return settledWithin([partsRemoved], limitMs)
}

/** Whether unfinished Parquet files are being removed right now. Quitting waits for that. */
export function removingEngineParts(): boolean {
  return removals > 0
}
