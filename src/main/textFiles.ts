/** Reading and writing script files, keeping each file in the encoding it came in. */
import { constants } from 'node:fs'
import { open, stat, unlink } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { FileHandle } from 'node:fs/promises'
import { sameStamp } from '../shared/protocol'
import type { FileStamp, TextEncoding, TextFile, WriteOutcome } from '../shared/protocol'
import { followLinks } from './paths'

/** A script larger than this is not opened: the editor is not made for it. */
export const MAX_TEXT_FILE_BYTES = 64 * 1024 * 1024

const ENCODINGS: readonly TextEncoding[] = ['utf8', 'utf8bom', 'utf16le', 'utf16be']

export function isTextEncoding(value: unknown): value is TextEncoding {
  return ENCODINGS.includes(value as TextEncoding)
}

/** What a file's bytes say, without what only the file itself can tell. */
export type DecodedText = Omit<TextFile, 'stamp'>

/**
 * Turns a file's bytes into text. The mark at the start of the file decides
 * the encoding; without one it is UTF-8, and bytes that are not UTF-8 are read
 * as Windows-1252, the usual encoding of old script files. Throws for a file
 * that is not text.
 */
export function decodeText(bytes: Uint8Array): DecodedText {
  const starts = (...mark: number[]): boolean => mark.every((byte, index) => bytes[index] === byte)
  // Read strictly: a byte that does not fit would otherwise be replaced, and the next save would write the replacement.
  const marked = (label: string, encoding: TextEncoding, name: string): DecodedText => {
    let text: string
    try {
      text = new TextDecoder(label, { fatal: true }).decode(bytes)
    } catch {
      throw new Error(`The file is marked as ${name} but holds bytes that are not valid ${name}.`)
    }
    if (text.includes('\u0000')) throw new Error('This does not look like a text file.')
    return { text, encoding, converted: false }
  }
  if (starts(0xff, 0xfe, 0x00, 0x00) || starts(0x00, 0x00, 0xfe, 0xff)) throw new Error('UTF-32 files are not supported.')
  if (starts(0xef, 0xbb, 0xbf)) return marked('utf-8', 'utf8bom', 'UTF-8')
  if (starts(0xff, 0xfe)) return marked('utf-16le', 'utf16le', 'UTF-16')
  if (starts(0xfe, 0xff)) return marked('utf-16be', 'utf16be', 'UTF-16')
  if (bytes.includes(0)) throw new Error('This does not look like a text file.')
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf8', converted: false }
  } catch {
    return { text: new TextDecoder('windows-1252').decode(bytes), encoding: 'utf8', converted: true }
  }
}

/** Text as the bytes of a file in `encoding`, with the mark at the start where the encoding has one. */
export function encodeText(text: string, encoding: TextEncoding): Buffer {
  if (encoding === 'utf8') return Buffer.from(text, 'utf8')
  if (encoding === 'utf8bom') return Buffer.from('\uFEFF' + text, 'utf8')
  const bytes = Buffer.from('\uFEFF' + text, 'utf16le')
  return encoding === 'utf16be' ? bytes.swap16() : bytes
}

/**
 * Where the text has half of a character pair on its own, or -1. Such a half
 * has no bytes of its own: UTF-8 would get a replacement character in its
 * place, and UTF-16 a file that is refused when it is opened again.
 */
export function brokenCharacterAt(text: string): number {
  // Read by whole characters: a pair counts as one, so only a half on its own is found.
  return text.search(/[\uD800-\uDFFF]/u)
}

/** A value that came from the page is a stamp only if it has both numbers. */
export function isFileStamp(value: unknown): value is FileStamp {
  const stamp = value as Partial<FileStamp> | null
  return typeof stamp === 'object' && stamp !== null && Number.isFinite(stamp.mtimeMs) && Number.isFinite(stamp.size)
}

/** How the file looks now, or null if it is not there or cannot be looked at. */
export async function fileStamp(path: string): Promise<FileStamp | null> {
  try {
    const { mtimeMs, size } = await stat(path)
    return { mtimeMs, size }
  } catch {
    return null
  }
}

/** Whether nothing is found at a path, which is so too where the drive it is on cannot be reached. */
export const fileIsMissing = (path: string): Promise<boolean> =>
  stat(path).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
  )

/** Whether a file is gone: only if its folder can be seen and the file is not in it. */
export const fileIsGone = async (path: string): Promise<boolean> => (await fileIsMissing(path)) && !(await fileIsMissing(dirname(path)))

const NO_FOLDER = 'The folder it was in is no longer there, or its drive cannot be reached.'

/** Why a file could not be read, in plain words where it is not there or may not be read. Any other error as it is. */
async function plainReadProblem(error: unknown, path: string): Promise<unknown> {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOENT') return new Error((await fileIsMissing(dirname(path))) ? NO_FOLDER : 'The file is no longer there.')
  if (code === 'EBUSY') return new Error('The file is open in another program, which does not let it be read.')
  if (code === 'EACCES' || code === 'EPERM') return new Error('You do not have permission to read the file.')
  return error
}

/** Says a file is too large for the editor, given its size in bytes or, unknown, the least it is. */
function tooLarge(size: number | null): Error {
  return size === null
    ? new Error(`The file is more than ${MAX_TEXT_FILE_BYTES / (1024 * 1024)} MB, which is too large to open in the editor.`)
    : new Error(`The file is ${Math.round(size / (1024 * 1024))} MB, which is too large to open in the editor.`)
}

const NOT_A_FILE = 'This is not a file that can be opened as a script.'

/**
 * Reads from where the open file is now to its end, or until there is more
 * than MAX_TEXT_FILE_BYTES of it. The size the file was found to have is only
 * where to start: a file that grows while it is read is not let past the
 * limit, nor is one that says it has no size and has no end, as a pipe may.
 */
async function readUpToLimit(file: FileHandle, size: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  // One byte more than the limit is enough to know a file is over it.
  for (let room = MAX_TEXT_FILE_BYTES + 1; room > 0; room = MAX_TEXT_FILE_BYTES + 1 - total) {
    const chunk = Buffer.allocUnsafe(Math.min(room, Math.max(size + 1 - total, 64 * 1024)))
    // From where the file is, not from an offset: a pipe has none.
    const { bytesRead } = await file.read(chunk, 0, chunk.length, null)
    if (bytesRead === 0) break
    chunks.push(chunk.subarray(0, bytesRead))
    total += bytesRead
  }
  if (total > MAX_TEXT_FILE_BYTES) throw tooLarge(null)
  return Buffer.concat(chunks, total)
}

export async function readTextFile(path: string): Promise<TextFile> {
  try {
    return await readScript(path)
  } catch (error) {
    throw await plainReadProblem(error, path)
  }
}

async function readScript(path: string): Promise<TextFile> {
  // A device or a pipe says it has no size and never ends, and opening a pipe waits for whoever
  // writes to it, which may be nobody. A name ending in .sql can be a link to either, as in a
  // folder unpacked from someone else's archive, so only a file that is a file is opened at all.
  if (!(await stat(path)).isFile()) throw new Error(NOT_A_FILE)
  // Opened without waiting, where the system can, in case the path has been made a pipe since.
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  let read: TextFile
  try {
    // Looked at before it is read, and asked of the open file, so that it is the file that is read
    // that is described: a file that changes meanwhile then counts as changed, not as read.
    const info = await file.stat()
    if (!info.isFile()) throw new Error(NOT_A_FILE)
    const { mtimeMs, size } = info
    if (size > MAX_TEXT_FILE_BYTES) throw tooLarge(size)
    read = { ...decodeText(await readUpToLimit(file, size)), stamp: { mtimeMs, size } }
  } finally {
    await file.close()
  }
  // Whoever reads the file knows it as it is now, whatever a failed write of ours left of it.
  halfWritten.delete(resolve(path))
  return read
}

/**
 * Writes all of the bytes, from the start of the file or from `at` bytes into
 * it. One call to write may take only some of them.
 */
export async function writeAll(file: Pick<FileHandle, 'write'>, bytes: Uint8Array, at = 0): Promise<void> {
  for (let done = 0; done < bytes.length; ) {
    const { bytesWritten } = await file.write(bytes, done, bytes.length - done, at + done)
    // Nothing taken and no reason given: trying again would go on for ever.
    if (bytesWritten <= 0) throw new Error('The file could not be written in full.')
    done += bytesWritten
  }
}

/**
 * Says that a write failed part-way and that the file could not be put back as
 * it was either: it may hold the start of the new text and the rest of the old,
 * and the query window has the only whole copy of the text. The message is the
 * write's own. `stamp` is how the file looks now, or null if it cannot be looked at.
 */
export class IncompleteFileError extends Error {
  readonly stamp: FileStamp | null

  constructor(cause: unknown, stamp: FileStamp | null) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'IncompleteFileError'
    this.stamp = stamp
  }
}

/** Writes back what the file held before a write that failed. True if all of it is back. */
async function restoreBytes(file: FileHandle, original: Uint8Array): Promise<boolean> {
  try {
    await writeAll(file, original)
    // The new text may have been longer than the old.
    await file.truncate(original.length)
    await file.sync()
    return true
  } catch {
    return false
  }
}

/** Removes a file, or finds that something else removed it first. Throws if it may still be there. */
export async function removeFile(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    // Not there is also the answer for a file whose folder cannot be reached, as when a USB drive
    // has been pulled out and its mount point has gone, or, on Windows, its drive letter. The file
    // is then still on the drive with what was written to it, so it is gone only if its folder is there.
    await stat(dirname(path)).catch(() => {
      throw error
    })
  }
}

/** Removes a file a failed write made. True if it is gone, also when something else removed it first. */
function removeMade(path: string): Promise<boolean> {
  return removeFile(path).then(
    () => true,
    () => false
  )
}

/** A refusal to open or change a file in plain words, for the ways there are to be refused. Any other error as it is. */
export function plainRefusal(error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException | null)?.code
  // What Windows answers for a file another program has open and lets nobody else write, as Excel does.
  if (code === 'EBUSY') return new Error('The file is open in another program, which does not let it be changed.')
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return new Error('The file is read-only, or you do not have permission to change it.')
  }
  return error
}

/**
 * Files a write of ours failed on after it had begun, by path, with how each
 * looked afterwards. Such a file holds part of the new text and looks changed,
 * but it was not another program that changed it. One that could not be looked
 * at afterwards is not among them: how our write left it is not known, so a
 * change to it cannot be told from another program's.
 */
const halfWritten = new Map<string, FileStamp>()

/**
 * Writes the text to the file. A file that is there already is written in
 * place, so it stays the same file: its owner, permissions, links and
 * attributes are untouched, and it needs no room in its folder for a second
 * file. (If the app is stopped half-way, the text is still in the query window
 * the next time the app starts.)
 *
 * With `expected`, how the file looked when the text was last read from it or
 * written to it, a file that looks different now is left alone: another
 * program has changed it, and the answer says that nothing was written. A file
 * that is gone has nothing in it to lose and is written again; where the name is
 * a link to it, it is made where the link leads, and the link stays.
 *
 * What the file held is kept while it is written. A write that fails part-way
 * puts it back, so the file is not left with the start of the new text and the
 * rest of the old; if that fails too, an IncompleteFileError says so, as it
 * does for a file larger than MAX_TEXT_FILE_BYTES, which is not kept. Either
 * way the file has been changed, by this app and nobody else. The next write
 * takes a file that still looks as the failed one left it for its own and
 * replaces it; one that has been changed again since is left alone like any
 * other. A file made by the write was not there before, and a write to it
 * that fails is put back by removing it: left behind, it would hold part of
 * the text, and the query window, which holds the only whole copy, would be
 * taken for saved and could later be refreshed from it. If it cannot be
 * removed, or its folder can no longer be reached to tell whether it was, an
 * IncompleteFileError says so.
 *
 * Text that cannot be written as it is, because it holds half of a character
 * pair, is refused, and the file is left as it was.
 */
export async function writeTextFile(
  path: string,
  text: string,
  encoding: TextEncoding,
  expected?: FileStamp
): Promise<WriteOutcome> {
  // Refused before the file is touched: saved, the text would not be what the query window shows.
  const broken = brokenCharacterAt(text)
  if (broken !== -1) {
    const line = text.slice(0, broken).split(/\r\n|\r|\n/).length
    throw new Error(`Line ${line} holds half of a character that takes two parts, which cannot be saved. Remove it and save again.`)
  }
  const bytes = encodeText(text, encoding)
  let file: FileHandle
  let existing = true
  /** The file this write makes, if it makes one. */
  let made = path
  try {
    file = await open(path, 'r+')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw plainRefusal(error)
    // Asked to make a file under the name of a link, the system says the name is taken.
    made = followLinks(path)
    file = await open(made, 'wx').catch(async (reason: NodeJS.ErrnoException) => {
      throw reason.code === 'ENOENT' && (await fileIsMissing(dirname(made))) ? new Error(NO_FOLDER) : reason
    })
    existing = false
  }
  const key = resolve(path)
  let stamp: FileStamp
  let begun = false
  let putBack = true
  try {
    try {
      // A file made just now by the open above is nobody else's.
      const now = existing ? await file.stat() : null
      if (expected && now) {
        if (!sameStamp(expected, now)) {
          // Unless it is what our own failed write left.
          const own = halfWritten.get(key)
          if (!own || !sameStamp(own, now)) return { written: false }
        }
      }
      // Read through the same open file, so it is the file that is written that is kept. Not one larger
      // than a query window opens, which Save As may write over: Node reads no file past 2 GiB into
      // memory at all, and reading one that size would double what every save of it moves.
      const original = now && now.size <= MAX_TEXT_FILE_BYTES ? await file.readFile() : null
      begun = true
      try {
        await writeAll(file, bytes)
        await file.truncate(bytes.length)
        await file.sync()
      } catch (error) {
        // An existing file whose bytes were not kept cannot be put back. One made by this
        // write is not put back here either: it is removed once it is closed, below, and
        // whether that removed it decides.
        putBack = original ? await restoreBytes(file, original) : false
        throw error
      }
      // Asked of the open file, so it is this write that is described and no later one.
      const { mtimeMs, size } = await file.stat()
      stamp = { mtimeMs, size }
    } finally {
      await file.close()
    }
  } catch (error) {
    // The file has been written to, if only to put it back. How it looks is noted before the
    // error goes on, so that saving again is not answered as if another program had been at the
    // file. A file that cannot be looked at now, as on a share that has dropped, may not have
    // been written to at all: the next save asks about it if it looks changed by then.
    if (begun) {
      // A file this write made is put back as it was, which is not there at all. It is removed
      // only now that it is closed, as Windows may not remove a file that is still open. It is
      // taken for ours, as the open that made it would have failed had the file been there. Another
      // save to the same path in the moment since, as Save As from a second window, could have
      // written to it too, and what that save wrote would go with it; two saves of one missing file
      // at once are not looked for.
      if (!existing) putBack = await removeMade(made)
      const left = await fileStamp(path)
      if (left) halfWritten.set(key, left)
      else halfWritten.delete(key)
      if (!putBack) throw new IncompleteFileError(error, left)
    }
    throw error
  }
  halfWritten.delete(key)
  // Some file systems, FAT and some network shares among them, set or round the time
  // only when the file is closed. The file is then known by how it looks afterwards,
  // or every later save would take it for changed. A different size is not that:
  // someone else has written to it already, and the next save must find that out.
  const closed = await fileStamp(path)
  return { written: true, stamp: closed && closed.size === stamp.size ? closed : stamp }
}

/**
 * Saves as writeTextFile does, but answers a write that has left the file
 * incomplete with what became of it rather than with an error. An error that
 * goes to the page arrives as its message alone, and the page has to know that
 * its query window now holds the only whole copy of the text.
 */
export async function saveTextFile(
  path: string,
  text: string,
  encoding: TextEncoding,
  expected?: FileStamp
): Promise<WriteOutcome> {
  try {
    return await writeTextFile(path, text, encoding, expected)
  } catch (error) {
    if (!(error instanceof IncompleteFileError)) throw error
    return { written: false, incomplete: error.message, ...(error.stamp ? { stamp: error.stamp } : {}) }
  }
}

/**
 * What the question before a query window with changes closes says under it. After a save
 * that left the file incomplete, not saving leaves it so, and that is said. So is that the file
 * is `gone` or was `emptied`: the user may have changed nothing, and is asked because the text is nowhere else.
 */
export function confirmSaveDetail(incomplete: boolean, gone = false, emptied = false): string {
  if (gone) {
    return 'The file was deleted, moved or renamed outside Query Workshop. Save writes it again. If you do not save, the text in this query window is lost.'
  }
  if (emptied) {
    return 'The file was emptied outside Query Workshop. If you do not save, the text in this query window is lost.'
  }
  return incomplete
    ? 'An earlier save failed part-way, and the file may now hold only part of the text. If you do not save, the file stays that way and your changes are lost.'
    : 'Your changes will be lost if you do not save them.'
}

/**
 * The question before a save writes over a file that has changed since it was opened or last
 * saved here. The other way out is to take what the file holds now, and what each does with the
 * text it does away with is said. After a save of this app's that did not finish, as when the app
 * was stopped in the middle of it, that save may be the change: it is said, rather than blaming
 * another program, and that the text in the query window may be the only whole copy.
 */
export function overwriteQuestion(name: string, unfinished: boolean): { message: string; detail: string } {
  const reload = 'Reload from Disk replaces the text in the query window with what the file holds, and Undo brings the text back.'
  return unfinished
    ? {
        message: `${name} has changed since it was last saved here.`,
        detail:
          'The last save of this file did not finish, and the file may hold only part of the text. Another program may also have ' +
          'changed it since.\n\nOverwrite replaces the file with the text in the query window. ' +
          `${reload} The file may be incomplete, so look at it before you go on with it.`
      }
    : {
        message: `${name} was changed outside Query Workshop.`,
        detail:
          'Another program has changed the file since it was opened or last saved here.\n\nOverwrite replaces those changes ' +
          `with the text in the query window. ${reload}`
      }
}

/** Where the page keeps what it stores, as an Electron session does. */
export interface PageStorage {
  /** Sends what the page has stored to disk now, rather than when the browser gets round to it. */
  flushStorageData(): void
}

/** Saves the page asked for that have not ended yet. */
const savesUnderWay = new Set<Promise<WriteOutcome>>()
/** Set once quitting waits for the saves under way: from then on no save is started. */
let savesClosed = false

/**
 * Saves a file for the page, once what the page has stored has been sent to disk. Before it asks
 * for the write, the page notes that the save is under way, so that the next launch knows the file
 * may hold only part of the text if the app is stopped part-way. The browser puts what a page
 * stores on disk only some seconds later, and later still in a busy session, which is long enough
 * for a save on a slow drive to be stopped before the note is there.
 */
export function saveForPage(
  storage: PageStorage,
  path: string,
  text: string,
  encoding: TextEncoding,
  expected?: FileStamp
): Promise<WriteOutcome> {
  storage.flushStorageData()
  // The page saves a window's files one after another, and asks for the next save only once the
  // one before has ended: a wait for the saves under way could end in that moment, and the quit go
  // on while the next one writes. Once the quit waits, a save is refused, and the file is left as
  // the save before wrote it, whole. The window's text was kept before the page asked, and the
  // note that the save is under way has just been sent to disk, so the next launch keeps that text.
  if (savesClosed) return Promise.reject(new Error('Query Workshop is closing.'))
  const saving = saveTextFile(path, text, encoding, expected)
  // A file is written in place, so a save the app ends in the middle of leaves the start of the
  // new text and the rest of the old. Quitting waits for it (see savesEnded).
  savesUnderWay.add(saving)
  const done = (): void => void savesUnderWay.delete(saving)
  saving.then(done, done)
  return saving
}

/** True while a save the page asked for is under way. */
export function savesBusy(): boolean {
  return savesUnderWay.size > 0
}

/**
 * How long quitting waits for the saves under way. A save to a network drive that has stopped
 * answering can hang for minutes; past this the app ends anyway, and the next launch knows from
 * the page's note that the save did not finish.
 */
export const SAVE_WAIT_LIMIT_MS = 30_000

/**
 * For quitting: refuses every save the page asks for from now on, and resolves once none of
 * those under way is, or after `limitMs`, whichever comes first. Never rejects.
 */
export async function savesEnded(limitMs = SAVE_WAIT_LIMIT_MS): Promise<void> {
  savesClosed = true
  if (savesUnderWay.size === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, limitMs)
  })
  await Promise.race([Promise.allSettled([...savesUnderWay]), late]).finally(() => clearTimeout(timer))
}
