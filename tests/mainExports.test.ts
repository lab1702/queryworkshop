// The files results are saved to: under a name of their own until they are whole, and removed when they are not kept.
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  abandonExports,
  endExport,
  enginePartDone,
  enginePartsRemoved,
  expectEnginePart,
  ExportAbandonedError,
  exportsBusy,
  exportsOpenCount,
  partName,
  removeEngineParts,
  removePart,
  removingEngineParts,
  startExport,
  writeExport
} from '../src/main/exportFiles'
import { wholeName } from '../src/main/finishFile'
import { freshExports } from './helpers/exportFiles'
import type { ExportFiles } from './helpers/exportFiles'

const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-exports-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A folder of its own for each test, so what is left in it is that test's doing. */
let folders = 0
const folder = (): string => {
  const path = join(dir, String(++folders))
  mkdirSync(path)
  return path
}

/**
 * Makes every file take at most `atMost` bytes for each call to write, as a
 * disk that is filling up does. Gives what puts it back as it was.
 */
async function shortWrites(atMost: number): Promise<() => void> {
  // The class of an open file is not exported, so it is taken from a file that is open.
  const probe = await open(join(folder(), 'probe'), 'w')
  const handles = Object.getPrototypeOf(probe) as FileHandle
  await probe.close()
  const real = handles.write as (this: FileHandle, ...args: unknown[]) => Promise<{ bytesWritten: number }>
  const spy = vi.spyOn(handles, 'write').mockImplementation(async function (this: FileHandle, ...args: unknown[]) {
    const [data, offset, length, position] = args as [string | Uint8Array, number?, number?, number?]
    if (atMost === 0) return { bytesWritten: 0, buffer: data }
    // Text given as it is has no length to cut, so only its first bytes are written.
    if (typeof data === 'string') return real.call(this, Buffer.from(data).subarray(0, atMost))
    return real.call(this, data, offset, Math.min(length ?? data.length, atMost), position)
  } as unknown as typeof handles.write)
  return () => spy.mockRestore()
}

const failure = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code })

describe('a text file being saved', () => {
  it('has a name of its own until it is complete, and the chosen name after', async () => {
    const out = folder()
    const path = join(out, 'results.csv')
    const id = await startExport(path)
    await writeExport(id, 'a,b\n')
    await writeExport(id, '1,2\n')
    expect(exportsOpenCount()).toBe(1)
    expect(existsSync(path)).toBe(false)
    expect(readdirSync(out)).toEqual([expect.stringMatching(/^results\.csv\.[0-9a-f]{12}\.part$/)])

    await endExport(id, true)
    expect(readdirSync(out)).toEqual(['results.csv'])
    expect(readFileSync(path, 'utf8')).toBe('a,b\n1,2\n')
    expect(exportsBusy()).toBe(false)
  })

  it('writes all of the text when a write takes only some of it', async () => {
    const path = join(folder(), 'results.csv')
    const id = await startExport(path)
    const restore = await shortWrites(5)
    try {
      await writeExport(id, 'name,town\n')
      // Characters of more than one byte: what a write takes is counted in bytes.
      await writeExport(id, 'Åsa,Malmö\n鴨,€\n')
    } finally {
      restore()
    }
    await endExport(id, true)
    expect(readFileSync(path, 'utf8')).toBe('name,town\nÅsa,Malmö\n鴨,€\n')
  })

  it('fails rather than report a file as saved when nothing more can be written', async () => {
    const out = folder()
    const id = await startExport(join(out, 'results.csv'))
    const restore = await shortWrites(0)
    try {
      await expect(writeExport(id, 'a,b\n')).rejects.toThrow('could not be written in full')
    } finally {
      restore()
    }
    await endExport(id, false)
    expect(readdirSync(out)).toEqual([])
  })

  it('leaves nothing behind, and the file that was there as it was, when it is not kept', async () => {
    const out = folder()
    const path = join(out, 'results.csv')
    writeFileSync(path, 'the old results')
    const id = await startExport(path)
    await writeExport(id, 'half of the new ones')
    await endExport(id, false)
    expect(readdirSync(out)).toEqual(['results.csv'])
    expect(readFileSync(path, 'utf8')).toBe('the old results')
  })

  it('takes no more text once it is ended, and cannot be ended twice', async () => {
    const id = await startExport(join(folder(), 'results.csv'))
    await endExport(id, true)
    await expect(writeExport(id, 'more')).rejects.toThrow('no longer open')
    await expect(endExport(id, true)).rejects.toThrow('no longer open')
    expect(exportsBusy()).toBe(false)
  })

  it('removes the unfinished file when it cannot be given its name', async () => {
    const out = folder()
    const path = join(out, 'taken')
    // A folder with something in it cannot be replaced by a file.
    mkdirSync(path)
    writeFileSync(join(path, 'inside.txt'), 'x')
    const id = await startExport(path)
    await writeExport(id, 'a\n')
    await expect(endExport(id, true)).rejects.toThrow()
    expect(readdirSync(out)).toEqual(['taken'])
  })

  it('throws away every file still being written when the window or the app goes', async () => {
    const out = folder()
    const first = await startExport(join(out, 'one.csv'))
    const second = await startExport(join(out, 'two.json'))
    await writeExport(first, 'a\n')
    await writeExport(second, '[')
    expect(readdirSync(out)).toHaveLength(2)

    await abandonExports()
    expect(readdirSync(out)).toEqual([])
    expect(exportsBusy()).toBe(false)
    await expect(writeExport(first, 'b\n')).rejects.toThrow('no longer open')
  })

  it('waits for a file that was already being ended, and leaves that one alone', async () => {
    const out = folder()
    const kept = await startExport(join(out, 'kept.csv'))
    const dropped = await startExport(join(out, 'dropped.csv'))
    await writeExport(kept, 'a\n')
    // Not waited for: quitting comes while the rename is under way.
    const ending = endExport(kept, true)
    expect(exportsBusy()).toBe(true)
    await abandonExports()
    expect(readdirSync(out)).toEqual(['kept.csv'])
    expect(exportsBusy()).toBe(false)
    await ending
    void dropped
  })
})

describe('a save whose page goes away while its file is being made', () => {
  it('is ended with the page, and nothing is left open or behind', async () => {
    const out = folder()
    // The page crashes or is reloaded before the file has been made, as on a slow network drive.
    const starting = startExport(join(out, 'results.csv'))
    expect(exportsBusy()).toBe(true)
    expect(exportsOpenCount()).toBe(1)
    await abandonExports()
    await expect(starting).rejects.toBeInstanceOf(ExportAbandonedError)
    // It used to be opened after the page was gone: closing warned of a save, and the part file stayed.
    expect(exportsOpenCount()).toBe(0)
    expect(exportsBusy()).toBe(false)
    expect(readdirSync(out)).toEqual([])
  })

  it('leaves alone a save the next page starts meanwhile', async () => {
    const out = folder()
    const old = startExport(join(out, 'old.csv'))
    const abandoning = abandonExports()
    const fresh = startExport(join(out, 'new.csv'))
    await abandoning
    await expect(old).rejects.toBeInstanceOf(ExportAbandonedError)
    const id = await fresh
    await writeExport(id, 'a\n')
    await endExport(id, true)
    expect(readdirSync(out)).toEqual(['new.csv'])
    expect(exportsBusy()).toBe(false)
  })
})

describe('a Parquet file the engine is writing', () => {
  it('is removed when the engine ends before the file is done', async () => {
    const out = folder()
    const path = join(out, 'big.parquet')
    const part = expectEnginePart(path)
    expect(part).toMatch(/big\.parquet\.[0-9a-f]{12}\.part$/)
    writeFileSync(part, 'half a file')

    const removed = removeEngineParts()
    // Quitting must know to wait.
    expect(removingEngineParts()).toBe(true)
    await removed
    expect(readdirSync(out)).toEqual([])
    expect(removingEngineParts()).toBe(false)
  })

  it('is left alone once the engine has finished with it', async () => {
    const out = folder()
    const part = expectEnginePart(join(out, 'done.parquet'))
    writeFileSync(part, 'the engine renames this itself')
    void enginePartDone(part)
    await removeEngineParts()
    expect(readdirSync(out)).toHaveLength(1)
    expect(removingEngineParts()).toBe(false)
  })

  it('does not mind a file the engine never began, and waits for every removal that was started', async () => {
    const out = folder()
    expectEnginePart(join(out, 'never.parquet'))
    const first = expectEnginePart(join(out, 'first.parquet'))
    writeFileSync(first, 'x')
    void removeEngineParts()
    const second = expectEnginePart(join(out, 'second.parquet'))
    writeFileSync(second, 'y')
    void removeEngineParts()
    await enginePartsRemoved()
    expect(readdirSync(out)).toEqual([])
    expect(removingEngineParts()).toBe(false)
  })

  it('gives each file a different name', () => {
    expect(partName('a.parquet')).not.toBe(partName('a.parquet'))
  })

  it('is removed only by the end of the engine writing it, not of an older one that ends late', async () => {
    const out = folder()
    const older = {}
    const newer = {}
    const olders = expectEnginePart(join(out, 'old.parquet'), older)
    writeFileSync(olders, 'x')
    const newers = expectEnginePart(join(out, 'new.parquet'), newer)
    writeFileSync(newers, 'y')
    // The older engine was given up on, and reports its end after the newer one has begun.
    await removeEngineParts(older)
    expect(readdirSync(out)).toEqual([newers.slice(out.length + 1)])
    await removeEngineParts(newer)
    expect(readdirSync(out)).toEqual([])
  })

  it('is removed by the end of any engine if none was running when it was asked for', async () => {
    const out = folder()
    const part = expectEnginePart(join(out, 'early.parquet'), null)
    writeFileSync(part, 'x')
    await removeEngineParts({})
    expect(readdirSync(out)).toEqual([])
  })
})

describe('removePart', () => {
  it('tries once more when the file is still held', async () => {
    for (const code of ['EBUSY', 'EPERM']) {
      const tried: string[] = []
      await removePart(
        'x.part',
        async (path) => {
          tried.push(path)
          if (tried.length === 1) throw failure(code)
        },
        1
      )
      expect(tried).toEqual(['x.part', 'x.part'])
    }
  })

  it('gives up after the second time', async () => {
    let tries = 0
    const held = async (): Promise<void> => {
      tries++
      throw failure('EBUSY')
    }
    await expect(removePart('x.part', held, 1)).rejects.toThrow('EBUSY')
    expect(tries).toBe(2)
  })

  it('does not try again for any other failure', async () => {
    let tries = 0
    const refused = async (): Promise<void> => {
      tries++
      throw failure('EIO')
    }
    await expect(removePart('x.part', refused, 1)).rejects.toThrow('EIO')
    expect(tries).toBe(1)
  })
})

describe('saving under a long name', () => {
  // One test has the list of unfinished files read, which lives in the module, so each starts with a new one.
  let files: ExportFiles
  beforeEach(async () => {
    files = await freshExports()
  })

  /** A name of 250 characters, which file systems allow but which is too long for the suffix as well. */
  const longName = (ending: string): string => 'r'.repeat(250 - ending.length) + ending

  it('saves a text file whose name is long but allowed', async () => {
    const out = folder()
    const path = join(out, longName('.csv'))
    // The name itself can be made here; the save must manage it too.
    writeFileSync(path, 'probe')
    rmSync(path)

    const id = await files.startExport(path)
    await files.writeExport(id, 'a\n1\n')
    await files.endExport(id, true)
    expect(readdirSync(out)).toEqual([basename(path)])
    expect(readFileSync(path, 'utf8')).toBe('a\n1\n')
  })

  it('gives a Parquet file a name the engine can make, in the same folder', () => {
    const out = folder()
    const path = join(out, longName('.parquet'))
    const part = files.expectEnginePart(path)
    expect(dirname(part)).toBe(out)
    writeFileSync(part, 'x')
    expect(existsSync(part)).toBe(true)
    void files.enginePartDone(part)
  })

  it('keeps the name within 255 bytes when its characters take more than one byte each', () => {
    const out = folder()
    const part = files.partName(join(out, 'é'.repeat(200) + '.csv'))
    expect(Buffer.byteLength(basename(part))).toBeLessThanOrEqual(255)
    // Cut at a whole character: no half of 'é' is left at the end.
    expect(basename(part)).toMatch(/^é+\.[0-9a-f]{12}\.part$/)
    expect(dirname(part)).toBe(out)
    writeFileSync(part, 'x')
    expect(existsSync(part)).toBe(true)
  })

  it('still has each name its own, and of the kind the next start removes', async () => {
    const out = folder()
    const path = join(out, longName('.csv'))
    const one = files.partName(path)
    expect(files.partName(path)).not.toBe(one)
    // Nor may the name it has while it is put in place be too long.
    expect(basename(wholeName(one))).toHaveLength(basename(one).length)

    writeFileSync(one, 'half')
    const list = join(folder(), 'unfinished.json')
    writeFileSync(list, JSON.stringify([one]))
    await files.keepUnfinishedList(list)
    expect(readdirSync(out)).toEqual([])
  })

  it('leaves a name that fits as it was', () => {
    const path = join(folder(), 'results.csv')
    expect(files.partName(path)).toMatch(/[\\/]results\.csv\.[0-9a-f]{12}\.part$/)
  })
})
