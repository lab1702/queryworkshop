// What the page does about closing one query window, about names while databases are being
// reopened, and about requests that need no engine once it has stopped.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ENGINE_PORT_MESSAGE } from '../src/shared/protocol'
import type { EngineRequest } from '../src/shared/protocol'
import { initialState, reservedDatabases, tabCloseWarnings } from '../src/renderer/src/state'

// The preload script is loaded against a stand-in for Electron, to see what it asks the main process.
const electron = vi.hoisted(() => ({
  invoke: vi.fn(async (..._args: unknown[]): Promise<unknown> => true),
  exposed: {} as Record<string, unknown>
}))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (key: string, api: unknown) => void (electron.exposed[key] = api) },
  ipcRenderer: { invoke: electron.invoke, on: () => undefined, send: () => undefined, removeListener: () => undefined },
  webUtils: { getPathForFile: () => '' }
}))
import type { QueryTab, SavedDatabase, UnavailableDatabase } from '../src/renderer/src/state'

describe('closing one query window', () => {
  beforeEach(() => {
    const stored = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key)
    })
    vi.stubGlobal('crypto', { randomUUID: () => 'first' })
  })
  afterEach(() => void vi.unstubAllGlobals())

  const tab = (changes: Partial<QueryTab> = {}): QueryTab => ({ ...initialState().tabs[0], ...changes })

  it('asks about nothing when the window has no run or transaction under way', () => {
    // Its text is not asked about, even unsaved: a window that is not on a file has always closed without asking.
    expect(tabCloseWarnings(tab({ dirty: true, status: 'ok' }))).toEqual([])
  })

  it('warns that an open transaction will be rolled back', () => {
    expect(tabCloseWarnings(tab({ status: 'ok', transaction: true }))).toEqual([
      '1 query window has an open transaction. It will be rolled back.'
    ])
  })

  it('warns that a running query will be cancelled', () => {
    expect(tabCloseWarnings(tab({ status: 'running', transaction: true }))).toEqual([
      '1 query window is running a query. It will be cancelled.'
    ])
  })
})

describe('asking before one query window is closed', () => {
  it('asks the main process, which shows the system dialog, with the window and what would be lost', async () => {
    // Not the page's own confirm box, which looks like no other question the app asks.
    await import('../src/preload/index')
    const api = electron.exposed.queryWorkshop as { confirmClose(name: string, warnings: string[]): Promise<boolean> }
    const warnings = ['1 query window is running a query. It will be cancelled.']
    await expect(api.confirmClose('SQLQuery1.sql', warnings)).resolves.toBe(true)
    expect(electron.invoke).toHaveBeenCalledWith('dialog:confirmClose', 'SQLQuery1.sql', warnings)
  })
})

describe('names kept while databases are reopened', () => {
  beforeEach(() => void vi.stubGlobal('window', { queryWorkshop: { platform: 'win32' } }))
  afterEach(() => void vi.unstubAllGlobals())

  const sales: SavedDatabase = { name: 'sales', path: 'D:\\work\\sales.duckdb', readOnly: false }
  const stock: SavedDatabase = { name: 'stock', path: 'D:\\work\\stock.duckdb', readOnly: true }

  it('reserves the name of a database still being reopened', () => {
    // Before its reopening has failed, it is not yet listed as not available.
    expect(reservedDatabases([], [sales], new Set())).toEqual([{ name: 'sales', path: sales.path }])
  })

  it('lists each file once, and not one the user has forgotten', () => {
    const unavailable: UnavailableDatabase[] = [{ ...sales, path: 'd:\\WORK\\sales.duckdb', error: 'gone' }]
    expect(reservedDatabases(unavailable, [sales, stock], new Set([stock.path]))).toEqual([
      { name: 'sales', path: 'd:\\WORK\\sales.duckdb' }
    ])
  })
})

describe('requests once the engine has stopped', () => {
  let connects = 0
  let onMessage: (event: unknown) => void
  let engineExited: () => void
  let engine: (typeof import('../src/renderer/src/engineClient'))['engine']

  class FakePort {
    readonly sent: EngineRequest[] = []
    onmessage: unknown = null
    postMessage(request: EngineRequest): void {
      this.sent.push(request)
    }
    close(): void {}
  }
  const arrive = (): FakePort => {
    const port = new FakePort()
    onMessage({ source: window, data: { type: ENGINE_PORT_MESSAGE }, ports: [port] })
    return port
  }

  beforeEach(async () => {
    connects = 0
    vi.stubGlobal('crypto', { randomUUID: () => 'request' })
    vi.stubGlobal('window', {
      addEventListener: (_type: 'message', listener: (event: unknown) => void) => (onMessage = listener),
      queryWorkshop: {
        connectEngine: () => void connects++,
        onEngineExited: (callback: () => void) => (engineExited = callback)
      }
    })
    vi.resetModules()
    engine = (await import('../src/renderer/src/engineClient')).engine
  })
  afterEach(() => void vi.unstubAllGlobals())

  it('does not start a new engine to close a window or cancel a run', () => {
    engine.connect()
    arrive()
    engineExited()
    engine.send({ type: 'closeTab', tabId: 'tab' })
    engine.send({ type: 'cancel', tabId: 'tab', runId: 'run' })
    expect(connects).toBe(1)

    // A query does, and what is sent after that waits for the new engine as usual.
    engine.send({ type: 'run', tabId: 'tab', runId: 'next', sql: 'select 1' })
    engine.send({ type: 'closeTab', tabId: 'other' })
    expect(connects).toBe(2)
    expect(arrive().sent).toEqual([
      { type: 'run', tabId: 'tab', runId: 'next', sql: 'select 1' },
      { type: 'closeTab', tabId: 'other' }
    ])
  })

  it('still sends a window\'s closing while the first engine is being reached', () => {
    // After a reload, the engine that is reached may still hold the window's connection.
    engine.connect()
    engine.send({ type: 'closeTab', tabId: 'tab' })
    expect(arrive().sent).toEqual([{ type: 'closeTab', tabId: 'tab' }])
  })

  it('makes up a waiting request only after what is sent as the connection opens', () => {
    // An attach that starts the engine reserves the names of the databases being reopened, which
    // only begins as the connection opens.
    const reopening: string[] = []
    engine.onConnected = () => {
      reopening.push('sales')
      engine.send({ type: 'closeTab', tabId: 'restore' })
    }
    void engine.request(() => ({ type: 'detach', name: reopening.join() }))
    expect(arrive().sent).toEqual([
      { type: 'closeTab', tabId: 'restore' },
      { type: 'detach', name: 'sales', requestId: 'request' }
    ])
    engine.onConnected = null
  })

  it('makes up a request at once when the engine is connected', () => {
    engine.connect()
    const port = arrive()
    let made = 0
    void engine.request(() => (made++, { type: 'detach', name: 'sales' }))
    expect(made).toBe(1)
    expect(port.sent).toEqual([{ type: 'detach', name: 'sales', requestId: 'request' }])
  })
})
