// Results files on a drive that has stopped answering or is away, while quitting and at the next start.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { drivesHoldTheEnd } from '../src/main/closeFlow'
import { freshExports } from './helpers/exportFiles'
import { temporaryFolders } from './helpers/mainFolders'

/**
 * While `stuck` is set, removing a file waits for it, as on a drive that has stopped answering. While
 * `lost` is set, nothing in that folder can be found, as when its drive is away.
 */
const drive = vi.hoisted(() => ({ stuck: null as Promise<void> | null, lost: null as string | null }))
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
    away(from)
    return actual.rename(from, to)
  }
  const stat = (async (path: Parameters<typeof actual.stat>[0], options?: Parameters<typeof actual.stat>[1]) => {
    away(path)
    return actual.stat(path, options)
  }) as typeof actual.stat
  return { ...actual, unlink, rename, stat, default: { ...actual, unlink, rename, stat } }
})

const { dir, folder } = temporaryFolders('drives')
afterEach(() => {
  drive.stuck = null
  drive.lost = null
  vi.restoreAllMocks()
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

  it('ends the process though a thread of it still waits for the drive', async () => {
    // What Node calls a file system call that is under way.
    const reading = open(join(dir, 'nothing-here'), 'r').catch(() => undefined)
    expect(drivesHoldTheEnd('linux', process.getActiveResourcesInfo())).toBe(true)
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
