// The page's state is tested here too; it is written against the API the preload script gives the page.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_GRACE_MS, SHUTDOWN_TIMEOUT_MS, stopProcess } from '../src/main/engineStop'
import type { StoppableProcess } from '../src/main/engineStop'
import { closeRisks } from '../src/renderer/src/state/closing'
import { reducer } from '../src/renderer/src/state/reducer'
import { forgetSql, initialState, saveSql } from '../src/renderer/src/state/storage'
import type { AppState, QueryTab } from '../src/renderer/src/state/model'
import { ENGINE_SHUTDOWN, ENGINE_SHUTDOWN_DONE } from '../src/shared/protocol'

/** An engine process that does what the test tells it to. */
class FakeProcess implements StoppableProcess {
  readonly sent: unknown[] = []
  killed = 0
  /** Whether killing it ends it, as it does for a process that is alive. */
  diesWhenKilled = true
  private readonly messageListeners: ((message: unknown) => void)[] = []
  private readonly exitListeners: (() => void)[] = []

  postMessage(message: unknown): void {
    this.sent.push(message)
  }
  kill(): boolean {
    this.killed++
    if (this.diesWhenKilled) this.exit()
    return this.diesWhenKilled
  }
  on(_event: 'message', listener: (message: unknown) => void): void {
    this.messageListeners.push(listener)
  }
  once(_event: 'exit', listener: () => void): void {
    this.exitListeners.push(listener)
  }
  answer(): void {
    for (const listener of this.messageListeners) listener({ type: ENGINE_SHUTDOWN_DONE })
  }
  exit(): void {
    for (const listener of this.exitListeners.splice(0)) listener()
  }
}

/** Whether a promise has settled by now. */
async function settled(promise: Promise<void>): Promise<boolean> {
  let done = false
  void promise.then(() => (done = true))
  await vi.advanceTimersByTimeAsync(0)
  return done
}

describe('stopProcess', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('asks the engine to shut down and waits for it to end, without killing it', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    expect(child.sent).toEqual([{ type: ENGINE_SHUTDOWN }])
    expect(await settled(stopped)).toBe(false)

    child.answer()
    expect(await settled(stopped)).toBe(false)
    child.exit()
    expect(await settled(stopped)).toBe(true)
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS + EXIT_GRACE_MS)
    expect(child.killed).toBe(0)
  })

  it('kills an engine that does not answer in time', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1)
    expect(child.killed).toBe(0)
    expect(await settled(stopped)).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(child.killed).toBe(1)
    expect(await settled(stopped)).toBe(true)
  })

  it('kills an engine that answered but does not end', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    child.answer()
    await vi.advanceTimersByTimeAsync(EXIT_GRACE_MS)
    expect(child.killed).toBe(1)
    expect(await settled(stopped)).toBe(true)
  })

  it('gives up on an engine that never started and so never ends', async () => {
    const child = new FakeProcess()
    child.diesWhenKilled = false
    const stopped = stopProcess(child)
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS)
    expect(child.killed).toBe(1)
    expect(await settled(stopped)).toBe(false)
    await vi.advanceTimersByTimeAsync(EXIT_GRACE_MS)
    expect(await settled(stopped)).toBe(true)
    expect(child.killed).toBe(1)
  })

  it('does not wait for an engine that is already gone', async () => {
    const child = new FakeProcess()
    child.postMessage = () => {
      throw new Error('The process is gone.')
    }
    child.kill = () => {
      throw new Error('The process is gone.')
    }
    const stopped = stopProcess(child)
    await vi.advanceTimersByTimeAsync(EXIT_GRACE_MS)
    expect(await settled(stopped)).toBe(true)
  })

  it('resolves as soon as the engine ends by itself', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    child.exit()
    expect(await settled(stopped)).toBe(true)
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS + EXIT_GRACE_MS)
    expect(child.killed).toBe(0)
  })
})

describe('the Query menu\'s item to cancel', () => {
  const platform = process.platform
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform })
    vi.doUnmock('electron')
    vi.resetModules()
  })

  /** The label of the item in the menu as it is built on a platform, without the & in it. */
  async function cancelLabel(on: NodeJS.Platform): Promise<string> {
    Object.defineProperty(process, 'platform', { value: on })
    let built: { label?: string; submenu?: { label?: string }[] }[] = []
    vi.resetModules()
    vi.doMock('electron', () => ({
      app: { getVersion: () => '0.0.0' },
      Menu: { buildFromTemplate: (template: typeof built) => template, setApplicationMenu: (menu: typeof built) => (built = menu) }
    }))
    const { installMenu } = await import('../src/main/menu')
    installMenu(() => undefined)
    const query = built.find((menu) => menu.label === '&Query')!
    return query.submenu!.map((item) => item.label?.replace('&', '') ?? '').find((label) => label.startsWith('Cancel'))!
  }

  it('names Alt+Break where there is such a key', async () => {
    expect(await cancelLabel('win32')).toBe('Cancel Executing Query (Alt+Break)')
    expect(await cancelLabel('linux')).toBe('Cancel Executing Query (Alt+Break)')
  })

  it('names no key on macOS, where the keyboard has no Break key', async () => {
    expect(await cancelLabel('darwin')).toBe('Cancel Executing Query')
  })
})

describe('closeRisks', () => {
  /** Storage that takes only so many characters per query. */
  const stored = new Map<string, string>()
  const ROOM = 20

  beforeEach(() => {
    stored.clear()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (value.length > ROOM) throw new Error('QuotaExceededError')
        stored.set(key, value)
      },
      removeItem: (key: string) => void stored.delete(key)
    })
    vi.stubGlobal('crypto', { randomUUID: () => 'first' })
  })
  afterEach(() => void vi.unstubAllGlobals())

  const tab = (changes: Partial<QueryTab> = {}): QueryTab => ({ ...initialState().tabs[0], ...changes })
  const nothing = { running: 0, exporting: 0, transactions: 0, unsaved: [] }

  it('finds nothing at risk in query windows whose text was kept', () => {
    expect(saveSql('a', 'select 1')).toBe(true)
    expect(closeRisks([tab({ id: 'a', dirty: true }), tab({ id: 'b', status: 'ok' })])).toEqual(nothing)
  })

  it('counts running queries, results being saved and open transactions', () => {
    const tabs = [
      tab({ id: 'a', status: 'running' }),
      tab({ id: 'b', exporting: 'run-1' }),
      tab({ id: 'c', status: 'ok', transaction: true }),
      tab({ id: 'd', status: 'error', transaction: true }),
      // Running again: whether its transaction is still open is not known until it ends.
      tab({ id: 'e', status: 'running', transaction: true })
    ]
    const named = tabs.map((each) => ({ ...each, title: `${each.id}.sql` }))
    const names = { running: ['a.sql', 'e.sql'], exporting: ['b.sql'], transactions: ['c.sql', 'd.sql'] }
    expect(closeRisks(named)).toEqual({ running: 2, exporting: 1, transactions: 2, unsaved: [], names })
  })

  it('names a query window whose changes did not fit in storage', () => {
    const big = 'x'.repeat(ROOM + 1)
    expect(saveSql('a', big)).toBe(false)
    expect(saveSql('b', big)).toBe(false)
    const tabs = [tab({ id: 'a', title: 'big.sql', dirty: true }), tab({ id: 'b', title: 'same as its file.sql', dirty: false })]
    expect(closeRisks(tabs)).toEqual({ ...nothing, unsaved: ['big.sql'] })

    // Text that fits after all is kept, and a closed window has nothing to lose.
    expect(saveSql('a', 'select 1')).toBe(true)
    expect(closeRisks(tabs)).toEqual(nothing)
    saveSql('a', big)
    forgetSql('a')
    expect(closeRisks(tabs)).toEqual(nothing)
  })
})

describe('a tab\'s open transaction', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
    vi.stubGlobal('crypto', { randomUUID: () => 'first' })
  })
  afterEach(() => void vi.unstubAllGlobals())

  const ran = (state: AppState, runId: string, transaction?: boolean): AppState => {
    const started = reducer(state, { type: 'runStarted', tabId: 'first', runId, now: 0 })
    const event = { type: 'runEnd' as const, tabId: 'first', runId, status: 'ok' as const, elapsedMs: 1, database: 'memory', transaction }
    return reducer(started, { type: 'engine', event, now: 1 })
  }

  it('is what the last run left behind', () => {
    let state = initialState()
    expect(state.tabs[0].transaction).toBe(false)
    state = ran(state, 'begin', true)
    expect(state.tabs[0].transaction).toBe(true)
    state = ran(state, 'commit', false)
    expect(state.tabs[0].transaction).toBe(false)
    // An engine that does not say is taken to have left none.
    state = ran(ran(state, 'begin', true), 'unknown')
    expect(state.tabs[0].transaction).toBe(false)
  })

  it('is known again after a reload, from what the engine says as the page connects, so closing asks', () => {
    // The page starts over with the windows it had; the engine still has what they left open.
    const state = reducer(initialState(), { type: 'engine', event: { type: 'transactions', tabIds: ['first'] }, now: 0 })
    expect(state.tabs[0].transaction).toBe(true)
    expect(closeRisks(state.tabs).transactions).toBe(1)
  })

  it('ends with the engine', () => {
    let state = ran(initialState(), 'begin', true)
    state = reducer(state, { type: 'newTab', id: 'second' })
    state = reducer(state, { type: 'engine', event: { type: 'fatal', text: 'The database engine stopped.' }, now: 2 })
    expect(state.tabs.map((entry) => entry.transaction)).toEqual([false, false])
  })
})
