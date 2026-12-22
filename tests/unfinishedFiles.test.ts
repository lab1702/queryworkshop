// The list of files that are being saved, by which the next start, or a Windows session that ends, removes the unfinished ones.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { freshExports } from './helpers/exportFiles'
import type { ExportFiles } from './helpers/exportFiles'
import { temporaryFolders } from './helpers/mainFolders'

const { folder } = temporaryFolders('unfinished')

/** The list of unfinished files as it is on disk, or null if there is none. */
const listed = (path: string): string[] | null =>
  existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as [string][]).map(([part]) => part) : null

// The list lives in the module, so each test starts with a new one, as each run of the app does.
let files: ExportFiles
beforeEach(async () => {
  files = await freshExports()
})

describe('the list of unfinished files', () => {
  it('has each file from before it is made until it is finished', async () => {
    const out = folder()
    const list = join(folder(), 'unfinished.json')
    await files.keepUnfinishedList(list)
    expect(listed(list)).toBeNull()

    const id = await files.startExport(join(out, 'results.csv'))
    expect(listed(list)).toHaveLength(1)
    await files.endExport(id, true)
    expect(listed(list)).toBeNull()

    const part = files.expectEnginePart(join(out, 'results.parquet'), {})
    expect(listed(list)).toEqual([part])
    await files.enginePartDone(part)
    expect(listed(list)).toBeNull()

    const lost = files.expectEnginePart(join(out, 'lost.parquet'))
    writeFileSync(lost, 'x')
    await files.removeEngineParts()
    expect(existsSync(lost)).toBe(false)
    expect(listed(list)).toBeNull()
  })

  it('has what a run that was ended without warning left removed at the next start', async () => {
    const out = folder()
    const list = join(folder(), 'unfinished.json')
    const left = join(out, 'results.csv.0123456789ab.part')
    writeFileSync(left, 'half')
    // Only a name of the kind the app makes is removed, whatever else the list says.
    const other = join(out, 'keep.csv')
    writeFileSync(other, 'mine')
    writeFileSync(list, JSON.stringify([left, other, 'relative.0123456789ab.part', 42]))

    await files.keepUnfinishedList(list)
    expect(readdirSync(out)).toEqual(['keep.csv'])
    expect(listed(list)).toBeNull()
  })

  it('starts empty when the list cannot be read', async () => {
    const list = join(folder(), 'unfinished.json')
    writeFileSync(list, 'not json')
    await files.keepUnfinishedList(list)
    expect(listed(list)).toBeNull()
  })
})

describe('a Windows session that ends', () => {
  it('removes a text file being saved at once, without waiting', async () => {
    const out = folder()
    const list = join(folder(), 'unfinished.json')
    await files.keepUnfinishedList(list)
    const id = await files.startExport(join(out, 'results.csv'))
    await files.writeExport(id, 'a,b\n')
    const [part] = readdirSync(out)
    expect(listed(list)).toEqual([join(out, part)])

    files.removeUnfinishedNow()
    expect(readdirSync(out)).toEqual([])
    expect(listed(list)).toBeNull()
    // The quit that may follow still ends the file without a fuss.
    await files.abandonExports()
    expect(readdirSync(out)).toEqual([])
  })

  it('keeps on the list a file that cannot be removed yet', async () => {
    const out = folder()
    const list = join(folder(), 'unfinished.json')
    await files.keepUnfinishedList(list)
    const part = files.expectEnginePart(join(out, 'results.parquet'))
    // A folder under the part's name cannot be removed as a file is, as a file still held cannot.
    mkdirSync(part)
    writeFileSync(join(part, 'inside'), 'x')
    files.removeUnfinishedNow()
    expect(listed(list)).toEqual([part])
  })
})

describe('a Parquet file the engine could not remove', () => {
  it('stays on the list for the next start', async () => {
    const files = await freshExports()
    const list = join(folder(), 'unfinished.json')
    await files.keepUnfinishedList(list)
    const part = files.expectEnginePart(join(folder(), 'r.parquet'))
    writeFileSync(part, 'half')
    await files.enginePartDone(part)
    expect(readFileSync(part, 'utf8')).toBe('half')
    await (await freshExports()).keepUnfinishedList(list)
    expect(existsSync(part)).toBe(false)
    expect(existsSync(list)).toBe(false)
  })
})
