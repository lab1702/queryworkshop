// The page's end of the connection to the engine process, with the engine and the main process played by the test.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ENGINE_PORT_MESSAGE } from '../src/shared/protocol'
import type { EngineEvent, EngineRequest } from '../src/shared/protocol'

type Engine = (typeof import('../src/renderer/src/engineClient'))['engine']

/** The page's end of a port, as the engine process sees it. */
class FakePort {
  readonly sent: EngineRequest[] = []
  closed = false
  onmessage: ((message: { data: EngineEvent }) => void) | null = null

  postMessage(request: EngineRequest): void {
    this.sent.push(request)
  }
  close(): void {
    this.closed = true
  }
  /** The engine says something. */
  say(event: EngineEvent): void {
    this.onmessage?.({ data: event })
  }
}

const STOPPED = 'The database engine stopped unexpectedly. Run a query to restart it.'

let engine: Engine
let connects = 0
let onMessage: (event: unknown) => void
let engineExited: () => void

/** The main process hands the page a port to a new engine process. */
function arrive(): FakePort {
  const port = new FakePort()
  onMessage({ source: window, data: { type: ENGINE_PORT_MESSAGE }, ports: [port] })
  return port
}

const run = (runId: string): EngineRequest => ({ type: 'run', tabId: 'tab', runId, sql: 'select 1' })
const requestIds = (port: FakePort): string[] => port.sent.map((request) => ('requestId' in request ? request.requestId : request.type))

beforeEach(async () => {
  connects = 0
  let ids = 0
  vi.stubGlobal('crypto', { randomUUID: () => `request-${++ids}` })
  vi.stubGlobal('window', {
    addEventListener: (_type: 'message', listener: (event: unknown) => void) => (onMessage = listener),
    querywright: {
      connectEngine: () => void connects++,
      onEngineExited: (callback: () => void) => (engineExited = callback)
    }
  })
  // The client is made as its module loads, against the window of that moment.
  vi.resetModules()
  engine = (await import('../src/renderer/src/engineClient')).engine
})
afterEach(() => void vi.unstubAllGlobals())

describe('the connection to the engine', () => {
  it('is asked for once, and holds requests until it is there', () => {
    engine.connect()
    engine.send(run('one'))
    engine.send(run('two'))
    expect(connects).toBe(1)

    const port = arrive()
    expect(port.sent).toEqual([run('one'), run('two')])
    engine.send(run('three'))
    engine.connect()
    expect(port.sent).toEqual([run('one'), run('two'), run('three')])
    expect(connects).toBe(1)
  })

  it('carries what is sent as it opens ahead of the requests that waited for it', () => {
    engine.send(run('waiting'))
    engine.onConnected = () => engine.send({ type: 'refreshCatalog' })
    const port = arrive()
    expect(port.sent).toEqual([{ type: 'refreshCatalog' }, run('waiting')])
  })

  it('ignores a message that is not a port from this window', () => {
    const connected = vi.fn()
    engine.onConnected = connected
    onMessage({ source: {}, data: { type: ENGINE_PORT_MESSAGE }, ports: [new FakePort()] })
    onMessage({ source: window, data: { type: 'something else' }, ports: [new FakePort()] })
    onMessage({ source: window, data: { type: ENGINE_PORT_MESSAGE }, ports: [] })
    expect(connected).not.toHaveBeenCalled()
  })

  it('answers each request with the engine\'s reply to it', async () => {
    const port = arrive()
    const attached = engine.request<{ name: string }>({ type: 'attach', path: 'C:\\data\\sales.duckdb', readOnly: false, create: false })
    const refused = engine.request({ type: 'detach', name: 'memory' })
    const formatted = engine.format('select  1')
    expect(requestIds(port)).toEqual(['request-1', 'request-2', 'request-3'])

    port.say({ type: 'reply', requestId: 'request-2', ok: false, error: 'Cannot detach "memory".' })
    port.say({ type: 'reply', requestId: 'request-1', ok: true, value: { name: 'sales' } })
    port.say({ type: 'formatted', requestId: 'request-3', sql: 'SELECT 1;', problems: [] })
    await expect(attached).resolves.toEqual({ name: 'sales' })
    await expect(refused).rejects.toThrow('Cannot detach "memory".')
    await expect(formatted).resolves.toEqual({ sql: 'SELECT 1;', problems: [] })
  })

  it('passes on what the engine says about runs, and keeps its answers to requests to itself', () => {
    const heard: EngineEvent[] = []
    const unsubscribe = engine.subscribe((event) => heard.push(event))
    const port = arrive()
    void engine.format('select 1')
    const ready: EngineEvent = { type: 'ready', duckdbVersion: 'v1', database: 'memory' }
    port.say(ready)
    port.say({ type: 'formatted', requestId: 'request-1', sql: 'SELECT 1;', problems: [] })
    port.say({ type: 'reply', requestId: 'nobody', ok: true, value: null })
    expect(heard).toEqual([ready])

    unsubscribe()
    port.say(ready)
    expect(heard).toEqual([ready])
  })
})

describe('the engine process ending', () => {
  it('tells the page, and settles everything that was waiting for an answer', async () => {
    const heard: EngineEvent[] = []
    engine.subscribe((event) => heard.push(event))
    const port = arrive()
    const attached = engine.request({ type: 'attach', path: 'C:\\data\\sales.duckdb', readOnly: false, create: false })
    const formatted = engine.format('select  1')

    engineExited()
    expect(port.closed).toBe(true)
    expect(heard).toEqual([{ type: 'fatal', text: STOPPED }])
    await expect(attached).rejects.toThrow(STOPPED)
    // The script comes back as it was, with the reason.
    await expect(formatted).resolves.toEqual({ sql: 'select  1', problems: [STOPPED] })
  })

  it('starts a new engine with the next request, which gets only what was sent after', () => {
    const first = arrive()
    engine.send(run('one'))
    engineExited()
    expect(connects).toBe(0)

    engine.send(run('two'))
    engine.send(run('three'))
    expect(connects).toBe(1)
    expect(first.sent).toEqual([run('one')])
    const second = arrive()
    expect(second.sent).toEqual([run('two'), run('three')])
  })

  it('drops the requests that were waiting for it to start, and settles them too', async () => {
    const waiting = engine.request({ type: 'detach', name: 'sales' })
    const formatted = engine.format('select  1')
    engine.send(run('never'))
    expect(connects).toBe(1)

    engineExited()
    await expect(waiting).rejects.toThrow(STOPPED)
    await expect(formatted).resolves.toEqual({ sql: 'select  1', problems: [STOPPED] })

    // Asked for again, since the one that was on its way is gone.
    engine.send(run('next'))
    expect(connects).toBe(2)
    expect(arrive().sent).toEqual([run('next')])
  })

  it('opens the next connection as it did the first, so the databases can be opened again', () => {
    const connected = vi.fn(() => engine.send({ type: 'refreshCatalog' }))
    engine.onConnected = connected
    arrive()
    engineExited()
    engine.send(run('after'))
    const second = arrive()
    expect(connected).toHaveBeenCalledTimes(2)
    expect(second.sent).toEqual([{ type: 'refreshCatalog' }, run('after')])
  })

  it('settles a request once: an answer the old engine never gave does not reach the new one\'s', async () => {
    const first = arrive()
    const lost = engine.request({ type: 'detach', name: 'sales' })
    engineExited()
    await expect(lost).rejects.toThrow(STOPPED)

    const second = arrive()
    const heard: EngineEvent[] = []
    engine.subscribe((event) => heard.push(event))
    // The port of the engine that ended was closed; what it might still say is for nobody.
    expect(first.closed).toBe(true)
    second.say({ type: 'reply', requestId: 'request-1', ok: true, value: null })
    expect(heard).toEqual([])
  })

  it('closes the port it had when a new one arrives', () => {
    const first = arrive()
    const second = arrive()
    expect(first.closed).toBe(true)
    engine.send(run('one'))
    expect(first.sent).toEqual([])
    expect(second.sent).toEqual([run('one')])
  })
})

describe('an engine that could not open its database', () => {
  it('settles what was waiting, with what it said', async () => {
    const heard: EngineEvent[] = []
    engine.subscribe((event) => heard.push(event))
    const port = arrive()
    const attached = engine.request({ type: 'attach', path: 'C:\\data\\sales.duckdb', readOnly: false, create: false })
    const formatted = engine.format('select  1')
    port.say({ type: 'fatal', text: 'Could not start DuckDB.' })
    expect(heard).toEqual([{ type: 'fatal', text: 'Could not start DuckDB.' }])
    await expect(attached).rejects.toThrow('Could not start DuckDB.')
    await expect(formatted).resolves.toEqual({ sql: 'select  1', problems: ['Could not start DuckDB.'] })
  })
})
