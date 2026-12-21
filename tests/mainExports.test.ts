import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  abandonExports,
  endExport,
  enginePartDone,
  enginePartsRemoved,
  expectEnginePart,
  exportsBusy,
  exportsOpenCount,
  partName,
  removeEngineParts,
  removePart,
  removingEngineParts,
  startExport,
  writeExport
} from '../src/main/exportFiles'
import { fileKind } from '../src/shared/files'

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
    enginePartDone(part)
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

describe('the Open dialog', () => {
  it('shows by default every kind of file Query Workshop opens', () => {
    const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
    const list = /const OPEN_EXTENSIONS = \[([^\]]*)\]/.exec(source)?.[1] ?? ''
    const shown = new Set([...list.matchAll(/'([^']+)'/g)].map((match) => match[1]))
    // The names are taken from what files.ts knows, so an extension or compressor added
    // there and not to the dialog fails here. Neither list is exported, so they are read
    // from the source as the dialog's is.
    const files = readFileSync(new URL('../src/shared/files.ts', import.meta.url), 'utf8')
    const table = /const EXTENSIONS[^=]*= \{([^}]*)\}/.exec(files)?.[1] ?? ''
    const extensions = [...table.matchAll(/^\s*(\w+):/gm)].map((match) => match[1])
    const compressors = (/const COMPRESSED = \/\\\.\(([^)]*)\)\$\//.exec(files)?.[1] ?? '').split('|').filter(Boolean)
    expect(extensions).toContain('sql')
    expect(compressors).toContain('gz')
    const names = extensions.map((extension) => `a.${extension}`)
    for (const compressor of compressors) {
      for (const extension of extensions) {
        // Only text data files are read compressed; fileKind says null for the rest.
        if (fileKind(`a.${extension}.${compressor}`) !== null) names.push(`a.${extension}.${compressor}`)
      }
      // A compressor nothing is read through would be a list out of step with fileKind.
      expect(names.some((name) => name.endsWith(`.${compressor}`)), compressor).toBe(true)
    }
    // A dialog filter matches the last extension only, which for a compressed file is gz or zst.
    for (const name of names) {
      expect(fileKind(name), name).not.toBeNull()
      expect(shown.has(name.slice(name.lastIndexOf('.') + 1)), name).toBe(true)
    }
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
