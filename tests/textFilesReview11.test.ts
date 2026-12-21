// Reading a script that is not a plain file, or that grows while it is read: the size a file
// says it has is not trusted to keep the main process from reading without end.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_TEXT_FILE_BYTES, overwriteQuestion, readTextFile, saveForPage } from '../src/main/textFiles'

const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review11-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
afterEach(() => void vi.restoreAllMocks())

const windows = process.platform === 'win32'
const NOT_A_FILE = 'This is not a file that can be opened as a script.'

type Stat = (...args: unknown[]) => Promise<unknown>

/** What every open file's stat is, to be watched. */
async function handlePrototype(path: string): Promise<{ stat: Stat }> {
  const handle = await open(path, 'r')
  const prototype = Object.getPrototypeOf(handle) as { stat: Stat }
  await handle.close()
  return prototype
}

describe('a script that is not a file', () => {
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
    const path = `\\\\.\\pipe\\queryworkshop-review11-${process.pid}.sql`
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

describe('the question before a save writes over a changed file', () => {
  it("says a save of the app's own that did not finish may be the change, rather than blaming another program", () => {
    const after = overwriteQuestion('big.sql', true)
    expect(after.message).toBe('big.sql has changed since it was last saved here.')
    expect(after.detail).toMatch(/last save of this file did not finish/)
    expect(after.detail).not.toMatch(/^Another program has changed/)
    expect(overwriteQuestion('big.sql', false)).toEqual({
      message: 'big.sql was changed outside Query Workshop.',
      detail:
        'Another program has changed the file since it was opened or last saved here. Saving now replaces those changes with the text in the query window.'
    })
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
