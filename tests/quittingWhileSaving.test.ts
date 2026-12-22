// Quitting while a script or results are being saved: what is waited for and for how long, and what is not begun any more.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readTextFile, SAVE_WAIT_LIMIT_MS } from '../src/main/textFiles'
import { handlePrototype } from './helpers/fileHandles'
import { temporaryFolders } from './helpers/mainFolders'

const { dir, folder } = temporaryFolders('quitting')
afterEach(() => void vi.restoreAllMocks())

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
})

describe('quitting while a save is still making its file', () => {
  type ExportFiles = typeof import('../src/main/exportFiles')
  /** Lets the file being made be made, as a network drive does once it answers again. */
  let answer: () => void = () => {}
  let files: ExportFiles

  beforeEach(async () => {
    const drive = new Promise<void>((resolve) => (answer = resolve))
    // A drive that does not answer: a file is made on it only once the test says so.
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const real = await importOriginal<typeof import('node:fs/promises')>()
      return { ...real, open: (...args: Parameters<typeof real.open>) => drive.then(() => real.open(...args)) }
    })
    vi.resetModules()
    files = await import('../src/main/exportFiles')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.doUnmock('node:fs/promises')
    vi.resetModules()
  })

  it('does not wait for the drive to answer, and the file is removed once it is made', async () => {
    const out = folder()
    const starting = files.startExport(join(out, 'results.csv'))
    void starting.catch(() => {})
    let abandoned = false
    void files.abandonExports().then(() => (abandoned = true))
    await vi.advanceTimersByTimeAsync(files.ABANDON_START_WAIT_MS - 1)
    expect(abandoned).toBe(false)
    // Quitting used to wait here for as long as the drive took, with the window still up.
    await vi.advanceTimersByTimeAsync(1)
    expect(abandoned).toBe(true)
    // The drive answers later: the file is made, and removed again at once, as the page is gone.
    vi.useRealTimers()
    answer()
    await expect(starting).rejects.toBeInstanceOf(files.ExportAbandonedError)
    expect(readdirSync(out)).toEqual([])
    expect(files.exportsOpenCount()).toBe(0)
  })

  it('still waits for a file that is made in time, and removes it before going on', async () => {
    const out = folder()
    const starting = files.startExport(join(out, 'results.csv'))
    void starting.catch(() => {})
    const abandoning = files.abandonExports()
    answer()
    vi.useRealTimers()
    await abandoning
    expect(readdirSync(out)).toEqual([])
    expect(files.exportsBusy()).toBe(false)
    await expect(starting).rejects.toBeInstanceOf(files.ExportAbandonedError)
  })
})
