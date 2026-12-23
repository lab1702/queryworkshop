// Reading and writing script files: their encodings, what is refused, and files another program has changed.
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { open } from 'node:fs/promises'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import {
  brokenCharacterAt,
  decodeText,
  encodeText,
  fileStamp,
  MAX_TEXT_FILE_BYTES,
  overwriteQuestion,
  readTextFile,
  saveForPage,
  writeAll,
  writeTextFile
} from '../src/main/textFiles'
import { isFileStamp } from '../src/shared/protocol'
import type { FileStamp, TextEncoding } from '../src/shared/protocol'
import { handlePrototype } from './helpers/fileHandles'

const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-text-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const text = 'select \'åäö €\' as name;\r\n-- 鴨\n'

describe('decodeText and encodeText', () => {
  it('reads plain UTF-8', () => {
    expect(decodeText(Buffer.from(text, 'utf8'))).toEqual({ text, encoding: 'utf8', converted: false })
    expect(decodeText(new Uint8Array())).toEqual({ text: '', encoding: 'utf8', converted: false })
  })

  it.each<TextEncoding>(['utf8', 'utf8bom', 'utf16le', 'utf16be'])('gives back the same bytes for %s', (encoding) => {
    const bytes = encodeText(text, encoding)
    const decoded = decodeText(bytes)
    expect(decoded).toEqual({ text, encoding, converted: false })
    expect(encodeText(decoded.text, decoded.encoding).equals(bytes)).toBe(true)
  })

  it('writes the mark at the start only where the encoding has one', () => {
    expect([...encodeText('a', 'utf8')]).toEqual([0x61])
    expect([...encodeText('a', 'utf8bom')]).toEqual([0xef, 0xbb, 0xbf, 0x61])
    expect([...encodeText('a', 'utf16le')]).toEqual([0xff, 0xfe, 0x61, 0x00])
    expect([...encodeText('a', 'utf16be')]).toEqual([0xfe, 0xff, 0x00, 0x61])
  })

  it('reads a file that is not UTF-8 as Windows-1252 and says it was converted', () => {
    // "café – €" in Windows-1252.
    const bytes = Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x96, 0x20, 0x80])
    expect(decodeText(bytes)).toEqual({ text: 'café – €', encoding: 'utf8', converted: true })
  })

  it('refuses a marked file with bytes that do not fit, rather than replacing them', () => {
    expect(() => decodeText(Uint8Array.from([0xef, 0xbb, 0xbf, 0x61, 0xe9, 0x62]))).toThrow('not valid UTF-8')
    // An odd byte at the end, and half of a pair on its own.
    expect(() => decodeText(Uint8Array.from([0xff, 0xfe, 0x61, 0x00, 0x62]))).toThrow('not valid UTF-16')
    expect(() => decodeText(Uint8Array.from([0xff, 0xfe, 0x00, 0xd8, 0x61, 0x00]))).toThrow('not valid UTF-16')
  })

  it('refuses UTF-32, which starts like UTF-16', () => {
    expect(() => decodeText(Uint8Array.from([0xff, 0xfe, 0x00, 0x00, 0x61, 0x00, 0x00, 0x00]))).toThrow('UTF-32')
    expect(() => decodeText(Uint8Array.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x61]))).toThrow('UTF-32')
  })

  it('refuses a file that is not text', () => {
    expect(() => decodeText(Uint8Array.from([0xff, 0xfe, 0x61, 0x00, 0x00, 0x00]))).toThrow('does not look like a text file')
    expect(() => decodeText(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]))).toThrow('does not look like a text file')
  })
})

describe('readTextFile and writeTextFile', () => {
  it('writes a new file and reads it back', async () => {
    const path = join(dir, 'new.sql')
    await writeTextFile(path, text, 'utf16le')
    expect(await readTextFile(path)).toMatchObject({ text, encoding: 'utf16le', converted: false })
  })

  it('replaces the contents of an existing file, longer or shorter, and makes no other file', async () => {
    const path = join(dir, 'replace.sql')
    writeFileSync(path, 'old and rather long')
    const before = readdirSync(dir).length
    await writeTextFile(path, 'new', 'utf8')
    expect(readFileSync(path, 'utf8')).toBe('new')
    await writeTextFile(path, 'longer than it was before', 'utf8')
    expect(readFileSync(path, 'utf8')).toBe('longer than it was before')
    expect(readdirSync(dir)).toHaveLength(before)
  })

  it('writes to the file itself, so another name for the same file sees the change', async () => {
    const path = join(dir, 'linked.sql')
    const other = join(dir, 'linked-too.sql')
    writeFileSync(path, 'one')
    linkSync(path, other)
    await writeTextFile(path, 'two', 'utf8')
    expect(readFileSync(other, 'utf8')).toBe('two')
  })

  it('refuses a read-only file and leaves it as it was', async () => {
    const path = join(dir, 'locked.sql')
    writeFileSync(path, 'keep')
    chmodSync(path, 0o444)
    await expect(writeTextFile(path, 'changed', 'utf8')).rejects.toThrow('read-only')
    expect(readFileSync(path, 'utf8')).toBe('keep')
    chmodSync(path, 0o666)
  })

  it('fails without leaving a file when the folder is not there', async () => {
    await expect(writeTextFile(join(dir, 'missing', 'a.sql'), 'x', 'utf8')).rejects.toThrow()
    await expect(readTextFile(join(dir, 'nothing.sql'))).rejects.toThrow()
  })

  it('says in plain words that a file or its folder is not there', async () => {
    const away = 'The folder it was in is no longer there, or its drive cannot be reached.'
    await expect(readTextFile(join(dir, 'nothing.sql'))).rejects.toThrow(/^The file is no longer there\.$/)
    await expect(readTextFile(join(dir, 'missing', 'a.sql'))).rejects.toThrow(away)
    await expect(writeTextFile(join(dir, 'missing', 'a.sql'), 'x', 'utf8')).rejects.toThrow(away)
  })

  it('refuses a file that is too large for the editor, before any of it is read', async () => {
    const path = join(dir, 'huge.sql')
    writeFileSync(path, 'select 1;')
    // Only the length is set; nothing this long is written or read.
    truncateSync(path, MAX_TEXT_FILE_BYTES + 1)
    await expect(readTextFile(path)).rejects.toThrow('The file is 64 MB, which is too large to open in the editor.')
    rmSync(path)
  })

  it('finds half of a character pair, and not a whole pair', () => {
    expect(brokenCharacterAt('select \'😀 鴨\';')).toBe(-1)
    expect(brokenCharacterAt('')).toBe(-1)
    expect(brokenCharacterAt('ab\ud83d')).toBe(2)
    expect(brokenCharacterAt('\ude00ab')).toBe(0)
    // The second half first: neither is part of a pair.
    expect(brokenCharacterAt('a\ude00\ud83db')).toBe(1)
  })

  it.each<TextEncoding>(['utf8', 'utf8bom', 'utf16le', 'utf16be'])(
    'does not save half of a character pair as %s, and leaves the file as it was',
    async (encoding) => {
      const path = join(dir, `broken-${encoding}.sql`)
      await writeTextFile(path, 'select 1;', encoding)
      const before = readFileSync(path)
      await expect(writeTextFile(path, "select 1;\r\nselect 'a\ud83db';", encoding)).rejects.toThrow('Line 2 holds half of a character')
      expect(readFileSync(path).equals(before)).toBe(true)
      // A file that is not there yet is not made either.
      const fresh = join(dir, `broken-new-${encoding}.sql`)
      await expect(writeTextFile(fresh, '\ude00', encoding)).rejects.toThrow('Line 1')
      expect(existsSync(fresh)).toBe(false)
      // Whole pairs are saved and read back as they are.
      await writeTextFile(path, "select '😀';", encoding)
      expect((await readTextFile(path)).text).toBe("select '😀';")
    }
  )
})

describe('a script that is not a file', () => {
  const windows = process.platform === 'win32'
  const NOT_A_FILE = 'This is not a file that can be opened as a script.'

  it('refuses a folder whose name ends in .sql', async () => {
    const path = join(dir, 'folder.sql')
    mkdirSync(path)
    await expect(readTextFile(path)).rejects.toThrow(NOT_A_FILE)
  })

  it('refuses a device, which says it has no size and never ends', async () => {
    await expect(readTextFile(windows ? '\\\\.\\NUL' : '/dev/zero')).rejects.toThrow(NOT_A_FILE)
  })

  it.skipIf(windows)('refuses a link named .sql that leads to a device', async () => {
    const path = join(dir, 'report.sql')
    symlinkSync('/dev/urandom', path)
    await expect(readTextFile(path)).rejects.toThrow(NOT_A_FILE)
  })

  it.skipIf(windows)('refuses a pipe at once, without waiting for something to write to it', async () => {
    const path = join(dir, 'pipe.sql')
    execFileSync('mkfifo', [path])
    await expect(readTextFile(path)).rejects.toThrow(NOT_A_FILE)
  })

  // Asked by its name, Windows says a named pipe is a file of no size. Asked of the open pipe, it does not.
  it.skipIf(!windows)('refuses a named pipe that never ends, though its name says it is a file', async () => {
    const path = `\\\\.\\pipe\\queryworkshop-text-${process.pid}.sql`
    const sockets = new Set<Socket>()
    const chunk = Buffer.alloc(1024 * 1024, 'select 1;\n')
    const server = createServer((socket) => {
      sockets.add(socket)
      socket.on('error', () => undefined)
      const pour = (): void => {
        while (!socket.destroyed && socket.write(chunk));
      }
      socket.on('drain', pour)
      pour()
    })
    await new Promise<void>((resolve) => server.listen(path, resolve))
    try {
      await expect(readTextFile(path)).rejects.toThrow(NOT_A_FILE)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }, 60_000)
})

describe('a script that grows while it is read', () => {
  afterEach(() => void vi.restoreAllMocks())

  it('is refused once more than the limit has been read, whatever size it had when it was looked at', async () => {
    const path = join(dir, 'growing.sql')
    writeFileSync(path, 'select 1;')
    const prototype = await handlePrototype(path)
    const real = prototype.stat
    // Another program makes the file larger than the limit just after it has been looked at.
    vi.spyOn(prototype, 'stat').mockImplementation(async function (this: unknown, ...args: unknown[]) {
      const info = await real.apply(this, args)
      truncateSync(path, MAX_TEXT_FILE_BYTES + 1)
      return info
    })
    await expect(readTextFile(path)).rejects.toThrow('The file is more than 64 MB, which is too large to open in the editor.')
    rmSync(path)
  })

  it('still reads a file that is exactly at the limit, and says how it looked', async () => {
    const path = join(dir, 'limit.sql')
    writeFileSync(path, 'select 1;')
    truncateSync(path, MAX_TEXT_FILE_BYTES)
    // Zero bytes are not text, so it is decoding that refuses it, after all of it has been read.
    await expect(readTextFile(path)).rejects.toThrow('This does not look like a text file.')
    writeFileSync(path, Buffer.alloc(MAX_TEXT_FILE_BYTES, ' '))
    const file = await readTextFile(path)
    expect(file.text.length).toBe(MAX_TEXT_FILE_BYTES)
    expect(file.stamp.size).toBe(MAX_TEXT_FILE_BYTES)
    rmSync(path)
  })
})

describe('a file changed by another program', () => {
  const onDisk = (path: string): FileStamp => {
    const { mtimeMs, size } = statSync(path)
    return { mtimeMs, size }
  }

  it('says how the file looked when it was read, and how it looks once written', async () => {
    const path = join(dir, 'stamped.sql')
    writeFileSync(path, 'select 1;')
    const read = await readTextFile(path)
    expect(read.stamp).toEqual(onDisk(path))
    expect(await fileStamp(path)).toEqual(read.stamp)

    const outcome = await writeTextFile(path, 'select 1; select 2;', 'utf8', read.stamp)
    expect(outcome).toEqual({ written: true, stamp: onDisk(path) })
    // The stamp of one save is what the next one expects.
    const again = await writeTextFile(path, 'select 3;', 'utf8', (outcome as { stamp: FileStamp }).stamp)
    expect(again).toEqual({ written: true, stamp: onDisk(path) })
    expect(readFileSync(path, 'utf8')).toBe('select 3;')
  })

  it('writes nothing over a file that has changed since, and says so', async () => {
    const path = join(dir, 'changed.sql')
    writeFileSync(path, 'select 1;')
    const { stamp } = await readTextFile(path)
    writeFileSync(path, 'select 1; -- theirs')
    expect(await writeTextFile(path, 'mine', 'utf8', stamp)).toEqual({ written: false })
    expect(readFileSync(path, 'utf8')).toBe('select 1; -- theirs')
  })

  it('goes by the time of the change too, for a change that left the file the same length', async () => {
    const path = join(dir, 'same-length.sql')
    writeFileSync(path, 'select 1;')
    const { stamp } = await readTextFile(path)
    writeFileSync(path, 'select 2;')
    const later = new Date(stamp.mtimeMs + 5000)
    utimesSync(path, later, later)
    expect(await writeTextFile(path, 'mine', 'utf8', stamp)).toEqual({ written: false })
    expect(readFileSync(path, 'utf8')).toBe('select 2;')
  })

  it('refuses a file that was removed and made again', async () => {
    const path = join(dir, 'remade.sql')
    writeFileSync(path, 'select 1;')
    const { stamp } = await readTextFile(path)
    rmSync(path)
    writeFileSync(path, 'somebody else made this')
    expect(await writeTextFile(path, 'mine', 'utf8', stamp)).toEqual({ written: false })
    expect(readFileSync(path, 'utf8')).toBe('somebody else made this')
  })

  it('writes a file that is gone again: there is nothing in it to lose', async () => {
    const path = join(dir, 'gone.sql')
    writeFileSync(path, 'select 1;')
    const { stamp } = await readTextFile(path)
    rmSync(path)
    expect(await fileStamp(path)).toBeNull()
    expect(await writeTextFile(path, 'mine', 'utf8', stamp)).toEqual({ written: true, stamp: onDisk(path) })
    expect(readFileSync(path, 'utf8')).toBe('mine')
  })

  it('writes whatever the file holds when it is not told how the file should look', async () => {
    const path = join(dir, 'unconditional.sql')
    writeFileSync(path, 'theirs')
    expect(await writeTextFile(path, 'mine', 'utf8')).toEqual({ written: true, stamp: onDisk(path) })
    expect(readFileSync(path, 'utf8')).toBe('mine')
  })

  it('takes only two finite numbers for a stamp', () => {
    expect(isFileStamp({ mtimeMs: 1.5, size: 0 })).toBe(true)
    for (const value of [undefined, null, 'x', {}, { mtimeMs: 1 }, { mtimeMs: '1', size: 2 }, { mtimeMs: NaN, size: 2 }]) {
      expect(isFileStamp(value)).toBe(false)
    }
  })
})

describe('the question before a save writes over a changed file', () => {
  it("says a save of the app's own that did not finish may be the change, rather than blaming another program", () => {
    const after = overwriteQuestion('big.sql', true)
    expect(after.message).toBe('big.sql has changed since it was last saved here.')
    expect(after.detail).toMatch(/last save of this file did not finish/)
    expect(after.detail).not.toMatch(/^Another program has changed/)
    expect(overwriteQuestion('big.sql', false)).toEqual({
      message: 'big.sql was changed outside Query Workshop.',
      detail:
        'Another program has changed the file since it was opened or last saved here.\n\nOverwrite replaces those changes with the text ' +
        'in the query window. Reload from Disk replaces the text in the query window with what the file holds, and Undo brings the text back.'
    })
  })
})

describe('writeAll', () => {
  /** A file that takes at most `atMost` bytes for each call to write. */
  const fake = (atMost: number): { written: Buffer; write: Parameters<typeof writeAll>[0]['write'] } => {
    const target = { written: Buffer.alloc(0), write: undefined as unknown as Parameters<typeof writeAll>[0]['write'] }
    target.write = (async (bytes: Uint8Array, offset: number, length: number, position: number) => {
      const taken = Math.min(length, atMost)
      const grown = Buffer.alloc(Math.max(target.written.length, position + taken))
      target.written.copy(grown)
      Buffer.from(bytes).copy(grown, position, offset, offset + taken)
      target.written = grown
      return { bytesWritten: taken, buffer: bytes }
    }) as unknown as typeof target.write
    return target
  }

  it('goes on until every byte is written when a write takes only some of them', async () => {
    const file = fake(3)
    await writeAll(file, Buffer.from('select 1 as one;'))
    expect(file.written.toString()).toBe('select 1 as one;')
  })

  it('writes after what the file already holds when told how far in to begin', async () => {
    const file = fake(3)
    await writeAll(file, Buffer.from('a,b\n'))
    await writeAll(file, Buffer.from('1,2\n3,4\n'), 4)
    expect(file.written.toString()).toBe('a,b\n1,2\n3,4\n')
  })

  it('fails rather than report a file as saved when nothing more can be written', async () => {
    await expect(writeAll(fake(0), Buffer.from('select 1;'))).rejects.toThrow('could not be written in full')
  })
})

describe('a save that fails part-way', () => {
  /**
   * Saves `text` to the file with a disk that takes five bytes and is then full.
   * The file is left holding the start of the new text and the rest of the old.
   */
  const failingWrite = async (path: string, text: string, expected: FileStamp): Promise<void> => {
    const handle = await open(path, 'r')
    const prototype = Object.getPrototypeOf(handle) as { write(...args: unknown[]): Promise<{ bytesWritten: number }> }
    await handle.close()
    const real = prototype.write
    let calls = 0
    const write = vi.spyOn(prototype, 'write').mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (calls++ > 0) return Promise.reject(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))
      const [bytes, offset, , position] = args as [Uint8Array, number, number, number]
      return real.call(this, bytes, offset, 5, position)
    })
    try {
      expect(await writeTextFile(path, text, 'utf8', expected)).toMatchObject({ written: false, incomplete: expect.stringContaining('ENOSPC') })
    } finally {
      write.mockRestore()
    }
  }

  it('is not taken for another program\'s change when the file is saved again', async () => {
    const path = join(dir, 'half.sql')
    writeFileSync(path, 'select 1; -- the text as it was')
    const { stamp } = await readTextFile(path)
    await failingWrite(path, 'SELECT 2; -- new', stamp)
    expect(readFileSync(path, 'utf8')).toBe('SELECt 1; -- the text as it was')

    // The window still knows the file as it was before the failed save.
    const outcome = await writeTextFile(path, 'SELECT 2; -- new', 'utf8', stamp)
    expect(outcome.written).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe('SELECT 2; -- new')
  })

  it('leaves the file alone when it could not be looked at after the failed save and has changed since', async () => {
    const path = join(dir, 'gone-then-theirs.sql')
    const away = join(dir, 'gone-then-theirs.away')
    writeFileSync(path, 'select 1; -- the text as it was')
    const { stamp } = await readTextFile(path)
    // A share that drops: the write puts nothing in the file, and the file cannot be reached afterwards.
    const handle = await open(path, 'r')
    const prototype = Object.getPrototypeOf(handle) as { write(...args: unknown[]): Promise<{ bytesWritten: number }> }
    await handle.close()
    const write = vi.spyOn(prototype, 'write').mockImplementation(() => {
      renameSync(path, away)
      return Promise.reject(Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' }))
    })
    try {
      expect(await writeTextFile(path, 'mine', 'utf8', stamp)).toEqual({ written: false, incomplete: expect.stringContaining('EIO') })
    } finally {
      write.mockRestore()
    }
    // It comes back holding what someone else saved meanwhile.
    renameSync(away, path)
    writeFileSync(path, 'theirs, saved while the share was away')
    expect(await writeTextFile(path, 'mine', 'utf8', stamp)).toEqual({ written: false })
    expect(readFileSync(path, 'utf8')).toBe('theirs, saved while the share was away')
  })

  it('still leaves the file alone when another program has changed it since', async () => {
    const path = join(dir, 'half-then-theirs.sql')
    writeFileSync(path, 'select 1; -- the text as it was')
    const { stamp } = await readTextFile(path)
    await failingWrite(path, 'SELECT 2; -- new', stamp)
    writeFileSync(path, 'theirs, written after the failed save')
    expect(await writeTextFile(path, 'SELECT 2; -- new', 'utf8', stamp)).toEqual({ written: false })
    expect(readFileSync(path, 'utf8')).toBe('theirs, written after the failed save')
  })

  it('is forgotten once the file is saved, so a later change by another program is found', async () => {
    const path = join(dir, 'half-then-saved.sql')
    writeFileSync(path, 'select 1; -- the text as it was')
    const { stamp } = await readTextFile(path)
    await failingWrite(path, 'SELECT 2; -- new', stamp)
    const saved = await writeTextFile(path, 'SELECT 2; -- new', 'utf8', stamp)
    writeFileSync(path, 'theirs')
    expect(await writeTextFile(path, 'mine', 'utf8', (saved as { stamp: FileStamp }).stamp)).toEqual({ written: false })
    expect(await writeTextFile(path, 'mine', 'utf8', stamp)).toEqual({ written: false })
    expect(readFileSync(path, 'utf8')).toBe('theirs')
  })
})

describe('a save the page asks for', () => {
  it("has the page's note that it is under way sent to disk before the file is written to", async () => {
    const path = join(dir, 'noted.sql')
    writeFileSync(path, 'select 1;')
    const { stamp } = await readTextFile(path)
    // What the file held each time the page's storage was sent to disk.
    const flushed: string[] = []
    const storage = { flushStorageData: () => void flushed.push(readFileSync(path, 'utf8')) }
    const outcome = await saveForPage(storage, path, 'SELECT 2;', 'utf8', stamp)
    expect(outcome.written).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe('SELECT 2;')
    // Left to the browser, the note reached the disk only seconds later, or minutes in a busy
    // session: a save stopped meanwhile was taken at the next launch for one that had finished.
    expect(flushed).toEqual(['select 1;'])
  })
})
