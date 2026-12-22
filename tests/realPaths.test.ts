// A script is known by its real path, as a database already is, and a name that is a link stands for the file it leads to.
/// <reference path="../src/renderer/src/env.d.ts" />
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, parse, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { followLinks, launchFiles, realPath } from '../src/main/paths'
import { readTextFile, saveTextFile, writeTextFile } from '../src/main/textFiles'
import { noteRecent, noteScript, recentFiles } from '../src/renderer/src/recent'
import { handlePrototype } from './helpers/fileHandles'
import { links, temporaryFolders } from './helpers/mainFolders'

/** While `link` is set, latest.csv is a link that says so: not everybody may make one on Windows. */
const drive = vi.hoisted(() => ({ link: null as string | null }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const readlinkSync = ((path: string) =>
    drive.link !== null && String(path).endsWith('latest.csv') ? drive.link : actual.readlinkSync(path)) as typeof actual.readlinkSync
  return { ...actual, readlinkSync, default: { ...actual, readlinkSync } }
})

const windows = process.platform === 'win32'

const { dir: temporary, folder } = temporaryFolders('real')
// The temporary folder may itself be reached through a short name or a link, as on macOS and on CI.
const dir = realpathSync.native(temporary)
afterEach(() => {
  drive.link = null
  vi.restoreAllMocks()
})

const real = join(dir, 'real')
const link = join(dir, 'link')
mkdirSync(real)
writeFileSync(join(real, 'report.sql'), 'select 1')
writeFileSync(join(real, 'target.txt'), 'select 2')
// A junction needs no special rights on Windows; elsewhere it is a link to a folder.
symlinkSync(real, link, 'junction')
// A link to a file needs Developer Mode or an administrator on Windows.
if (links) symlinkSync(join(real, 'target.txt'), join(real, 'named.sql'), 'file')

describe('the real path of a script', () => {
  it('is the same for a file reached through a junction or link and by its own folder', () => {
    expect(realPath(join(link, 'report.sql'))).toBe(join(real, 'report.sql'))
    expect(realPath(join(real, 'report.sql'))).toBe(join(real, 'report.sql'))
  })

  it("is the real folder with the file's name for a file that is not there yet, as Save As names one", () => {
    expect(realPath(join(link, 'new.sql'))).toBe(join(real, 'new.sql'))
  })

  it('is the path as given when neither the file nor its folder is there', () => {
    const nowhere = join(dir, 'missing', 'gone.sql')
    expect(realPath(nowhere)).toBe(nowhere)
  })

  it.runIf(links)('is the path as given for a link to a file whose name is of another kind', () => {
    // The page tells a script from a database by the name, and report.txt would be neither.
    expect(realPath(join(real, 'named.sql'))).toBe(join(real, 'named.sql'))
  })

  it.runIf(process.platform === 'win32')('has the case the file has on disk', () => {
    expect(realPath(join(real, 'REPORT.SQL'))).toBe(join(real, 'report.sql'))
  })

  it('is what a file given on the command line is opened by, and one file is opened once', async () => {
    expect(await launchFiles([join(link, 'report.sql'), join(real, 'report.sql')], dir)).toEqual([join(real, 'report.sql')])
    expect(await launchFiles([join('link', 'report.sql')], dir)).toEqual([join(real, 'report.sql')])
  })
})

describe('a script on the recent list', () => {
  const stored = new Map<string, string>()
  beforeEach(() => {
    stored.clear()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key)
    })
    vi.stubGlobal('window', { queryWorkshop: { platform: 'win32', setRecentFiles: () => undefined } })
  })
  afterEach(() => void vi.unstubAllGlobals())

  it('is listed once, by its real path, when it was opened by another', () => {
    noteRecent('H:\\report.sql', 'sql')
    noteRecent('C:\\work\\other.sql', 'sql')
    noteScript('H:\\report.sql', '\\\\server\\home\\me\\report.sql')
    expect(recentFiles()).toEqual([
      { path: '\\\\server\\home\\me\\report.sql', kind: 'sql' },
      { path: 'C:\\work\\other.sql', kind: 'sql' }
    ])
  })

  it('opened by its real path goes to the top as before', () => {
    noteRecent('C:\\work\\a.sql', 'sql')
    noteRecent('C:\\work\\b.sql', 'sql')
    noteScript('c:\\work\\A.sql', 'C:\\work\\a.sql')
    expect(recentFiles().map((entry) => entry.path)).toEqual(['C:\\work\\a.sql', 'C:\\work\\b.sql'])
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
