// A save of a script that fails part-way: what is left in the file, and what the page is told of it.
import { existsSync, mkdirSync, readFileSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { confirmSaveDetail, IncompleteFileError, MAX_TEXT_FILE_BYTES, readTextFile, saveTextFile, writeTextFile } from '../src/main/textFiles'
import type { FileStamp } from '../src/shared/protocol'
import { full, handlePrototype } from './helpers/fileHandles'
import { temporaryFolders } from './helpers/mainFolders'

/**
 * While `held` is set, removing a file fails, as it does for one on a share that has dropped. While
 * `beaten` is set, another program removes the file just before the app does, so the app's own
 * removal finds it gone. While `lost` is set, that folder and all in it cannot be found, as when the
 * USB drive it is on has been pulled out, though what is in it is still on the drive.
 */
const files = vi.hoisted(() => ({ held: null as string | null, beaten: false, lost: null as string | null }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const { relative, resolve, isAbsolute } = await import('node:path')
  const notFound = (path: unknown, what: string): Error =>
    Object.assign(new Error(`ENOENT: no such file or directory, ${what} '${String(path)}'`), { code: 'ENOENT' })
  const inLost = (path: unknown): boolean => {
    if (!files.lost) return false
    const inside = relative(resolve(files.lost), resolve(String(path)))
    return !inside.startsWith('..') && !isAbsolute(inside)
  }
  const unlink: typeof actual.unlink = async (path) => {
    if (files.beaten) {
      await actual.unlink(path)
      return actual.unlink(path)
    }
    if (inLost(path)) throw notFound(path, 'unlink')
    if (files.held) throw Object.assign(new Error(`${files.held}: cannot remove '${String(path)}'`), { code: files.held })
    return actual.unlink(path)
  }
  const stat = (async (path: Parameters<typeof actual.stat>[0], options?: Parameters<typeof actual.stat>[1]) => {
    if (inLost(path)) throw notFound(path, 'stat')
    return actual.stat(path, options)
  }) as typeof actual.stat
  return { ...actual, unlink, stat, default: { ...actual, unlink, stat } }
})

const { dir } = temporaryFolders('failed')
afterEach(() => {
  files.held = null
  files.beaten = false
  files.lost = null
  vi.restoreAllMocks()
})

/**
 * A disk that takes `first` bytes of the first write and is then full for the next. With
 * `recovers`, it has room again after that, as when another program has let go of some.
 */
async function disk(path: string, first: number, recovers: boolean): Promise<() => void> {
  const prototype = await handlePrototype(path)
  const real = prototype.write
  let calls = 0
  const write = vi.spyOn(prototype, 'write').mockImplementation(function (this: unknown, ...args: unknown[]) {
    const call = calls++
    if (call === 1 || (call > 1 && !recovers)) return full()
    if (call > 1) return real.apply(this, args)
    const [bytes, offset, length, position] = args as [Uint8Array, number, number, number]
    return real.call(this, bytes, offset, Math.min(first, length), position)
  })
  return () => write.mockRestore()
}

/** A disk that takes `first` bytes of the first write and is full from then on. */
async function fullDisk(first: number): Promise<void> {
  const prototype = await handlePrototype()
  const real = prototype.write
  let calls = 0
  vi.spyOn(prototype, 'write').mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (calls++ > 0) return full()
    const [bytes, offset, length, position] = args as [Uint8Array, number, number, number]
    return real.call(this, bytes, offset, Math.min(first, length), position)
  })
}

describe('a save that fails part-way', () => {
  it('puts back what the file held, not the start of the new text and the rest of the old', async () => {
    const path = join(dir, 'restored.sql')
    writeFileSync(path, 'select 1; -- the text as it was')
    const { stamp } = await readTextFile(path)
    const restore = await disk(path, 5, true)
    try {
      const failed = writeTextFile(path, 'SELECT 2; -- new', 'utf8', stamp)
      await expect(failed).rejects.toThrow('ENOSPC')
      await expect(failed).rejects.not.toBeInstanceOf(IncompleteFileError)
    } finally {
      restore()
    }
    expect(readFileSync(path, 'utf8')).toBe('select 1; -- the text as it was')
    // Put back, the file has still been written to by this app, and saving again is not refused.
    expect((await writeTextFile(path, 'SELECT 2; -- new', 'utf8', stamp)).written).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe('SELECT 2; -- new')
  })

  it('cuts the file back to its old length when the new text had made it longer', async () => {
    const path = join(dir, 'longer.sql')
    writeFileSync(path, 'select 1;')
    const { stamp } = await readTextFile(path)
    const restore = await disk(path, 20, true)
    try {
      await expect(writeTextFile(path, 'SELECT 2; -- a good deal longer than before', 'utf8', stamp)).rejects.toThrow('ENOSPC')
    } finally {
      restore()
    }
    expect(readFileSync(path, 'utf8')).toBe('select 1;')
  })

  it('puts back what the file held when the text is written but cannot be made to stay', async () => {
    const path = join(dir, 'unsynced.sql')
    writeFileSync(path, 'select 1; -- the text as it was')
    const { stamp } = await readTextFile(path)
    const prototype = await handlePrototype(path)
    const real = prototype.sync
    let calls = 0
    vi.spyOn(prototype, 'sync').mockImplementation(function (this: unknown) {
      return calls++ === 0 ? Promise.reject(Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })) : real.call(this)
    })
    await expect(writeTextFile(path, 'SELECT 2; -- new', 'utf8', stamp)).rejects.toThrow('EIO')
    vi.restoreAllMocks()
    expect(readFileSync(path, 'utf8')).toBe('select 1; -- the text as it was')
  })

  it('says the file is incomplete when what it held cannot be put back either', async () => {
    const path = join(dir, 'incomplete.sql')
    writeFileSync(path, 'select 1; -- the text as it was')
    const { stamp } = await readTextFile(path)
    const restore = await disk(path, 5, false)
    let outcome
    try {
      outcome = await saveTextFile(path, 'SELECT 2; -- new', 'utf8', stamp)
    } finally {
      restore()
    }
    expect(readFileSync(path, 'utf8')).toBe('SELECt 1; -- the text as it was')
    expect(outcome).toMatchObject({ written: false, incomplete: expect.stringContaining('ENOSPC') })
    // With how the file looks now, which the page saves against next, in a later session too.
    const left = (outcome as { stamp: FileStamp }).stamp
    expect(left.size).toBe(Buffer.byteLength('SELECt 1; -- the text as it was'))
    expect(await saveTextFile(path, 'SELECT 2; -- new', 'utf8', left)).toMatchObject({ written: true })
    expect(readFileSync(path, 'utf8')).toBe('SELECT 2; -- new')
  })

  it('is still an error for the page when nothing was written, or what was is put back', async () => {
    await expect(saveTextFile(join(dir, 'no-folder', 'x.sql'), 'select 1;', 'utf8')).rejects.toThrow()
    const path = join(dir, 'still-error.sql')
    writeFileSync(path, 'select 1;')
    const restore = await disk(path, 3, true)
    try {
      await expect(saveTextFile(path, 'SELECT 2;', 'utf8')).rejects.toThrow('ENOSPC')
    } finally {
      restore()
    }
  })

  it('writes over a file larger than a query window opens without reading it first, as Save As may', async () => {
    const path = join(dir, 'large.csv')
    writeFileSync(path, '')
    truncateSync(path, MAX_TEXT_FILE_BYTES + 1)
    // As Node answers for a file past 2 GiB, which it reads into memory not at all.
    const prototype = (await handlePrototype(path)) as unknown as { readFile: () => Promise<Buffer> }
    const readFile = vi
      .spyOn(prototype, 'readFile')
      .mockRejectedValue(Object.assign(new RangeError('File size is greater than 2 GiB'), { code: 'ERR_FS_FILE_TOO_LARGE' }))
    expect(await writeTextFile(path, 'select 1;', 'utf8')).toMatchObject({ written: true })
    expect(readFile).not.toHaveBeenCalled()
    vi.restoreAllMocks()
    expect(readFileSync(path, 'utf8')).toBe('select 1;')
  })

  it('says a file larger than that is incomplete when the write over it fails, having nothing to put back', async () => {
    const path = join(dir, 'large-failed.csv')
    writeFileSync(path, '')
    truncateSync(path, MAX_TEXT_FILE_BYTES + 1)
    const restore = await disk(path, 5, true)
    let outcome
    try {
      outcome = await saveTextFile(path, 'SELECT 2; -- new', 'utf8')
    } finally {
      restore()
    }
    expect(outcome).toMatchObject({ written: false, incomplete: expect.stringContaining('ENOSPC') })
    expect(statSync(path).size).toBe(MAX_TEXT_FILE_BYTES + 1)
  })

  it('has what it left behind said before the window that has the text closes', () => {
    expect(confirmSaveDetail(false)).toBe('Your changes will be lost if you do not save them.')
    expect(confirmSaveDetail(true)).toMatch(/may now hold only part of the text/)
  })
})

describe('a save that fails part-way on a file that was gone and had to be made again', () => {
  it('removes the file it made, so the file is not left with part of the text', async () => {
    const path = join(dir, 'gone.sql')
    writeFileSync(path, 'select 1; -- the text as it was')
    const { stamp } = await readTextFile(path)
    // Another program moves the file away, as a sync client or a git checkout may.
    unlinkSync(path)
    await fullDisk(5)
    const failed = writeTextFile(path, 'SELECT 2; -- the only whole copy is in the window', 'utf8', stamp)
    await expect(failed).rejects.toThrow('ENOSPC')
    // An ordinary failure: the file is as it was, which is not there at all.
    await expect(failed).rejects.not.toBeInstanceOf(IncompleteFileError)
    // It was left with the first five bytes, and the next launch took that for the file and
    // showed it in the query window, in place of the only whole copy of the text.
    expect(existsSync(path)).toBe(false)
    vi.restoreAllMocks()
    // The next save makes it again, against the stamp the window still has.
    expect(await writeTextFile(path, 'SELECT 2;', 'utf8', stamp)).toMatchObject({ written: true })
    expect(readFileSync(path, 'utf8')).toBe('SELECT 2;')
  })

  it('says the file is incomplete when the file it made cannot be removed', async () => {
    const path = join(dir, 'kept.sql')
    await fullDisk(5)
    files.held = 'EIO'
    const outcome = await saveTextFile(path, 'SELECT 2; -- the only whole copy is in the window', 'utf8')
    files.held = null
    vi.restoreAllMocks()
    // So the page marks the query window as unsaved, and it is not refreshed from the file at the next launch.
    expect(outcome).toMatchObject({ written: false, incomplete: expect.stringContaining('ENOSPC') })
    expect(readFileSync(path, 'utf8')).toBe('SELEC')
    const left = (outcome as { stamp: FileStamp }).stamp
    expect(left.size).toBe(5)
    // What the failed save left is its own, and the next save writes over it.
    expect(await saveTextFile(path, 'SELECT 2;', 'utf8', left)).toMatchObject({ written: true })
    expect(readFileSync(path, 'utf8')).toBe('SELECT 2;')
  })

  it('is put back when something else removed the file it made first', async () => {
    const path = join(dir, 'removed.sql')
    await fullDisk(5)
    files.beaten = true
    const failed = saveTextFile(path, 'SELECT 2; -- the only whole copy is in the window', 'utf8')
    // The file is gone, as removing it was meant to leave it, so the save fails as any other does.
    // A file left incomplete would have been answered with, not thrown.
    await expect(failed).rejects.toThrow('ENOSPC')
    await expect(failed).rejects.not.toBeInstanceOf(IncompleteFileError)
    expect(existsSync(path)).toBe(false)
    files.beaten = false
    vi.restoreAllMocks()
    // Nothing of the failed save is remembered as its own: the next save makes the file anew.
    expect(await saveTextFile(path, 'SELECT 2;', 'utf8')).toMatchObject({ written: true })
    expect(readFileSync(path, 'utf8')).toBe('SELECT 2;')
  })

  it('says the file is incomplete when its folder can no longer be reached to remove it', async () => {
    const usb = join(dir, 'usb')
    mkdirSync(usb)
    const path = join(usb, 'pulled.sql')
    await fullDisk(5)
    // The drive is pulled out during the save: removing the file finds nothing there, as does
    // everything else, but the start of the text is still on the drive.
    files.lost = usb
    const outcome = await saveTextFile(path, 'SELECT 2; -- the only whole copy is in the window', 'utf8')
    files.lost = null
    vi.restoreAllMocks()
    // It was taken for removed, and the query window for saved, to be refreshed from the five bytes
    // once the drive was back.
    expect(outcome).toMatchObject({ written: false, incomplete: expect.stringContaining('ENOSPC') })
    // How the file looks could not be found out either.
    expect(outcome).not.toHaveProperty('stamp')
    expect(readFileSync(path, 'utf8')).toBe('SELEC')
    expect(await saveTextFile(path, 'SELECT 2;', 'utf8')).toMatchObject({ written: true })
    expect(readFileSync(path, 'utf8')).toBe('SELECT 2;')
  })

  it('still leaves an existing file it could put back as it was', async () => {
    const path = join(dir, 'existing.sql')
    writeFileSync(path, 'select 1;')
    const { stamp } = await readTextFile(path)
    const prototype = await handlePrototype()
    const real = prototype.write
    let calls = 0
    // Five bytes of the new text, then a full disk, then room again to put the old text back.
    vi.spyOn(prototype, 'write').mockImplementation(function (this: unknown, ...args: unknown[]) {
      const call = calls++
      if (call === 1) return full()
      if (call > 1) return real.apply(this, args)
      const [bytes, offset, length, position] = args as [Uint8Array, number, number, number]
      return real.call(this, bytes, offset, Math.min(5, length), position)
    })
    await expect(writeTextFile(path, 'SELECT 2; -- a good deal longer', 'utf8', stamp)).rejects.toThrow('ENOSPC')
    vi.restoreAllMocks()
    expect(readFileSync(path, 'utf8')).toBe('select 1;')
  })
})
