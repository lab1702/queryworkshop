import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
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

const dir = mkdtempSync(join(tmpdir(), 'querywright-exports-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A folder of its own for each test, so what is left in it is that test's doing. */
let folders = 0
const folder = (): string => {
  const path = join(dir, String(++folders))
  mkdirSync(path)
  return path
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
