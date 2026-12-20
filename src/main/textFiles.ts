/** Reading and writing script files, keeping each file in the encoding it came in. */
import { open, readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { FileHandle } from 'node:fs/promises'
import { sameStamp } from '../shared/protocol'
import type { FileStamp, TextEncoding, TextFile, WriteOutcome } from '../shared/protocol'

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

export async function readTextFile(path: string): Promise<TextFile> {
  // Looked at before it is read: a file that changes meanwhile then counts as changed, not as read.
  const { mtimeMs, size } = await stat(path)
  if (size > MAX_TEXT_FILE_BYTES) {
    throw new Error(`The file is ${Math.round(size / (1024 * 1024))} MB, which is too large to open in the editor.`)
  }
  const file = { ...decodeText(await readFile(path)), stamp: { mtimeMs, size } }
  // Whoever reads the file knows it as it is now, whatever a failed write of ours left of it.
  halfWritten.delete(resolve(path))
  return file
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
 * that is gone has nothing in it to lose and is written again.
 *
 * A write that fails part-way leaves the file changed too, by this app and
 * nobody else. The next write takes a file that still looks as the failed one
 * left it for its own and replaces it; one that has been changed again since
 * is left alone like any other.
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
  try {
    file = await open(path, 'r+')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      file = await open(path, 'wx')
      existing = false
    } else if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      throw new Error('The file is read-only, or you do not have permission to change it.')
    } else throw error
  }
  const key = resolve(path)
  let stamp: FileStamp
  let begun = false
  try {
    try {
      // A file made just now by the open above is nobody else's.
      if (expected && existing) {
        const { mtimeMs, size } = await file.stat()
        const now = { mtimeMs, size }
        if (!sameStamp(expected, now)) {
          // Unless it is what our own failed write left.
          const own = halfWritten.get(key)
          if (!own || !sameStamp(own, now)) return { written: false }
        }
      }
      begun = true
      await writeAll(file, bytes)
      await file.truncate(bytes.length)
      await file.sync()
      // Asked of the open file, so it is this write that is described and no later one.
      const { mtimeMs, size } = await file.stat()
      stamp = { mtimeMs, size }
    } finally {
      await file.close()
    }
  } catch (error) {
    // Part of the text may be in the file now. How it looks is noted before the error goes
    // on, so that saving again is not answered as if another program had been at the file.
    // A file that cannot be looked at now, as on a share that has dropped, may not have been
    // written to at all: the next save asks about it if it looks changed by then.
    if (begun) {
      const left = await fileStamp(path)
      if (left) halfWritten.set(key, left)
      else halfWritten.delete(key)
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
