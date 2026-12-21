import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { wholeName } from '../src/main/finishFile'

type ExportFiles = typeof import('../src/main/exportFiles')

const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review8-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A folder of its own for each test, so what is left in it is that test's doing. */
let folders = 0
const folder = (): string => {
  const path = join(dir, String(++folders))
  mkdirSync(path)
  return path
}

// The list of unfinished files lives in the module, so each test starts with a new one.
let files: ExportFiles
beforeEach(async () => {
  vi.resetModules()
  files = await import('../src/main/exportFiles')
})

/** A name of 250 characters, which file systems allow but which is too long for the suffix as well. */
const longName = (ending: string): string => 'r'.repeat(250 - ending.length) + ending

describe('saving under a long name', () => {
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
    files.enginePartDone(part)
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
