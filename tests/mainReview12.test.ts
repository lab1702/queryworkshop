// A save that fails part-way on a file it had to make again, quitting while a script is being
// saved, and starting the app again on macOS while it is quitting.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import {
  IncompleteFileError,
  readTextFile,
  SAVE_WAIT_LIMIT_MS,
  saveTextFile,
  writeTextFile
} from '../src/main/textFiles'
import type { FileStamp } from '../src/shared/protocol'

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

const root = resolve(__dirname, '..')
// index.ts cannot run outside Electron, so what it does is read from it, as in the earlier reviews.
const source = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
const part = (pattern: RegExp, text = source): string => pattern.exec(text)?.[0] ?? ''

const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review12-main-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
afterEach(() => {
  files.held = null
  files.beaten = false
  files.lost = null
  vi.restoreAllMocks()
})

type Write = (...args: unknown[]) => Promise<{ bytesWritten: number }>
type Handle = { write: Write }

/** What every open file's write is, to be made to fail or to wait. */
async function handlePrototype(): Promise<Handle> {
  const path = join(dir, 'prototype.sql')
  writeFileSync(path, '')
  const handle = await open(path, 'r')
  const prototype = Object.getPrototypeOf(handle) as Handle
  await handle.close()
  return prototype
}

const full = (): Promise<never> =>
  Promise.reject(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))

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

/** Holds every write until the answer is called, as a slow network drive does. */
async function slowDisk(): Promise<() => void> {
  const prototype = await handlePrototype()
  const real = prototype.write
  let release = (): void => undefined
  const released = new Promise<void>((resolve) => (release = resolve))
  vi.spyOn(prototype, 'write').mockImplementation(async function (this: unknown, ...args: unknown[]) {
    await released
    return real.apply(this, args)
  })
  return release
}

/**
 * Holds each write of one of the given texts until the answer for that text is called, so that
 * saves of different texts end one at a time.
 */
async function gatedDisk(...texts: string[]): Promise<Record<string, () => void>> {
  const prototype = await handlePrototype()
  const real = prototype.write
  const releases: Record<string, () => void> = {}
  const gates = new Map<string, Promise<void>>()
  for (const text of texts) gates.set(text, new Promise<void>((resolve) => (releases[text] = resolve)))
  vi.spyOn(prototype, 'write').mockImplementation(async function (this: unknown, ...args: unknown[]) {
    const [bytes, offset, length] = args as [Uint8Array, number, number]
    await gates.get(Buffer.from(bytes.subarray(offset, offset + length)).toString('utf8'))
    return real.apply(this, args)
  })
  return releases
}

const storage = { flushStorageData: (): void => undefined }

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

describe('quitting while a script is being saved', () => {
  /**
   * The saving half of the module afresh, as quitting refuses every save from then on for as long
   * as the app runs.
   */
  async function freshSaves(): Promise<typeof import('../src/main/textFiles')> {
    vi.resetModules()
    return import('../src/main/textFiles')
  }

  it('knows of a save the page asked for until it has ended', async () => {
    const { saveForPage, savesBusy, savesEnded } = await freshSaves()
    const path = join(dir, 'slow.sql')
    writeFileSync(path, 'select 1;')
    const { stamp } = await readTextFile(path)
    const release = await slowDisk()
    const saving = saveForPage(storage, path, 'SELECT 2;', 'utf8', stamp)
    expect(savesBusy()).toBe(true)
    let ended = false
    const waited = savesEnded(60_000).then(() => (ended = true))
    await new Promise((resolve) => setTimeout(resolve, 50))
    // The quit used to go on here, and the app ended with the file half-written.
    expect(ended).toBe(false)
    release()
    expect(await saving).toMatchObject({ written: true })
    await waited
    expect(savesBusy()).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe('SELECT 2;')
  })

  it('knows of a save that fails as one that has ended', async () => {
    const { saveForPage, savesBusy, savesEnded } = await freshSaves()
    await expect(saveForPage(storage, join(dir, 'no-folder', 'x.sql'), 'select 1;', 'utf8')).rejects.toThrow()
    expect(savesBusy()).toBe(false)
    await savesEnded(60_000)
  })

  it('refuses the next save of a file the page asks for once the one before has ended', async () => {
    const { saveForPage, savesBusy, savesEnded } = await freshSaves()
    const path = join(dir, 'twice.sql')
    writeFileSync(path, 'select 0;')
    const release = await gatedDisk('select 1;', 'select 2; -- typed since')
    // The page saves a window's file again only once the save before has answered, as it does
    // for Ctrl+S pressed twice; the quit begins between the two.
    const flushed: string[] = []
    const noting = { flushStorageData: (): void => void flushed.push('flushed') }
    let second: Promise<unknown> | undefined
    const first = saveForPage(storage, path, 'select 1;', 'utf8')
    const next = first.then(() => {
      second = saveForPage(noting, path, 'select 2; -- typed since', 'utf8')
      second.catch(() => undefined)
    })
    let ended = false
    const waited = savesEnded(60_000).then(() => (ended = true))
    release['select 1;']()
    expect(await first).toMatchObject({ written: true })
    await next
    await waited
    // The wait ended with the first save, a moment before the page asked for the second; that one
    // used to start then with nothing waiting for it, and the app ended part-way through it.
    expect(ended).toBe(true)
    expect(second).toBeDefined()
    await expect(second).rejects.toThrow('Query Workshop is closing.')
    expect(savesBusy()).toBe(false)
    // The page's note that the save is under way is still on disk for the next launch.
    expect(flushed).toEqual(['flushed'])
    release['select 2; -- typed since']()
    expect(readFileSync(path, 'utf8')).toBe('select 1;')
  })

  it('refuses a save the page asks for once the wait has ended, while the engine stops', async () => {
    const { saveForPage, savesBusy, savesEnded } = await freshSaves()
    const path = join(dir, 'late.sql')
    writeFileSync(path, 'select 1;')
    await savesEnded(60_000)
    await expect(saveForPage(storage, path, 'select 2;', 'utf8')).rejects.toThrow('Query Workshop is closing.')
    expect(savesBusy()).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe('select 1;')
  })

  it('does not wait without end for a save that hangs, as on a drive that has stopped answering', async () => {
    const { saveForPage, savesBusy, savesEnded } = await freshSaves()
    const path = join(dir, 'hung.sql')
    const release = await slowDisk()
    const saving = saveForPage(storage, path, 'select 1;', 'utf8')
    const started = Date.now()
    await savesEnded(100)
    expect(Date.now() - started).toBeLessThan(5000)
    expect(savesBusy()).toBe(true)
    release()
    await saving
    expect(SAVE_WAIT_LIMIT_MS).toBeGreaterThanOrEqual(10_000)
  })

  it('has the quit wait for the saves under way while the engine stops', () => {
    const preparing = part(/async function prepareToQuit[\s\S]*?\n\}/)
    expect(preparing).toMatch(/const saved = savesEnded\(\)[\s\S]*await stopEngine\(\)\s*await saved\s*\/\//)
    // After the question, which the page answers only while it can still save.
    expect(preparing.indexOf('savesEnded()')).toBeGreaterThan(preparing.indexOf('quitDecided = true'))
    // With no window and no engine left, a save under way is still something to wait for.
    expect(part(/const nothingToDo = [^\n]*/)).toContain('!savesBusy()')
  })

  it('has every save the page asks for go through what quitting waits for', () => {
    expect(part(/'file:write',[\s\S]*?\n {2}\}/)).toMatch(/return saveForPage\(event\.sender\.session, path, text, encoding/)
  })
})

describe('starting the app again on macOS while it is quitting', () => {
  it('starts it again once it has ended, rather than making a window that can run nothing', () => {
    const activate = part(/app\.on\('activate', \(\) => \{[\s\S]*?\n {2}\}\)/)
    expect(activate).toMatch(/if \(quitting \|\| quitDecided\) \{\s*relaunchLater\(\[\]\)\s*return\s*\}/)
    // The window is only hidden while the app quits, so it is still among all its windows.
    expect(activate.indexOf('relaunchLater')).toBeLessThan(activate.indexOf('getAllWindows'))
  })
})
