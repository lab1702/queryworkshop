// A database that was to be reopened read-only or read-write and could not be: it is listed as not available when
// it was closed, and left alone when the engine refused before closing anything.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ENGINE_PORT_MESSAGE } from '../src/shared/protocol'
import type { CatalogDatabase, EngineEvent, EngineRequest } from '../src/shared/protocol'
import { reopenFailure } from '../src/renderer/src/databaseOpening'
import { EngineError, refusedUntouched } from '../src/renderer/src/engineErrors'
import { reducer } from '../src/renderer/src/state/reducer'
import { initialState, loadDatabases, saveDatabases } from '../src/renderer/src/state/storage'
import type { AppState } from '../src/renderer/src/state/model'
import { stubStorage } from './helpers/storage'

/** What the engine client listens to the page for: the port to the engine comes as a message. */
const listeners: ((event: unknown) => void)[] = []
const page = {
  queryWorkshop: { platform: 'win32', onEngineExited: () => undefined, connectEngine: () => undefined },
  addEventListener: (type: string, listener: (event: unknown) => void) => {
    if (type === 'message') listeners.push(listener)
  }
}

type Client = typeof import('../src/renderer/src/engineClient')
let client: Client
beforeAll(async () => {
  // The engine client listens for its port as it loads.
  vi.stubGlobal('window', page)
  client = await import('../src/renderer/src/engineClient')
})

let ids = 0
beforeEach(() => {
  stubStorage()
  vi.stubGlobal('crypto', { randomUUID: () => `id${++ids}` })
  vi.stubGlobal('window', page)
})
afterEach(() => void vi.unstubAllGlobals())

const engine = (state: AppState, event: EngineEvent): AppState => reducer(state, { type: 'engine', event, now: 0 })

describe('a database that could not be reopened either way', () => {
  const ready = (): AppState => engine(initialState(), { type: 'ready', duckdbVersion: 'v1', database: 'memory' })
  const sales: CatalogDatabase = { name: 'sales', path: '\\\\server\\share\\sales.duckdb', readOnly: false, objects: [], macros: [] }
  const memory: CatalogDatabase = { name: 'memory', path: null, readOnly: false, objects: [], macros: [] }
  const error = 'IO Error: Cannot open file'

  it('stays remembered as not available, in the mode it was open in', () => {
    let state = engine(ready(), { type: 'catalog', catalog: [memory, sales] })
    // The engine closed it, opened it neither way, and says so in the catalog before the reply.
    state = engine(state, { type: 'catalog', catalog: [memory] })
    state = reducer(state, { type: 'reopenFailed', database: sales, error })
    expect(state.unavailable).toEqual([{ name: 'sales', path: sales.path, readOnly: false, error }])
    saveDatabases(state.catalog, state.unavailable)
    expect(loadDatabases()).toEqual([{ name: 'sales', path: sales.path, readOnly: false }])
    // Opening it again takes it off the list, as for any database that was not available.
    state = engine(state, { type: 'catalog', catalog: [memory, { ...sales, readOnly: true }] })
    expect(state.unavailable).toEqual([])
  })

  it('changes nothing when the database is still open', () => {
    const state = engine(ready(), { type: 'catalog', catalog: [memory, sales] })
    expect(reducer(state, { type: 'reopenFailed', database: sales, error })).toBe(state)
  })

  it('changes nothing when the engine itself went away', () => {
    let state = engine(ready(), { type: 'catalog', catalog: [memory, sales] })
    state = engine(state, { type: 'fatal', text: 'The engine stopped.' })
    expect(reducer(state, { type: 'reopenFailed', database: sales, error })).toBe(state)
  })

  it('does not list one the app would not remember', () => {
    const state = engine(ready(), { type: 'catalog', catalog: [memory] })
    const remote = { ...sales, path: 's3://bucket/sales.duckdb' }
    expect(reducer(state, { type: 'reopenFailed', database: remote, error })).toBe(state)
    expect(reducer(state, { type: 'reopenFailed', database: { ...sales, reopenable: false }, error })).toBe(state)
  })

  it('takes the place of an earlier entry for the same file', () => {
    let state = engine(ready(), { type: 'catalog', catalog: [memory] })
    state = reducer(state, { type: 'unavailable', databases: [{ name: 'sales', path: sales.path!.toUpperCase(), readOnly: true, error: 'old' }] })
    state = reducer(state, { type: 'reopenFailed', database: sales, error })
    expect(state.unavailable).toEqual([{ name: 'sales', path: sales.path, readOnly: false, error }])
  })
})

describe('a reopen of a database the engine refused before closing anything', () => {
  const sales: CatalogDatabase = { name: 'sales', path: 'C:\\data\\sales.duckdb', readOnly: false, objects: [], macros: [] }
  const memory: CatalogDatabase = { name: 'memory', path: null, readOnly: false, objects: [], macros: [] }

  /** The engine client, connected to a port whose requests the test answers. */
  function connected(): { sent: EngineRequest[]; answer(event: EngineEvent): void } {
    const sent: EngineRequest[] = []
    const port = {
      onmessage: null as ((message: { data: unknown }) => void) | null,
      postMessage: (request: EngineRequest) => void sent.push(request),
      close: () => undefined
    }
    for (const listener of listeners) listener({ source: page, data: { type: ENGINE_PORT_MESSAGE }, ports: [port] })
    return { sent, answer: (event) => port.onmessage?.({ data: event }) }
  }

  const failure = async (untouched: boolean): Promise<unknown> => {
    const engine = connected()
    const asked = client.engine.request({ type: 'setReadOnly', name: 'sales', readOnly: true })
    const sent = engine.sent.at(-1)
    if (!sent || !('requestId' in sent) || sent.requestId === undefined) throw new Error('Nothing was sent.')
    const error = 'Database "sales" is not attached.'
    engine.answer({ type: 'reply', requestId: sent.requestId, ok: false, error, ...(untouched ? { untouched: true as const } : {}) })
    return asked.then(
      () => expect.unreachable(),
      (reason: unknown) => reason
    )
  }

  it('is rejected with an error that says so, and the database is not listed as not available', async () => {
    const error = await failure(true)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('Database "sales" is not attached.')
    expect(refusedUntouched(error)).toBe(true)
    expect(reopenFailure(sales, error)).toBeNull()
  })

  it('is told apart from one that closed the file and could open it neither way, which is listed', async () => {
    const error = await failure(false)
    expect(refusedUntouched(error)).toBe(false)
    expect(reopenFailure(sales, error)).toEqual({ type: 'reopenFailed', database: sales, error: 'Database "sales" is not attached.' })
    // As before: nothing to list for a database that was not in the catalog.
    expect(reopenFailure(undefined, error)).toBeNull()
    // An error that is not the engine's is not taken for a refusal.
    expect(refusedUntouched(Object.assign(new Error('x'), { untouched: true }))).toBe(false)
  })

  it('leaves a database the user detached ahead of it to be forgotten, and not opened at the next launch', () => {
    let state: AppState = reducer(initialState(), { type: 'engine', event: { type: 'ready', duckdbVersion: 'v1', database: 'memory' }, now: 0 })
    state = reducer(state, { type: 'engine', event: { type: 'catalog', catalog: [memory, sales] }, now: 0 })
    // The detach went through first, and then the reopen was refused.
    state = reducer(state, { type: 'engine', event: { type: 'catalog', catalog: [memory] }, now: 0 })
    const refused = new EngineError('Database "sales" is not attached.', true)
    const lost = reopenFailure(sales, refused)
    if (lost) state = reducer(state, lost)
    expect(state.unavailable).toEqual([])
    // One that was closed and could not be opened again stays listed, as it did.
    const closed = reopenFailure(sales, new EngineError('IO Error: Could not set lock on file', false))
    if (closed) state = reducer(state, closed)
    expect(state.unavailable.map((entry) => entry.name)).toEqual(['sales'])
  })
})
