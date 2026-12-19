/** Reading and writing script files, keeping each file in the encoding it came in. */
import { open, readFile, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import type { TextEncoding, TextFile } from '../shared/protocol'

/** A script larger than this is not opened: the editor is not made for it. */
export const MAX_TEXT_FILE_BYTES = 64 * 1024 * 1024

const ENCODINGS: readonly TextEncoding[] = ['utf8', 'utf8bom', 'utf16le', 'utf16be']

export function isTextEncoding(value: unknown): value is TextEncoding {
  return ENCODINGS.includes(value as TextEncoding)
}

/**
 * Turns a file's bytes into text. The mark at the start of the file decides
 * the encoding; without one it is UTF-8, and bytes that are not UTF-8 are read
 * as Windows-1252, the usual encoding of old script files. Throws for a file
 * that is not text.
 */
export function decodeText(bytes: Uint8Array): TextFile {
  const starts = (...mark: number[]): boolean => mark.every((byte, index) => bytes[index] === byte)
  // Read strictly: a byte that does not fit would otherwise be replaced, and the next save would write the replacement.
  const marked = (label: string, encoding: TextEncoding, name: string): TextFile => {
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

export async function readTextFile(path: string): Promise<TextFile> {
  const { size } = await stat(path)
  if (size > MAX_TEXT_FILE_BYTES) {
    throw new Error(`The file is ${Math.round(size / (1024 * 1024))} MB, which is too large to open in the editor.`)
  }
  return decodeText(await readFile(path))
}

/**
 * Writes the text to the file. A file that is there already is written in
 * place, so it stays the same file: its owner, permissions, links and
 * attributes are untouched, and it needs no room in its folder for a second
 * file. (If the app is stopped half-way, the text is still in the query window
 * the next time the app starts.)
 */
export async function writeTextFile(path: string, text: string, encoding: TextEncoding): Promise<void> {
  const bytes = encodeText(text, encoding)
  let file: FileHandle
  try {
    file = await open(path, 'r+')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') file = await open(path, 'wx')
    else if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      throw new Error('The file is read-only, or you do not have permission to change it.')
    } else throw error
  }
  try {
    await file.write(bytes, 0, bytes.length, 0)
    await file.truncate(bytes.length)
    await file.sync()
  } finally {
    await file.close()
  }
}
