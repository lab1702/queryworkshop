/** The files a save as Parquet writes: the part it is made in, and the file it takes the place of. */
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shutDown } from '../src/engine/closing'
import { EngineSession } from '../src/engine/session'
import { end, inSession, quoted, rowsOf, sourceOf } from './helpers/engineSession'

// What finishing a saved file waits for, where a test has something happen meanwhile; it is finished as usual otherwise.
const finishing = vi.hoisted(() => ({ before: undefined as (() => Promise<void>) | undefined }))
vi.mock('../src/main/finishFile', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/finishFile')>()
  return {
    ...real,
    finishFile: async (part: string, path: string, moved?: () => void): Promise<void> => {
      await finishing.before?.()
      return real.finishFile(part, path, moved)
    }
  }
})

let dir: string
let session: EngineSession
let runCounter = 0
const { run, save } = inSession(() => session)

async function open(): Promise<void> {
  session = await EngineSession.open(':memory:')
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-parquet-files-'))
  await open()
})

afterEach(() => {
  finishing.before = undefined
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a Parquet export whose part path names a folder', () => {
  it('leaves the folder and what is in it, as the path comes from the page', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'qw-part-'))
    writeFileSync(join(folder, 'keep.txt'), 'kept')
    try {
      // A query window in an open transaction cannot export; the part is let go of on the way out.
      await run('begin')
      await expect(
        session.exportParquet({
          tabId: 'tab',
          runId: `export-${++runCounter}`,
          source: { sql: 'select 1', context: 'memory.main' },
          path: join(folder, 'out.parquet'),
          part: folder,
          database: 'memory'
        })
      ).rejects.toThrow()
      expect(readdirSync(folder)).toEqual(['keep.txt'])
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})

describe('a Parquet file saved over one that is there', () => {
  it('is refused before any work is done when that one cannot be written, and leaves nothing behind', async () => {
    const path = join(dir, 'out.parquet')
    writeFileSync(path, 'old')
    chmodSync(path, 0o444)
    try {
      // The query would fail if it were run again: what is said is about the file.
      const source = { ...sourceOf(await run('select 1 a')), sql: "select error('it was run')" }
      const saving = session.exportParquet({ tabId: 'tab', runId: 'save', source, path, part: `${path}.0123456789ab.part` })
      const said = await saving.then(
        () => 'saved',
        (error: Error) => error.message
      )
      // Whoever may write any file, as root may, is not refused by its mode.
      if (process.getuid?.() !== 0) {
        expect(said).toMatch(/read-only/)
        expect(said).not.toMatch(/EPERM|EACCES|\.part/)
      }
      expect(readFileSync(path, 'utf8')).toBe('old')
      expect(readdirSync(dir)).toEqual(['out.parquet'])
    } finally {
      chmodSync(path, 0o666)
    }
  })

  it('stays the same file on Windows, and keeps its permissions elsewhere', async () => {
    const path = join(dir, 'out.parquet')
    writeFileSync(path, 'old')
    if (process.platform !== 'win32') chmodSync(path, 0o600)
    const before = statSync(path)
    expect(await save('select 1 a', path)).toEqual({ rows: 1, cancelled: false })
    const now = statSync(path)
    if (process.platform === 'win32') expect(now.ino).toBe(before.ino)
    else expect(now.mode & 0o777).toBe(0o600)
    expect(rowsOf(await run(`select a from read_parquet(${quoted(path)})`))).toEqual([[1]])
    expect(readdirSync(dir)).toEqual(['out.parquet'])
  })

  it('keeps an engine that is shutting down alive while it is put in place, so that it is not left half-written', async () => {
    const path = join(dir, 'out.parquet')
    writeFileSync(path, 'old')
    let go = (): void => undefined
    let placing = (): void => undefined
    const began = new Promise<void>((resolve) => (placing = resolve))
    finishing.before = () => {
      placing()
      return new Promise((resolve) => (go = resolve))
    }
    const saving = save('select 1 a', path)
    await began
    const pending = new Set<Promise<unknown>>([saving])
    void saving.then(() => pending.delete(saving))
    const progress = vi.fn()
    const shutting = shutDown(session, pending, progress)
    await expect.poll(() => progress.mock.calls.length, { timeout: 5000 }).toBeGreaterThanOrEqual(1)
    await new Promise((resolve) => setTimeout(resolve, 200))
    const before = progress.mock.calls.length
    await expect.poll(() => progress.mock.calls.length - before, { timeout: 10_000 }).toBeGreaterThanOrEqual(2)
    go()
    expect(await saving).toEqual({ rows: 1, cancelled: false })
    await shutting
    await open()
    expect(rowsOf(await run(`select a from read_parquet(${quoted(path)})`))).toEqual([[1]])
  })

  it('is saved, and said to be, when the cancel comes as it is given its name', async () => {
    const path = join(dir, 'out.parquet')
    const source = sourceOf(await run('select 1 a'))
    const request = { tabId: 'tab', source, path, part: `${path}.0123456789ab.part` }
    finishing.before = async () => session.cancel('tab', 'late')
    expect(await session.exportParquet({ ...request, runId: 'late' })).toEqual({ rows: 1, cancelled: false })
    expect(existsSync(path)).toBe(true)
    // And where that fails, the cancel is not said to have stopped it either.
    finishing.before = async () => {
      session.cancel('tab', 'later')
      throw new Error('no such luck')
    }
    await expect(session.exportParquet({ ...request, runId: 'later' })).rejects.toThrow('no such luck')
    expect(readdirSync(dir)).toEqual(['out.parquet'])
    expect(end(await run('select 1')).status).toBe('ok')
  })
})
