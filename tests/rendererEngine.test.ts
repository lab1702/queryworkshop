// The page's end of the connection to the engine process, with the engine and the main process played by the test.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ENGINE_PORT_MESSAGE } from '../src/shared/protocol'
import type { EngineEnd, EngineEvent, EngineRequest } from '../src/shared/protocol'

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
let engineExited: (why?: string, cause?: EngineEnd) => void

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
    queryWorkshop: {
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
    engine.onConnected = () => engine.send({ type: 'refreshCatalog', requestId: 'refresh' })
    const port = arrive()
    expect(port.sent).toEqual([{ type: 'refreshCatalog', requestId: 'refresh' }, run('waiting')])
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

  it('knows every query window the page has asked the engine about, also before the port is there', () => {
    engine.send(run('one'))
    void engine.request({ type: 'useDatabase', tabId: 'used', database: 'memory' })
    void engine.format('select 1')
    engine.send({ type: 'refreshCatalog', requestId: 'refresh' })
    expect([...engine.addressedTabs]).toEqual(['tab'])
    arrive()
    // A request waiting for the port is made up as it is sent, and counts from then.
    expect([...engine.addressedTabs].sort()).toEqual(['tab', 'used'])
    engine.send({ type: 'closeTab', tabId: 'closed' })
    expect(engine.addressedTabs.has('closed')).toBe(true)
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
    expect(heard).toEqual([{ type: 'fatal', text: STOPPED, stopped: true }])
    await expect(attached).rejects.toThrow(STOPPED)
    // The script comes back as it was, with the reason.
    await expect(formatted).resolves.toEqual({ sql: 'select  1', problems: [{ text: STOPPED }] })
  })

  it('says so in other words where DuckDB could not go on, and starts none before it is needed', () => {
    const heard: EngineEvent[] = []
    engine.subscribe((event) => heard.push(event))
    const port = arrive()
    // The engine ends once the page has heard what it said before: that is not for the page itself.
    port.say({ type: 'ending' })
    expect(port.sent).toEqual([{ type: 'endingHeard' }])
    expect(heard).toEqual([])
    engineExited('exit code 1', 'invalidated')
    expect(heard).toEqual([{ type: 'fatal', text: expect.stringMatching(/^DuckDB met an error .* Run a query to restart it\.$/), stopped: true }])
    expect(connects).toBe(0)
  })

  it('starts the next one at once where the user had it restarted', () => {
    const heard: EngineEvent[] = []
    engine.subscribe((event) => heard.push(event))
    arrive()
    engineExited('exit code 1', 'asked')
    expect(heard).toEqual([{ type: 'fatal', text: expect.stringMatching(/restarted, as you asked/), stopped: true, restarted: true }])
    expect(connects).toBe(1)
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
    await expect(formatted).resolves.toEqual({ sql: 'select  1', problems: [{ text: STOPPED }] })

    // Not asked for again: the main process still answers the one that was on its way, with a new engine.
    engine.send(run('next'))
    expect(connects).toBe(1)
    expect(arrive().sent).toEqual([run('next')])
  })

  it('asks for one connection when the engine ends while the page waits for it, and its port is live', () => {
    const connected = vi.fn()
    engine.onConnected = connected
    engine.send(run('one'))
    engineExited()
    // A run made meanwhile, and the stop of it, both wait for the port on its way.
    engine.send(run('two'))
    engine.send({ type: 'cancel', tabId: 'tab', runId: 'two' })
    expect(connects).toBe(1)

    const port = arrive()
    expect(connected).toHaveBeenCalledTimes(1)
    expect(port.sent).toEqual([run('two'), { type: 'cancel', tabId: 'tab', runId: 'two' }])
    // The port is to an engine that is alive: what is sent after reaches it, stops and closed windows too.
    engine.send({ type: 'cancel', tabId: 'tab', runId: 'three' })
    engine.send({ type: 'closeTab', tabId: 'tab' })
    expect(port.sent.slice(2)).toEqual([{ type: 'cancel', tabId: 'tab', runId: 'three' }, { type: 'closeTab', tabId: 'tab' }])
    expect(port.closed).toBe(false)
    expect(connects).toBe(1)
  })

  it('takes a port that comes after the engine ended, with nothing asked of it meanwhile, as live', () => {
    engine.connect()
    engineExited()
    // Only about the engine that died: dropped, and no new engine is asked for.
    engine.send({ type: 'closeTab', tabId: 'gone' })
    expect(connects).toBe(1)

    const port = arrive()
    expect(port.sent).toEqual([])
    engine.send({ type: 'cancel', tabId: 'tab', runId: 'one' })
    engine.send({ type: 'closeTab', tabId: 'tab' })
    expect(port.sent).toEqual([{ type: 'cancel', tabId: 'tab', runId: 'one' }, { type: 'closeTab', tabId: 'tab' }])
  })

  it('drops a stop or a closed window sent after the engine ended, and starts no engine for it', () => {
    arrive()
    engineExited()
    engine.send({ type: 'cancel', tabId: 'tab', runId: 'one' })
    engine.send({ type: 'closeTab', tabId: 'tab' })
    expect(connects).toBe(0)
    engine.send(run('two'))
    expect(connects).toBe(1)
    expect(arrive().sent).toEqual([run('two')])
  })

  it('opens the next connection as it did the first, so the databases can be opened again', () => {
    const connected = vi.fn(() => engine.send({ type: 'refreshCatalog', requestId: 'refresh' }))
    engine.onConnected = connected
    arrive()
    engineExited()
    engine.send(run('after'))
    const second = arrive()
    expect(connected).toHaveBeenCalledTimes(2)
    expect(second.sent).toEqual([{ type: 'refreshCatalog', requestId: 'refresh' }, run('after')])
  })

  it('settles a request once: an answer the old engine never gave does not reach the new one\'s', async () => {
    const first = arrive()
    const lost = engine.request({ type: 'detach', name: 'sales' })
    engineExited()
    await expect(lost).rejects.toThrow(STOPPED)
    // The port of the engine that ended was closed; what it might still say is for nobody.
    expect(first.closed).toBe(true)

    engine.send(run('restart'))
    const second = arrive()
    let settled = false
    const asked = engine.request<string>({ type: 'detach', name: 'other' }).finally(() => (settled = true))
    expect(requestIds(second)).toEqual(['run', 'request-2'])

    // An answer under the first request's id settles nothing, and is not taken for the new request's.
    second.say({ type: 'reply', requestId: 'request-1', ok: false, error: 'stale' })
    await new Promise((resolve) => setTimeout(resolve))
    expect(settled).toBe(false)

    second.say({ type: 'reply', requestId: 'request-2', ok: true, value: 'other' })
    await expect(asked).resolves.toBe('other')
    expect(settled).toBe(true)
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

describe('requests once the engine has stopped', () => {
  beforeEach(() => void vi.stubGlobal('crypto', { randomUUID: () => 'request' }))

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
    await expect(formatted).resolves.toEqual({ sql: 'select  1', problems: [{ text: 'Could not start DuckDB.' }] })
  })
})
