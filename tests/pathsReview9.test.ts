// Findings of the ninth review: a script is known by its real path, as a database already is.
/// <reference path="../src/renderer/src/env.d.ts" />
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { launchFiles, realPath } from '../src/main/paths'
import { noteRecent, noteScript, recentFiles } from '../src/renderer/src/recent'

// The temporary folder may itself be reached through a short name or a link, as on macOS and on CI.
const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-real-')))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const real = join(dir, 'real')
const link = join(dir, 'link')
mkdirSync(real)
writeFileSync(join(real, 'report.sql'), 'select 1')
writeFileSync(join(real, 'target.txt'), 'select 2')
// A junction needs no special rights on Windows; elsewhere it is a link to a folder.
symlinkSync(real, link, 'junction')
// A link to a file needs Developer Mode or an administrator on Windows.
const fileLinks = ((): boolean => {
  try {
    symlinkSync(join(real, 'target.txt'), join(real, 'named.sql'), 'file')
    return true
  } catch {
    return false
  }
})()

const source = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')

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

  it.runIf(fileLinks)('is the path as given for a link to a file whose name is of another kind', () => {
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

describe('the main process', () => {
  const main = source('../src/main/index.ts')
  const handler = (channel: string): string => new RegExp(`ipcMain\\.handle\\('${channel}'[\\s\\S]*?\\n\\}\\)`).exec(main)?.[0] ?? ''

  it('answers the Open and Save As dialogs with real paths', () => {
    expect(handler('dialog:open')).toMatch(/result\.filePaths\.map\(realPath\)/)
    expect(handler('dialog:saveScript')).toMatch(/realPath\(result\.filePath\)/)
  })

  it('reads a script with its real path, for a dropped file and one kept from an earlier session', () => {
    expect(handler('file:read')).toMatch(/return \{ \.\.\.file, path: realPath\(path\) \}/)
  })
})

describe('a script in the page', () => {
  const app = source('../src/renderer/src/App.tsx')
  const openScript = /const openScript = useCallback[\s\S]*?\n {2}\}, \[\]\)/.exec(app)?.[0] ?? ''

  it('is looked for among the open windows again by the path it was read by', () => {
    expect(openScript).toMatch(/const path = file\.path \?\? given\s+if \(keyOf\(path\) !== key\) \{\s+if \(openIn\(path\) \|\| opening\.current\.has\(keyOf\(path\)\)\) return beingOpened\(\)/)
    expect(openScript).toMatch(/openedFile\(path, file\)/)
    expect(openScript).toMatch(/noteScript\(given, path\)/)
  })

  it('kept from an earlier session takes its real path when it is read again', () => {
    expect(app).toMatch(/openedFile\(file\.path \?\? kept\.path, file\)/)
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
