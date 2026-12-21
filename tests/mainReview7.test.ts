import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { relaunchArgs, requestedPaths } from '../src/main/paths'

type ExportFiles = typeof import('../src/main/exportFiles')

const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review7-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A folder of its own for each test, so what is left in it is that test's doing. */
let folders = 0
const folder = (): string => {
  const path = join(dir, String(++folders))
  mkdirSync(path)
  return path
}

/** The list of unfinished files as it is on disk, or null if there is none. */
const listed = (path: string): string[] | null =>
  existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as [string][]).map(([part]) => part) : null

const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')

// The list lives in the module, so each test starts with a new one, as each run of the app does.
let files: ExportFiles
beforeEach(async () => {
  vi.resetModules()
  files = await import('../src/main/exportFiles')
})

describe('starting the app while it is quitting', () => {
  it('passes on the files that were asked for, as full paths, and no switches', () => {
    const cwd = folder()
    expect(requestedPaths(['--allow-file-access-from-files', 'a.sql', '', join(cwd, 'b.duckdb'), 'file:///tmp/c.sql'], cwd)).toEqual([
      resolve(cwd, 'a.sql'),
      join(cwd, 'b.duckdb'),
      'file:///tmp/c.sql'
    ])
  })

  it('starts the new instance with its own switches and, in development, the app folder first', () => {
    const own = ['--inspect=9229', '/home/me/open-at-start.sql', '--', '--lang=de']
    expect(relaunchArgs(own, null, ['/a.sql'])).toEqual(['--inspect=9229', '--lang=de', '/a.sql'])
    expect(relaunchArgs(own, '/dev/queryworkshop', ['/a.sql', '/b.duckdb'])).toEqual([
      '--inspect=9229',
      '--lang=de',
      '/dev/queryworkshop',
      '/a.sql',
      '/b.duckdb'
    ])
  })

  it('has a new instance started instead of dropping what was asked for', () => {
    // index.ts cannot run outside Electron, so what it does with a late request is read from it.
    const handler = /app\.on\('second-instance'[\s\S]*?\n\}\)/.exec(source)?.[0] ?? ''
    expect(handler).toMatch(/if \(quitting \|\| quitDecided\) \{\s*(?:\/\/.*\s*)*relaunchLater\(/)
    const openFile = /app\.on\('open-file'[\s\S]*?\n\}\)/.exec(source)?.[0] ?? ''
    expect(openFile).toContain('relaunchLater(')
    expect(source).toMatch(/app\.on\('will-quit'[\s\S]*?relaunchNow\(\)/)
    expect(source).toMatch(/const args = relaunchArgs\([\s\S]*?app\.relaunch\(appImage \? \{ args, execPath: appImage \} : \{ args \}\)/)
  })
})

describe('a page that does not answer in time when the app is closed', () => {
  it('is not taken to have nothing at risk: the user is asked', () => {
    const asking = /function closeRisks[\s\S]*?\n\}/.exec(source)?.[0] ?? ''
    // The timer used to resolve as a page that is gone does: nothing at risk, and closed without a word.
    expect(asking).not.toMatch(/setTimeout\(gone,/)
    expect(asking).toMatch(/setTimeout\(\(\) => done\(null\), CLOSE_ANSWER_MS\)/)
    const ask = /async function askToClose[\s\S]*?\n\}/.exec(source)?.[0] ?? ''
    expect(ask).toMatch(/if \(risks === null\) warnings\.unshift\(NO_ANSWER_WARNING\)/)
  })
})

describe('a Windows session that ends', () => {
  it('starts the orderly quit when asked, and cleans up at once when it ends', () => {
    // Only the handler itself is looked in: a match that ran on would find a later app.quit() of the file's.
    const asked = /window\.on\('query-session-end', \(event\) => \{[\s\S]*?\n {2}\}\)/.exec(source)?.[0] ?? ''
    expect(asked).toMatch(/event\.preventDefault\(\)\s*app\.quit\(\)\s*\}\)$/)
    expect(source).toMatch(/window\.on\('session-end', \(\) => endSessionNow\(\)\)/)
    const ending = /function endSessionNow[\s\S]*?\n\}/.exec(source)?.[0] ?? ''
    expect(ending).toContain('removeUnfinishedNow()')
    expect(ending).toContain('stopEngine()')
    expect(source).toMatch(/keepUnfinishedList\(join\(app\.getPath\('userData'\)/)
  })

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
