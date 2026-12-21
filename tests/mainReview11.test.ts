// Quitting while the engine is still writing its databases out, or opening one, and a save
// whose page goes away while its file is being made.
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { askCloseRisks, EXIT_GRACE_MS, SHUTDOWN_LIMIT_MS, SHUTDOWN_TIMEOUT_MS, stopProcess } from '../src/main/engineStop'
import type { AskableProcess, StoppableProcess } from '../src/main/engineStop'
import {
  abandonExports,
  endExport,
  ExportAbandonedError,
  exportsBusy,
  exportsOpenCount,
  startExport,
  writeExport
} from '../src/main/exportFiles'
import { closeWarnings, NO_RISKS, readCloseRisks, withDatabases, withEngineRisks } from '../src/shared/closing'
import {
  ENGINE_CLOSE_RISKS,
  ENGINE_CLOSE_RISKS_ANSWER,
  ENGINE_SHUTDOWN_DONE,
  ENGINE_SHUTDOWN_PROGRESS
} from '../src/shared/protocol'

const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review11-main-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let folders = 0
const folder = (): string => {
  const path = join(dir, String(++folders))
  mkdirSync(path)
  return path
}

/** An engine process that does what the test tells it to. */
class FakeProcess implements StoppableProcess, AskableProcess {
  readonly sent: unknown[] = []
  killed = 0
  private readonly messageListeners = new Set<(message: unknown) => void>()
  private readonly exitListeners = new Set<() => void>()

  postMessage(message: unknown): void {
    this.sent.push(message)
  }
  kill(): boolean {
    this.killed++
    this.exit()
    return true
  }
  on(event: 'message' | 'exit', listener: (message: unknown) => void): void {
    if (event === 'message') this.messageListeners.add(listener)
    else this.exitListeners.add(listener as () => void)
  }
  once(_event: 'exit', listener: () => void): void {
    this.exitListeners.add(listener)
  }
  off(event: 'message' | 'exit', listener: (message: unknown) => void): void {
    if (event === 'message') this.messageListeners.delete(listener)
    else this.exitListeners.delete(listener as () => void)
  }
  say(message: unknown): void {
    for (const listener of [...this.messageListeners]) listener(message)
  }
  exit(): void {
    const listeners = [...this.exitListeners]
    this.exitListeners.clear()
    for (const listener of listeners) listener()
  }
}

async function settled(promise: Promise<void>): Promise<boolean> {
  let done = false
  void promise.then(() => (done = true))
  await vi.advanceTimersByTimeAsync(0)
  return done
}

describe('stopping an engine that is still writing its databases out', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  const progress = { type: ENGINE_SHUTDOWN_PROGRESS }

  it('is not killed while it goes on saying it is at work, however long that takes', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    // A minute of checkpointing, said every second: it used to be killed at five seconds.
    for (let second = 0; second < 60; second++) {
      await vi.advanceTimersByTimeAsync(1000)
      child.say(progress)
    }
    expect(child.killed).toBe(0)
    child.say({ type: ENGINE_SHUTDOWN_DONE })
    child.exit()
    expect(await settled(stopped)).toBe(true)
    expect(child.killed).toBe(0)
  })

  it('is killed once it stops saying so', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    await vi.advanceTimersByTimeAsync(4000)
    child.say(progress)
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1)
    expect(child.killed).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(child.killed).toBe(1)
    expect(await settled(stopped)).toBe(true)
  })

  it('is killed at the limit even if it goes on saying so', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    let elapsed = 0
    while (child.killed === 0 && elapsed < SHUTDOWN_LIMIT_MS + 10_000) {
      await vi.advanceTimersByTimeAsync(1000)
      elapsed += 1000
      child.say(progress)
    }
    expect(child.killed).toBe(1)
    expect(elapsed).toBe(SHUTDOWN_LIMIT_MS)
    expect(await settled(stopped)).toBe(true)
  })

  it('gets no more time for it once hurried, as when Windows is ending the session', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    for (let second = 0; second < 30; second++) {
      await vi.advanceTimersByTimeAsync(1000)
      child.say(progress)
    }
    stopped.hurry()
    for (let second = 0; second < SHUTDOWN_TIMEOUT_MS / 1000 - 1; second++) {
      await vi.advanceTimersByTimeAsync(1000)
      child.say(progress)
    }
    expect(child.killed).toBe(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(child.killed).toBe(1)
    expect(await settled(stopped)).toBe(true)
  })

  it('is not given more time by being hurried', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1000)
    stopped.hurry()
    await vi.advanceTimersByTimeAsync(1000)
    expect(child.killed).toBe(1)
    expect(await settled(stopped)).toBe(true)
  })

  it('is only waited for to end once it has closed its databases, whatever it says after', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    child.say({ type: ENGINE_SHUTDOWN_DONE })
    child.say(progress)
    await vi.advanceTimersByTimeAsync(EXIT_GRACE_MS)
    expect(child.killed).toBe(1)
    expect(await settled(stopped)).toBe(true)
  })
})

describe('the database files being opened or closed, as closing asks about them', () => {
  it('are asked of the engine quickly, and read from its answer', async () => {
    const child = new FakeProcess()
    const answer = askCloseRisks(child, 1000, true)
    expect(child.sent).toEqual([{ type: ENGINE_CLOSE_RISKS, id: expect.any(Number), quick: true }])
    const { id } = child.sent[0] as { id: number }
    child.say({ type: ENGINE_CLOSE_RISKS_ANSWER, id, running: 0, exporting: 0, transactions: 0, databases: 1 })
    expect(readCloseRisks(await answer)).toEqual({ ...NO_RISKS, databases: 1 })
  })

  it('are put into what the page said, and named in the question', () => {
    const risks = withDatabases({ ...NO_RISKS, running: 1 }, 1)
    expect(risks).toEqual({ ...NO_RISKS, running: 1, databases: 1 })
    expect(closeWarnings(risks)).toEqual([
      '1 query window is running a query. It will be cancelled.',
      'A database file is being opened or closed. Query Workshop cannot stop that part-way, so it finishes it before it quits, which can take a while.'
    ])
    expect(closeWarnings(withDatabases(NO_RISKS, 2))[0]).toMatch(/^2 database files are being opened or closed\./)
    // None being opened or closed adds nothing, and the page's answer stays as it was.
    expect(withDatabases(NO_RISKS, 0)).toBe(NO_RISKS)
    expect(closeWarnings(withDatabases(NO_RISKS, 0))).toEqual([])
  })

  it('are kept when the engine answers for a page that could not count its transactions', () => {
    const page = { ...NO_RISKS, transactionsUnknown: true as const }
    expect(withEngineRisks(page, { ...NO_RISKS, databases: 1 })).toEqual({ ...NO_RISKS, databases: 1 })
  })
})

describe('a save whose page goes away while its file is being made', () => {
  it('is ended with the page, and nothing is left open or behind', async () => {
    const out = folder()
    // The page crashes or is reloaded before the file has been made, as on a slow network drive.
    const starting = startExport(join(out, 'results.csv'))
    expect(exportsBusy()).toBe(true)
    expect(exportsOpenCount()).toBe(1)
    await abandonExports()
    await expect(starting).rejects.toBeInstanceOf(ExportAbandonedError)
    // It used to be opened after the page was gone: closing warned of a save, and the part file stayed.
    expect(exportsOpenCount()).toBe(0)
    expect(exportsBusy()).toBe(false)
    expect(readdirSync(out)).toEqual([])
  })

  it('leaves alone a save the next page starts meanwhile', async () => {
    const out = folder()
    const old = startExport(join(out, 'old.csv'))
    const abandoning = abandonExports()
    const fresh = startExport(join(out, 'new.csv'))
    await abandoning
    await expect(old).rejects.toBeInstanceOf(ExportAbandonedError)
    const id = await fresh
    await writeExport(id, 'a\n')
    await endExport(id, true)
    expect(readdirSync(out)).toEqual(['new.csv'])
    expect(exportsBusy()).toBe(false)
  })
})

describe('quitting while a save is still making its file', () => {
  type ExportFiles = typeof import('../src/main/exportFiles')
  /** Lets the file being made be made, as a network drive does once it answers again. */
  let answer: () => void = () => {}
  let files: ExportFiles

  beforeEach(async () => {
    const drive = new Promise<void>((resolve) => (answer = resolve))
    // A drive that does not answer: a file is made on it only once the test says so.
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const real = await importOriginal<typeof import('node:fs/promises')>()
      return { ...real, open: (...args: Parameters<typeof real.open>) => drive.then(() => real.open(...args)) }
    })
    vi.resetModules()
    files = await import('../src/main/exportFiles')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.doUnmock('node:fs/promises')
    vi.resetModules()
  })

  it('does not wait for the drive to answer, and the file is removed once it is made', async () => {
    const out = folder()
    const starting = files.startExport(join(out, 'results.csv'))
    void starting.catch(() => {})
    let abandoned = false
    void files.abandonExports().then(() => (abandoned = true))
    await vi.advanceTimersByTimeAsync(files.ABANDON_START_WAIT_MS - 1)
    expect(abandoned).toBe(false)
    // Quitting used to wait here for as long as the drive took, with the window still up.
    await vi.advanceTimersByTimeAsync(1)
    expect(abandoned).toBe(true)
    // The drive answers later: the file is made, and removed again at once, as the page is gone.
    vi.useRealTimers()
    answer()
    await expect(starting).rejects.toBeInstanceOf(files.ExportAbandonedError)
    expect(readdirSync(out)).toEqual([])
    expect(files.exportsOpenCount()).toBe(0)
  })

  it('still waits for a file that is made in time, and removes it before going on', async () => {
    const out = folder()
    const starting = files.startExport(join(out, 'results.csv'))
    void starting.catch(() => {})
    const abandoning = files.abandonExports()
    answer()
    vi.useRealTimers()
    await abandoning
    expect(readdirSync(out)).toEqual([])
    expect(files.exportsBusy()).toBe(false)
    await expect(starting).rejects.toBeInstanceOf(files.ExportAbandonedError)
  })
})
