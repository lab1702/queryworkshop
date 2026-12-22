// Saving results over a file that is there already: what it keeps, and what is in it when that is refused, fails or is cut off.
import { execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkReplaceable, endWhole, finishFile, wholeName } from '../src/main/finishFile'
import { followLinks } from '../src/main/paths'
import { writeTextFile } from '../src/main/textFiles'
import { freshExports } from './helpers/exportFiles'
import { handlePrototype } from './helpers/fileHandles'
import { links, temporaryFolders } from './helpers/mainFolders'

/** While `held` is set, no file can be renamed. */
const drive = vi.hoisted(() => ({ held: false }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const rename: typeof actual.rename = async (from, to) => {
    if (drive.held) throw Object.assign(new Error(`EPERM: rename '${String(from)}'`), { code: 'EPERM' })
    return actual.rename(from, to)
  }
  return { ...actual, rename, default: { ...actual, rename } }
})

const windows = process.platform === 'win32'

const { folder } = temporaryFolders('over')
afterEach(() => {
  drive.held = false
  vi.restoreAllMocks()
})

describe('Save Results As over a file that is there', () => {
  /** Saves as the page does, and gives what the file was written as meanwhile. */
  async function save(path: string, text: string): Promise<{ mode: number }> {
    const { startExport, writeExport, endExport } = await freshExports()
    const target = followLinks(path)
    const id = await startExport(target)
    const part = readdirSync(resolve(target, '..')).find((name) => name.endsWith('.part'))!
    const mode = statSync(join(target, '..', part)).mode & 0o777
    await writeExport(id, text)
    await endExport(id, true)
    return { mode }
  }
  const parts = (out: string): string[] => readdirSync(out).filter((name) => name.endsWith('.part'))

  it.runIf(windows)('keeps the access list and the attributes on Windows', async () => {
    const out = folder()
    const path = join(out, 'salaries.csv')
    writeFileSync(path, 'the old results, which are longer than the new ones')
    execFileSync('icacls', [path, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], { stdio: 'ignore' })
    execFileSync('attrib', ['+H', path])
    const access = (): string => execFileSync('icacls', [path], { encoding: 'utf8' })
    const before = access()
    expect(before).not.toContain('(I)')
    await save(path, 'a\n1\n')
    expect(readFileSync(path, 'utf8')).toBe('a\n1\n')
    // It used to get what the folder gives any new file, so more people could read it.
    expect(access()).toBe(before)
    expect(execFileSync('attrib', [path], { encoding: 'utf8' })).toMatch(/^\s*A?\s+H/)
    expect(parts(out)).toEqual([])
  })

  it.skipIf(windows)('keeps the permissions elsewhere, and lets nobody else read the rows meanwhile', async () => {
    const out = folder()
    const path = join(out, 'salaries.csv')
    writeFileSync(path, 'old')
    chmodSync(path, 0o600)
    expect(await save(path, 'a\n1\n')).toEqual({ mode: 0o600 })
    expect(readFileSync(path, 'utf8')).toBe('a\n1\n')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    chmodSync(path, 0o664)
    await save(path, 'a\n2\n')
    expect(statSync(path).mode & 0o777).toBe(0o664)
    expect(parts(out)).toEqual([])
  })

  it.runIf(links)('writes the file a link leads to, and leaves the link', async () => {
    const out = folder()
    const real = join(out, 'real.csv')
    writeFileSync(real, 'old')
    const link = join(out, 'latest.csv')
    symlinkSync('real.csv', link)
    await save(link, 'a\n1\n')
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readFileSync(real, 'utf8')).toBe('a\n1\n')

    // The engine is given the name that was chosen, with a part beside the file it leads to.
    writeFileSync(join(out, 'parquet.part'), 'rows')
    await finishFile(join(out, 'parquet.part'), link)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readFileSync(real, 'utf8')).toBe('rows')

    // A link to a file that is gone: that is the file to make.
    rmSync(real)
    await save(link, 'a\n2\n')
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readFileSync(real, 'utf8')).toBe('a\n2\n')
    expect(parts(out)).toEqual([])
  })

  // The superuser may write a read-only file all the same.
  it.skipIf(process.getuid?.() === 0)('says that a file is read-only, and leaves it alone', async () => {
    const out = folder()
    const path = join(out, 'results.csv')
    writeFileSync(path, 'old')
    chmodSync(path, 0o444)
    const plain = 'The file is read-only, or you do not have permission to change it.'
    await expect(checkReplaceable(path)).rejects.toThrow(plain)
    // The message used to be the system's own, about renaming a file the user never made.
    await expect(save(path, 'new')).rejects.toThrow(plain)
    chmodSync(path, 0o644)
    expect(readFileSync(path, 'utf8')).toBe('old')
    expect(parts(out)).toEqual([])
  })

  it.runIf(windows)('says that a file is open in another program, and leaves it alone', async () => {
    const out = folder()
    const path = join(out, 'results.csv')
    writeFileSync(path, 'old')
    // As Excel does: others may read the file meanwhile, but not write it.
    const holder = spawn(
      'powershell',
      ['-NoProfile', '-Command', `$f = [IO.File]::Open('${path}', 'Open', 'Read', 'Read'); 'held'; [Console]::In.ReadLine(); $f.Close()`],
      { stdio: ['pipe', 'pipe', 'ignore'] }
    )
    const ended = new Promise((done) => holder.once('exit', done))
    try {
      await new Promise((held) => holder.stdout.once('data', held))
      const plain = 'The file is open in another program, which does not let it be changed.'
      await expect(checkReplaceable(path)).rejects.toThrow(plain)
      await expect(save(path, 'new')).rejects.toThrow(plain)
      // A script is refused in the same words.
      await expect(writeTextFile(path, 'new', 'utf8')).rejects.toThrow(plain)
    } finally {
      holder.stdin.end('\n')
      await ended
    }
    expect(readFileSync(path, 'utf8')).toBe('old')
    expect(parts(out)).toEqual([])
  })

  it('has nothing against a new name or a file that can be written', async () => {
    const path = join(folder(), 'results.csv')
    await checkReplaceable(path)
    writeFileSync(path, 'old')
    await checkReplaceable(path)
    expect(readFileSync(path, 'utf8')).toBe('old')
    await expect(checkReplaceable(folder())).rejects.toThrow('not a file')
  })

  it.runIf(windows)('is not left with the start of the results when writing them over it fails', async () => {
    const out = folder()
    const path = join(out, 'results.csv')
    const part = join(out, 'finished.part')
    const fill = async (held: boolean): Promise<void> => {
      const prototype = await handlePrototype()
      const real = prototype.write
      let calls = 0
      // A disk that takes two bytes and is full from then on.
      vi.spyOn(prototype, 'write').mockImplementation(function (this: unknown, ...args: unknown[]) {
        if (calls++ > 0) {
          drive.held = held
          return Promise.reject(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }))
        }
        return real.call(this, args[0], args[1], 2, args[3])
      })
    }
    writeFileSync(path, 'old')
    writeFileSync(part, 'all of the new results')
    await fill(false)
    await finishFile(part, path)
    expect(readFileSync(path, 'utf8')).toBe('all of the new results')
    expect(readdirSync(out)).toEqual(['results.csv'])

    // Where the finished file cannot be given the name either, that is said.
    vi.restoreAllMocks()
    writeFileSync(part, 'all of the newer results')
    await fill(true)
    await expect(finishFile(part, path)).rejects.toThrow(/^ENOSPC.*The file may now hold only part of the results: save them again\.$/)
    // The whole of them is there still, for the caller or the next start to keep.
    expect(readFileSync(wholeName(part), 'utf8')).toBe('all of the newer results')
    drive.held = false
    expect(await endWhole(part, path)).toBe(true)
    expect(readFileSync(join(out, 'results (complete).csv'), 'utf8')).toBe('all of the newer results')
  })
})

describe('two saves to one file at the same time', () => {
  // A junction, which everybody may make, is a link to a folder on Windows.
  it.each(['by one name', 'by two names for its folder'])('are put there one after the other, %s', async (how) => {
    const out = folder()
    const other = join(folder(), 'link')
    symlinkSync(out, other, 'junction')
    writeFileSync(join(out, 'r.csv'), 'old')
    const parts = ['A'.repeat(20_000_000), 'B'.repeat(1000)].map((text, index) => {
      const part = join(out, `r.csv.${index}.part`)
      writeFileSync(part, text)
      return part
    })
    await Promise.all([
      finishFile(parts[0], join(out, 'r.csv')),
      finishFile(parts[1], join(how === 'by one name' ? out : other, 'r.csv'))
    ])
    // The later one, and nothing of the other.
    const text = readFileSync(join(out, 'r.csv'), 'utf8')
    expect([text.length, new Set(text).size]).toEqual([1000, 1])
    expect(readdirSync(out)).toEqual(['r.csv'])
  })
})

describe('results that were being copied over a file when the app was ended', () => {
  const results = 'n\n' + '1\n'.repeat(1000)
  /** The files as they are then, with `there` in the file that was being replaced, and the list that knows of them. */
  function interrupted(there: string): { out: string; path: string; part: string; list: string } {
    const out = folder()
    const path = join(out, 'r.csv')
    const part = `${path}.0123456789ab.part`
    const list = join(folder(), 'unfinished.json')
    writeFileSync(path, there)
    writeFileSync(wholeName(part), results)
    writeFileSync(list, JSON.stringify([[part, null, path]]))
    return { out, path, part, list }
  }

  it.each(['', results.slice(0, 700), 'something else, saved there since'])('are kept next to it by the next start', async (there) => {
    const { out, path, list } = interrupted(there)
    await (await freshExports()).keepUnfinishedList(list)
    // Never written over: what looks like the start of the results may be a shorter file saved since.
    expect(readFileSync(path, 'utf8')).toBe(there)
    expect(readdirSync(out).sort()).toEqual(['r (complete).csv', 'r.csv'])
    expect(readFileSync(join(out, 'r (complete).csv'), 'utf8')).toBe(results)
    expect(existsSync(list)).toBe(false)
  })

  it('are removed where the file has all of them already', async () => {
    const { out, path, list } = interrupted(results)
    await (await freshExports()).keepUnfinishedList(list)
    expect(readFileSync(path, 'utf8')).toBe(results)
    expect(readdirSync(out)).toEqual(['r.csv'])
  })

  it('are kept however long ago that was, and never in place of another file', async () => {
    const { out, path, part, list } = interrupted('n')
    const other = part.replace('0123456789ab', 'ba9876543210')
    writeFileSync(wholeName(other), 'other results')
    writeFileSync(join(out, 'r (complete).csv'), 'the file of someone')
    writeFileSync(list, JSON.stringify([[part, 1, path], [other, null, path]]))
    await (await freshExports()).keepUnfinishedList(list)
    expect(readFileSync(join(out, 'r (complete).csv'), 'utf8')).toBe('the file of someone')
    expect(readdirSync(out)).toHaveLength(4)
    const kept = [2, 3].map((count) => readFileSync(join(out, `r (complete ${count}).csv`), 'utf8'))
    expect(kept.sort()).toEqual([results, 'other results'].sort())
  })

  it('are kept under a name that is not too long', async () => {
    const out = folder()
    const name = 'r'.repeat(250)
    const files = await freshExports()
    const part = files.expectEnginePart(join(out, `${name}.csv`))
    writeFileSync(wholeName(part), results)
    await files.enginePartDone(part)
    const [kept] = readdirSync(out)
    expect(kept).toMatch(/^r+ \(complete\)\.csv$/)
    expect(kept).toHaveLength(255)
  })

  it('are kept as a Windows session ends, and once an engine that was copying them is gone', async () => {
    const files = await freshExports()
    await files.keepUnfinishedList(join(folder(), 'unfinished.json'))
    const out = folder()
    const path = join(out, 'r.parquet')
    const engine = {}
    const part = files.expectEnginePart(path, engine)
    writeFileSync(path, results.slice(0, 10))
    writeFileSync(wholeName(part), results)
    files.removeUnfinishedNow()
    expect(readFileSync(wholeName(part), 'utf8')).toBe(results)
    // The page hears of the engine's end too, and says it is done with the file.
    await Promise.all([files.removeEngineParts(engine), files.enginePartDone(part)])
    expect(readFileSync(join(out, 'r (complete).parquet'), 'utf8')).toBe(results)
    expect(readdirSync(out)).toHaveLength(2)
  })
})
