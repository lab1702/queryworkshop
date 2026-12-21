// A results file saved over one that is there already, drives that stop answering or are away, how
// many queries the engine can run at once, the Edit menu, and the policy the page is built with.
import { execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse, resolve, sep } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { engineEnv } from '../src/main/engineEnv'
import { checkReplaceable, endWhole, finishFile, wholeName } from '../src/main/finishFile'
import { followLinks, realPath } from '../src/main/paths'
import { readTextFile, saveTextFile, writeTextFile } from '../src/main/textFiles'

/**
 * While `stuck` is set, removing a file waits for it, as on a drive that has stopped answering. While
 * `lost` is set, nothing in that folder can be found, as when its drive is away. While `held` is
 * set, no file can be renamed.
 */
const drive = vi.hoisted(() => ({ stuck: null as Promise<void> | null, lost: null as string | null, held: false, link: null as string | null }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  // While `link` is set, latest.csv is a link that says so: not everybody may make one on Windows.
  const readlinkSync = ((path: string) =>
    drive.link !== null && String(path).endsWith('latest.csv') ? drive.link : actual.readlinkSync(path)) as typeof actual.readlinkSync
  return { ...actual, readlinkSync, default: { ...actual, readlinkSync } }
})
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const away = (path: unknown): void => {
    if (drive.lost && String(path).startsWith(drive.lost)) throw Object.assign(new Error(`ENOENT: '${String(path)}'`), { code: 'ENOENT' })
  }
  const unlink: typeof actual.unlink = async (path) => {
    await drive.stuck
    away(path)
    return actual.unlink(path)
  }
  const rename: typeof actual.rename = async (from, to) => {
    if (drive.held) throw Object.assign(new Error(`EPERM: rename '${String(from)}'`), { code: 'EPERM' })
    away(from)
    return actual.rename(from, to)
  }
  const stat = (async (path: Parameters<typeof actual.stat>[0], options?: Parameters<typeof actual.stat>[1]) => {
    away(path)
    return actual.stat(path, options)
  }) as typeof actual.stat
  return { ...actual, unlink, rename, stat, default: { ...actual, unlink, rename, stat } }
})

const windows = process.platform === 'win32'
const root = resolve(__dirname, '..')
// index.ts cannot run outside Electron, so what it does is read from it, as in the earlier reviews.
const source = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
const excerpt = (pattern: RegExp): string => pattern.exec(source)?.[0] ?? ''

const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review13-main-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
afterEach(() => {
  drive.stuck = null
  drive.lost = null
  drive.held = false
  drive.link = null
  vi.restoreAllMocks()
})

let folders = 0
const folder = (): string => {
  const path = join(dir, String(++folders))
  mkdirSync(path)
  return path
}

type Handle = { write: (...args: unknown[]) => Promise<unknown> }

/** What every open file's write is, to be made to fail. */
async function handlePrototype(): Promise<Handle> {
  const handle = await open(join(folder(), 'prototype'), 'w')
  const prototype = Object.getPrototypeOf(handle) as Handle
  await handle.close()
  return prototype
}

/** Whether this user may make links; on Windows not everybody may. */
const links = ((): boolean => {
  try {
    symlinkSync(join(dir, 'nowhere'), join(dir, 'probe-link'))
    return true
  } catch {
    return false
  }
})()

/** The module afresh, as the list of unfinished files and what is under way are kept in it. */
async function freshExports(): Promise<typeof import('../src/main/exportFiles')> {
  vi.resetModules()
  return import('../src/main/exportFiles')
}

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

  it('goes by the file the link leads to, and is refused before anything is written', () => {
    const starting = excerpt(/ipcMain\.handle\('export:start'[\s\S]*?\n\}\)/)
    const check = starting.indexOf('await checkReplaceable(result.filePath)')
    expect(check).toBeGreaterThan(starting.indexOf('showSaveDialog'))
    // The page may go while the drive is asked, so whether it is still there is looked at after.
    expect(check).toBeLessThan(starting.indexOf('generation !== pageGeneration'))
    expect(starting).toContain('const target = followLinks(path)')
    expect(starting).toContain('expectEnginePart(target, engine)')
    expect(starting).toContain('startExport(target)')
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

describe('quitting while a results file is on a drive that has stopped answering', () => {
  it('does not wait for it without end, and has the file on the list for the next start', async () => {
    const files = await freshExports()
    const out = folder()
    const list = join(folder(), 'unfinished.json')
    await files.keepUnfinishedList(list)
    await files.startExport(join(out, 'results.csv'))
    const [part] = readdirSync(out)
    let release = (): void => undefined
    drive.stuck = new Promise((done) => (release = done))
    await files.exportsAbandoned(50)
    // Something is still under way, which the app no longer waits for.
    expect(files.exportsBusy()).toBe(true)
    expect(JSON.parse(readFileSync(list, 'utf8')).map(([listed]: [string]) => listed)).toEqual([join(out, part)])
    release()
    await vi.waitFor(() => expect(readdirSync(out)).toEqual([]))
  })

  it('does not wait without end for the engine\'s unfinished files to be removed', async () => {
    const files = await freshExports()
    files.expectEnginePart(join(folder(), 'results.parquet'))
    drive.stuck = new Promise(() => {})
    void files.removeEngineParts()
    await files.enginePartsRemoved(50)
    expect(files.removingEngineParts()).toBe(true)
  })

  it('hides the window and stops the engine without waiting for the drive', () => {
    const preparing = excerpt(/async function prepareToQuit[\s\S]*?\n\}/)
    expect(preparing).not.toContain('await abandonExports()')
    expect(preparing).toMatch(/const abandoned = exportsAbandoned\(\)[\s\S]*window\.hide\(\)\s*await stopEngine\(\)[\s\S]*await abandoned/)
    // Nor does a Windows session that ends: removing the files does not return on such a drive.
    const ending = excerpt(/function endSessionNow[\s\S]*?\n\}/)
    expect(ending.indexOf('stopEngine()')).toBeLessThan(ending.indexOf('removeUnfinishedNow()'))
  })

  it('ends the process though a thread of it still waits for the drive', async () => {
    expect(excerpt(/app\.on\('quit', \(\) => \{[\s\S]*?\n\}\)/)).toMatch(/startsWith\('FSReq'\)\)\) process\.kill\(process\.pid, 'SIGKILL'\)/)
    // What Node calls a file system call that is under way.
    const reading = open(join(dir, 'nothing-here'), 'r').catch(() => undefined)
    expect(process.getActiveResourcesInfo().some((name) => name.startsWith('FSReq'))).toBe(true)
    await reading
  })
})

describe('a half-written results file on a drive that is away at the next start', () => {
  const name = 'results.csv.0123456789ab.part'

  it('stays on the list, and is removed once the drive is back', async () => {
    const usb = folder()
    const list = join(folder(), 'unfinished.json')
    const part = join(usb, name)
    writeFileSync(part, 'half')
    writeFileSync(list, JSON.stringify([part]))
    renameSync(usb, `${usb}-away`)
    for (let start = 0; start < 2; start++) await (await freshExports()).keepUnfinishedList(list)
    // Not found is what a file on a drive that is away is too, and it used to be taken for removed.
    expect(readFileSync(list, 'utf8')).toContain(name)
    // Nor is it forgotten when Windows ends the session, which removes what it can at once.
    const files = await freshExports()
    await files.keepUnfinishedList(list)
    files.removeUnfinishedNow()
    expect(readFileSync(list, 'utf8')).toContain(name)

    renameSync(`${usb}-away`, usb)
    await (await freshExports()).keepUnfinishedList(list)
    expect(readdirSync(usb)).toEqual([])
    expect(existsSync(list)).toBe(false)
  })

  it('is given up on in the end when the drive never comes back', async () => {
    const list = join(folder(), 'unfinished.json')
    writeFileSync(list, JSON.stringify([join(dir, 'lost-drive', name)]))
    const started = Date.now()
    const now = vi.spyOn(Date, 'now')
    const first = await freshExports()
    await first.keepUnfinishedList(list)
    now.mockReturnValue(started + first.GIVE_UP_AFTER_MS / 2)
    await (await freshExports()).keepUnfinishedList(list)
    expect(existsSync(list)).toBe(true)
    now.mockReturnValue(started + first.GIVE_UP_AFTER_MS + 60_000)
    await (await freshExports()).keepUnfinishedList(list)
    expect(existsSync(list)).toBe(false)
  })

  it('does not keep the files of this run off the list while the drive does not answer', async () => {
    const out = folder()
    const list = join(folder(), 'unfinished.json')
    writeFileSync(list, JSON.stringify([join(out, name)]))
    const files = await freshExports()
    drive.stuck = new Promise(() => {})
    void files.keepUnfinishedList(list)
    const part = files.expectEnginePart(join(out, 'results.parquet'))
    await vi.waitFor(() => expect(readFileSync(list, 'utf8')).toContain(JSON.stringify(part)))
    expect(readFileSync(list, 'utf8')).toContain(name)
  })

  it('is on the list too when the drive goes while the file is being saved', async () => {
    const usb = folder()
    const list = join(folder(), 'unfinished.json')
    const files = await freshExports()
    await files.keepUnfinishedList(list)
    const kept = await files.startExport(join(usb, 'kept.csv'))
    const dropped = await files.startExport(join(usb, 'dropped.csv'))
    const parquet = files.expectEnginePart(join(usb, 'results.parquet'))
    drive.lost = usb
    await expect(files.endExport(kept, true)).rejects.toThrow('ENOENT')
    await files.endExport(dropped, false).catch(() => {})
    await files.enginePartDone(parquet)
    expect(JSON.parse(readFileSync(list, 'utf8'))).toHaveLength(3)
  })
})

describe('saving a script under a name that is a link to a file that is gone', () => {
  it.runIf(links)('makes the file the link leads to', async () => {
    const out = folder()
    const real = join(out, 'real.sql')
    const link = join(out, 'link.sql')
    symlinkSync('real.sql', link)
    // Save As gives the page the file's real name, by which it is known when it is there.
    writeFileSync(real, '')
    const known = realPath(real)
    rmSync(real)
    expect(realPath(link)).toBe(known)
    // A window can also have been left with the link's own name. This used to fail with EEXIST.
    expect(await saveTextFile(link, 'select 1;', 'utf8')).toMatchObject({ written: true })
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect((await readTextFile(real)).text).toBe('select 1;')
  })

  it.runIf(links)('removes that file, and not the link, when the save fails part-way', async () => {
    const out = folder()
    const link = join(out, 'link.sql')
    symlinkSync('real.sql', link)
    const prototype = await handlePrototype()
    vi.spyOn(prototype, 'write').mockRejectedValue(Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' }))
    await expect(writeTextFile(link, 'select 1;', 'utf8')).rejects.toThrow('ENOSPC')
    expect(readdirSync(out)).toEqual(['link.sql'])
  })

  // Windows takes the '..' out of the text of a path before it follows any link in it.
  it.runIf(links && !windows)('goes out of the folder a linked folder leads to, as the system does', () => {
    const top = folder()
    for (const name of ['out', 'data', 'data/v2']) mkdirSync(join(top, name))
    symlinkSync(join(top, 'data', 'v2'), join(top, 'out', 'current'), 'dir')
    symlinkSync(['current', '..', 'data.csv'].join(sep), join(top, 'out', 'latest.csv'))
    // Not out/data.csv, another file, which the text of the link seems to say.
    expect(followLinks(join(top, 'out', 'latest.csv'))).toBe(join(realpathSync.native(top), 'data', 'data.csv'))
  })

  it.runIf(windows)('follows one from the top of a drive on the drive it is itself on', () => {
    drive.link = '\\data\\x.csv'
    const out = folder()
    expect(followLinks(join(out, 'latest.csv'))).toBe(join(parse(realpathSync.native(out)).root, 'data', 'x.csv'))
    // Not on the drive the app was started from.
    vi.spyOn(process, 'cwd').mockReturnValue('Q:\\elsewhere')
    expect(followLinks(join(out, 'latest.csv'))).toBe(join(parse(realpathSync.native(out)).root, 'data', 'x.csv'))
  })

  it.runIf(links)('gives up on links that lead round in a circle', () => {
    const out = folder()
    symlinkSync(join(out, 'b.sql'), join(out, 'a.sql'))
    symlinkSync(join(out, 'a.sql'), join(out, 'b.sql'))
    expect(followLinks(join(out, 'a.sql'))).toBe(join(out, 'a.sql'))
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

describe('the threads of the engine process', () => {
  it('are many more than the four a few long queries would use up', () => {
    expect(engineEnv({ PATH: 'x' })).toEqual({ PATH: 'x', UV_THREADPOOL_SIZE: '64' })
    expect(engineEnv({ UV_THREADPOOL_SIZE: '8' }).UV_THREADPOOL_SIZE).toBe('64')
    // A larger number is someone's own choice.
    expect(engineEnv({ UV_THREADPOOL_SIZE: '200' }).UV_THREADPOOL_SIZE).toBe('200')
    expect(excerpt(/utilityProcess\.fork\([\s\S]*?\n {2}\}\)/)).toContain('env: engineEnv(process.env)')
  })
})

describe('the Edit menu', () => {
  interface Item {
    label?: string
    role?: string
    type?: string
    accelerator?: string
    registerAccelerator?: boolean
    submenu?: Item[]
    click?: () => void
  }
  const platform = process.platform
  const sentToFirst = vi.fn()
  let focused: object | null = {}
  let built: Item[] = []

  beforeEach(() => {
    vi.resetModules()
    vi.doMock('electron', () => ({
      app: { getVersion: () => '0' },
      BrowserWindow: { getFocusedWindow: () => focused },
      Menu: {
        buildFromTemplate: (items: Item[]) => (built = items),
        setApplicationMenu: () => undefined,
        sendActionToFirstResponder: sentToFirst
      }
    }))
  })
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform })
    vi.doUnmock('electron')
    vi.resetModules()
  })

  async function editMenu(on: string): Promise<{ items: Item[]; sent: string[] }> {
    Object.defineProperty(process, 'platform', { value: on })
    const { installMenu } = await import('../src/main/menu')
    const sent: string[] = []
    installMenu((_channel, value) => void sent.push(value))
    return { items: built.find((item) => item.role === 'editMenu')?.submenu ?? [], sent }
  }

  it.each(['win32', 'linux', 'darwin'])('asks the page to select everything, which the system cannot do in a grid (%s)', async (on) => {
    focused = {}
    const { items, sent } = await editMenu(on)
    const selectAll = items.find((item) => item.label === 'Select All')
    // Shown, but left to what has the keyboard: a grid, the editor and a text field each have their own.
    expect(selectAll).toMatchObject({ accelerator: 'CmdOrCtrl+A', registerAccelerator: false })
    selectAll?.click?.()
    expect(sent).toEqual(['selectAll'])
    // The others are the system's own, as before.
    const roles = items.flatMap((item) => (item.role ? [item.role] : []))
    expect(roles).toEqual(
      on === 'darwin'
        ? ['cut', 'copy', 'paste', 'pasteAndMatchStyle']
        : ['cut', 'copy', 'paste']
    )
  })

  it.each(['win32', 'linux', 'darwin'])('asks the page to undo, redo and delete, which the system cannot do in the editor (%s)', async (on) => {
    focused = {}
    const { items, sent } = await editMenu(on)
    const item = (label: string): Item | undefined => items.find((each) => each.label === label)
    expect(item('Undo')).toMatchObject({ accelerator: 'CmdOrCtrl+Z', registerAccelerator: false })
    expect(item('Redo')).toMatchObject({ accelerator: on === 'win32' ? 'Ctrl+Y' : 'CmdOrCtrl+Shift+Z', registerAccelerator: false })
    for (const label of ['Undo', 'Redo', 'Delete']) item(label)?.click?.()
    expect(sent).toEqual(['undo', 'redo', 'delete'])
  })

  it('leaves Cmd+A and Cmd+Z in a macOS dialog to the dialog', async () => {
    focused = null
    const { items, sent } = await editMenu('darwin')
    for (const label of ['Select All', 'Undo', 'Redo', 'Delete']) items.find((item) => item.label === label)?.click?.()
    expect(sentToFirst.mock.calls).toEqual([['selectAll:'], ['undo:'], ['redo:'], ['delete:']])
    expect(sent).toEqual([])
  })
})

describe('the Content-Security-Policy of the page', () => {
  type Transform = (html: string, context: { server?: object }) => string
  async function transform(): Promise<Transform> {
    // By a name the type checker does not follow: the file belongs to the build, not to the tests.
    const file = '../electron.vite.config.mts'
    const { default: config } = (await import(/* @vite-ignore */ file)) as {
      default: { renderer: { plugins: { name?: string; transformIndexHtml?: Transform }[] } }
    }
    return config.renderer.plugins.flat().find((plugin) => plugin.name === 'queryworkshop-csp')!.transformIndexHtml!
  }
  const page = readFileSync(join(root, 'src/renderer/index.html'), 'utf8')

  it('is in the page as it is built', async () => {
    const built = (await transform())(page, {})
    expect(built).toMatch(/<head>[\s\S]*<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; [^"]*" \/>[\s\S]*<script/)
  })

  it('stops the build when the page has no place for it', async () => {
    const add = await transform()
    // The page used to be built without a policy, and nothing said so.
    expect(() => add(page.replace('<!-- csp -->', ''), {})).toThrow('Content-Security-Policy')
    // The development server's page has none: the policy forbids what hot reload needs.
    expect(add(page, { server: {} })).not.toContain('Content-Security-Policy')
  })
})
