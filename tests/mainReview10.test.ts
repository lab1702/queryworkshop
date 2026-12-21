// A save that fails part-way, the transactions the engine tells a reloaded page of, the File
// menu's letters, and the database files the app is given to open.
import { mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { confirmSaveDetail, IncompleteFileError, MAX_TEXT_FILE_BYTES, readTextFile, saveTextFile, writeTextFile } from '../src/main/textFiles'
import type { EngineEvent, FileStamp } from '../src/shared/protocol'

const root = resolve(__dirname, '..')
// index.ts cannot run outside Electron, so what it does is read from it, as in the earlier reviews.
const source = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
const preloadSource = readFileSync(join(root, 'src/preload/index.ts'), 'utf8')
const part = (pattern: RegExp, text = source): string => pattern.exec(text)?.[0] ?? ''

const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review10-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

type Write = (...args: unknown[]) => Promise<{ bytesWritten: number }>
type Handle = { write: Write; sync(): Promise<void> }

/** What every open file's write and sync are, to be made to fail. */
async function handlePrototype(path: string): Promise<Handle> {
  const handle = await open(path, 'r')
  const prototype = Object.getPrototypeOf(handle) as Handle
  await handle.close()
  return prototype
}

const full = (): Promise<never> =>
  Promise.reject(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))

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

afterEach(() => void vi.restoreAllMocks())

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

  it('has main answer the page with what became of the file, and ask before its changes are dropped', () => {
    const write = part(/ipcMain\.handle\(\s*'file:write'[\s\S]*?\n\)/)
    expect(write).toMatch(/return saveForPage\(event\.sender\.session, path, text, encoding/)
    const confirm = part(/ipcMain\.handle\('dialog:confirmSave'[\s\S]*?\n\}\)/)
    expect(confirm).toMatch(/detail: confirmSaveDetail\(incomplete === true\)/)
    expect(preloadSource).toMatch(/confirmSave: \(name, incomplete\) => invoke\('dialog:confirmSave', name, incomplete === true\)/)
    expect(confirmSaveDetail(false)).toBe('Your changes will be lost if you do not save them.')
    expect(confirmSaveDetail(true)).toMatch(/may now hold only part of the text/)
  })
})

describe('a page that connects to an engine', () => {
  /** The page's end of a port, as the engine sees it. */
  class FakePort {
    readonly posted: EngineEvent[] = []
    postMessage(event: EngineEvent): void {
      this.posted.push(event)
    }
    on(): void {}
    start(): void {}
    close(): void {}
  }

  const parent = process as unknown as { parentPort?: unknown }
  afterEach(() => {
    delete parent.parentPort
    vi.doUnmock('../src/engine/session')
    vi.resetModules()
  })

  /** Starts the engine's entry point over a session, and connects a page to it. What the page is told. */
  async function connect(
    tabsInTransaction: () => Promise<string[]>,
    tabDatabaseList: () => { tabId: string; database: string }[] = () => []
  ): Promise<EngineEvent[]> {
    let onMessage: (message: { data: unknown; ports: FakePort[] }) => void = () => undefined
    parent.parentPort = { on: (_event: 'message', listener: typeof onMessage) => (onMessage = listener), postMessage: () => undefined }
    const stub = {
      duckdbVersion: 'v1',
      database: 'memory',
      cancelAll: () => undefined,
      catalog: async () => [],
      vocabulary: async () => ({ keywords: [], functions: [] }),
      tabsInTransaction,
      askedSoFar: () => 0,
      tabDatabaseList
    }
    vi.resetModules()
    vi.doMock('../src/engine/session', () => ({ EngineSession: { open: async () => stub } }))
    await import('../src/engine/index')
    const port = new FakePort()
    onMessage({ data: null, ports: [port] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    return port.posted
  }

  it('is told which query windows are inside a transaction also when none are', async () => {
    expect(await connect(async () => [])).toContainEqual({ type: 'transactions', tabIds: [] })
  })

  it('is told every window the engine kept when it cannot tell which are in one, to ask about them', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const posted = await connect(
      async () => {
        throw new Error('no answer')
      },
      () => [{ tabId: 'kept', database: 'memory' }]
    )
    expect(posted.at(-1)).toEqual({ type: 'transactions', tabIds: ['kept'] })
    expect(logged).toHaveBeenCalled()
  })

  it('is asked through the engine while it answers null', () => {
    expect(source).toMatch(/if \(!isCloseAnswer\(risks\)\) return done\(engineRisks\(\)\)/)
  })

  it('still says what else it has while it does not know, and the engine adds the transactions', () => {
    // It used to answer null then, and only the engine was asked: unsaved windows went unmentioned.
    expect(preloadSource).toMatch(/let reportCloseRisks: \(\(\) => CloseRisks\) \| null = null/)
    const asking = part(/function closeRisks[\s\S]*?\n\}/)
    expect(asking).toMatch(/const page = readCloseRisks\(risks\)/)
    expect(asking).toMatch(
      /done\(page\.transactionsUnknown \? engineRisks\(\)\.then\(\(kept\) => withEngineRisks\(page, kept\)\) : page\)/
    )
    // Where the engine does not answer either, the user is told that transactions are not known.
    const ask = part(/async function askToClose[\s\S]*?\n\}/)
    expect(ask).toMatch(/if \(risks === null\) warnings\.unshift\(NO_ANSWER_WARNING\)\s*else if \(risks\.transactionsUnknown\) warnings\.unshift\(NO_ENGINE_ANSWER_WARNING\)/)
  })
})

describe('the letters of the menus', () => {
  const platform = process.platform
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform })
    vi.doUnmock('electron')
    vi.resetModules()
  })

  type Item = { label?: string; submenu?: Item[] }
  /** The menu as it is built on a platform, with ten files on the recent list. */
  async function menuOn(on: NodeJS.Platform): Promise<Item[]> {
    Object.defineProperty(process, 'platform', { value: on })
    let built: Item[] = []
    vi.resetModules()
    vi.doMock('electron', () => ({
      app: { getVersion: () => '0.0.0' },
      Menu: { buildFromTemplate: (template: Item[]) => template, setApplicationMenu: (menu: Item[]) => (built = menu) }
    }))
    const { installMenu } = await import('../src/main/menu')
    const recent = Array.from({ length: 10 }, (_, index) => `C:\\scripts\\q&${index}.sql`)
    installMenu(() => undefined, { recent, actualPlan: false, dark: false })
    return built
  }

  /** The letter an & marks in a label, or null. A doubled & is an & and marks nothing. */
  const letterOf = (label: string): string | null => /(?:^|[^&])(?:&&)*&([^&])/.exec(label)?.[1].toLowerCase() ?? null

  /** Every menu whose items have letters, with each item's letter. */
  function letters(items: Item[], name: string, found: Map<string, string[]> = new Map()): Map<string, string[]> {
    found.set(
      name,
      items.flatMap((item) => (item.label && letterOf(item.label) ? [letterOf(item.label)!] : []))
    )
    for (const item of items) if (item.submenu) letters(item.submenu, item.label ?? '?', found)
    return found
  }

  it.each<NodeJS.Platform>(['win32', 'linux', 'darwin'])('give each item of a menu a letter of its own on %s', async (on) => {
    for (const [menu, marked] of letters(await menuOn(on), 'menu bar')) {
      expect({ menu, marked: marked.filter((letter, index) => marked.indexOf(letter) !== index) }).toEqual({ menu, marked: [] })
    }
  })

  it('keep R for Open Recent and give Open Database Read-Only a letter no other File item has', async () => {
    const file = (await menuOn('win32')).find((menu) => menu.label === '&File')!.submenu!
    expect(file.map((item) => item.label).filter(Boolean)).toContain('Open &Recent')
    expect(file.map((item) => item.label)).toContain('Open Database Read-Onl&y…')
  })
})

describe('a database file the app is given to open', () => {
  it('reaches the page apart from one picked from File > Open Recent', () => {
    const launching = part(/async function openLaunchFiles[\s\S]*?\n\}/)
    expect(launching).toMatch(/sendToPage\('app:openLaunched', path\)/)
    expect(launching).not.toMatch(/app:openRecent/)
    // And the preload tells the page which it is.
    expect(preloadSource).toMatch(/ipcRenderer\.on\('app:openRecent', recent\)/)
    expect(preloadSource).toMatch(/const launched = \(_event: unknown, path: string\): void => callback\(path, true\)/)
    expect(preloadSource).toMatch(/ipcRenderer\.on\('app:openLaunched', launched\)/)
  })
})
