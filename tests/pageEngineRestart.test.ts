// @vitest-environment happy-dom
// The way out of a query that does not stop when it is cancelled: when it is offered, what it says is lost, and what
// becomes of the page once the engine has been restarted.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NOT_STOPPED_MS, restartWarnings } from '../src/renderer/src/engineRestart'
import { initialState } from '../src/renderer/src/state/storage'
import type { ResultSource } from '../src/shared/protocol'
import { attached, listed, pathOf, settle, startPage, stopPage } from './helpers/page'
import type { Options, StartedPage } from './helpers/page'

afterEach(stopPage)

const offer = (app: StartedPage): HTMLElement | null => app.host.querySelector('.status-item.is-restart .status-go')
const NOT_STOPPED = 'The query has not stopped yet, and may not. Restart Database Engine ends it.'

/** A page with a query that was cancelled and has not stopped for as long as `ms`. */
async function cancelled(ms: number, options: Options = {}): Promise<StartedPage> {
  const app = await startPage(options)
  await app.command('execute')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await app.command('cancel')
  vi.advanceTimersByTime(ms)
  await settle()
  return app
}

describe('a query that has been cancelled', () => {
  it('has the way out offered only once it has not stopped for a while, as a button that can have the keyboard', async () => {
    const app = await cancelled(NOT_STOPPED_MS - 1)
    expect(app.status()).toBe('Cancelling query…')
    expect(offer(app)).toBeNull()
    // Asked again, it is not waited for anew.
    await app.command('cancel')
    vi.advanceTimersByTime(1)
    await settle()
    expect(app.status()).toBe(NOT_STOPPED)
    expect(app.one('.status-bar [role="status"]').textContent).toBe(NOT_STOPPED)
    offer(app)!.focus()
    expect(document.activeElement?.textContent).toBe('Restart Database Engine…')
  })

  it('has it no more once it stops, nor has the next one', async () => {
    const app = await cancelled(NOT_STOPPED_MS)
    await app.end({ status: 'cancelled' })
    expect(offer(app)).toBeNull()
    expect(app.status()).toBe('Query was cancelled.')
    await app.command('execute')
    await app.command('cancel')
    expect(offer(app)).toBeNull()
  })

  it('has it not at all where it stops in time', async () => {
    const app = await cancelled(NOT_STOPPED_MS - 1)
    await app.end({ status: 'cancelled' })
    await app.command('execute')
    vi.advanceTimersByTime(NOT_STOPPED_MS)
    await settle()
    expect(offer(app)).toBeNull()
    expect(app.status()).toBe('Executing query…')
  })

  it('is told of also where it runs again for a save', async () => {
    const app = await startPage({ main: { startExport: async () => ({ id: null, path: 'C:\\r.parquet', part: 'C:\\r.part' }) } })
    await app.result([[1]], {}, { sql: 'select 1' } as ResultSource)
    await app.command('saveResults')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await app.command('cancel')
    vi.advanceTimersByTime(NOT_STOPPED_MS)
    await settle()
    expect(app.status()).toBe(NOT_STOPPED)
    await app.answer('exportParquet', { rows: 0, cancelled: true })
    expect(offer(app)).toBeNull()
  })
})

describe('restarting the engine', () => {
  it('is asked about first, once, and not done where the answer is no', async () => {
    const confirmRestartEngine = vi.fn(async () => false)
    const app = await cancelled(NOT_STOPPED_MS, { main: { confirmRestartEngine } })
    await app.click(offer(app)!)
    expect(confirmRestartEngine).toHaveBeenCalledTimes(1)
    expect(app.api.restartEngine).not.toHaveBeenCalled()
    expect(offer(app)).not.toBeNull()
  })

  it('is asked about by a second cancel as well, which the keyboard has a key for', async () => {
    const confirmRestartEngine = vi.fn(async () => true)
    const app = await cancelled(NOT_STOPPED_MS, { main: { confirmRestartEngine } })
    await app.command('cancel')
    expect(confirmRestartEngine).toHaveBeenCalledTimes(1)
    expect(app.api.restartEngine).toHaveBeenCalledTimes(1)
  })

  it('is not done for a query that stopped while the question was there', async () => {
    let answer = (_yes: boolean): void => undefined
    const app = await cancelled(NOT_STOPPED_MS, { main: { confirmRestartEngine: () => new Promise((resolve) => (answer = resolve)) } })
    await app.click(offer(app)!)
    await app.end({ status: 'cancelled' })
    answer(true)
    await settle()
    expect(app.api.restartEngine).not.toHaveBeenCalled()
    expect(app.notice()?.text).toContain('was not restarted')
  })

  it('has the page say what went, connect again by itself, and open the databases it had', async () => {
    const saved = { name: 'shop', path: pathOf('shop'), readOnly: false }
    const app = await cancelled(NOT_STOPPED_MS, { stored: { 'queryworkshop.databases': JSON.stringify([saved]) }, main: { confirmRestartEngine: async () => true } })
    await app.answer('attach', attached('shop'))
    await app.catalog('shop')
    await app.click(offer(app)!)
    const attaches = (): number => app.sent.filter(({ type }) => type === 'attach').length
    expect(attaches()).toBe(1)
    app.told.exited!('exit code 1', 'asked')
    await settle()
    expect(offer(app)).toBeNull()
    expect(app.status()).toBe('The database engine was restarted. See Messages.')
    expect((await app.messages())[0]).toContain('The database engine was restarted, as you asked.')
    expect(attaches()).toBe(2)
  })

  it('has an engine that is started again told how much the results take that the page still has', async () => {
    const app = await startPage()
    await app.command('execute')
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns: [{ name: 'a', type: 'INTEGER', align: 'right' }] })
    await app.say({ type: 'rows', tabId, runId, resultId: 0, rows: [[1]], size: 1000 })
    await app.say({ type: 'rows', tabId, runId, resultId: 0, rows: [[2]], size: 500 })
    await app.end()
    const held = (): unknown[] => app.sent.filter(({ type }) => type === 'resultsHeld')
    expect(held()).toEqual([])
    app.told.exited!('exit code 1', 'asked')
    await settle()
    expect(held()).toEqual([{ type: 'resultsHeld', tabs: { [tabId]: 1500 } }])
    // They go with the next run.
    await app.command('execute')
    app.told.exited!('exit code 1', 'asked')
    await settle()
    expect(held()).toHaveLength(1)
  })
})

describe('what the question says is lost', () => {
  it('is what goes with the engine, by the names of the query windows', () => {
    const state = initialState()
    const [tab] = state.tabs
    const cancelling = { ...tab, id: 'stuck', title: 'Stuck', status: 'running' as const, runId: 'r', cancelling: 'r', stuck: 'r' }
    const plain = restartWarnings({ ...state, tabs: [cancelling] })
    expect(plain).toEqual(['This ends the query that does not stop.', expect.stringContaining('Your database files are opened again')])
    const memory = { ...listed('memory'), objects: [{ kind: 'table' as const, schema: 'main', name: 'kept', columns: [] }] }
    const all = restartWarnings({
      ...state,
      engine: { state: 'ready', version: 'v1', database: 'memory' },
      catalog: [memory],
      tabs: [
        cancelling,
        { ...tab, id: 'a', title: 'Busy', status: 'running', runId: 's' },
        { ...tab, id: 'b', title: 'Open', transaction: true },
        { ...tab, id: 'c', title: 'Saves', exporting: 'e' },
        { ...tab, id: 'd', title: 'Own', variables: true }
      ]
    }).join('\n')
    expect(all).toContain('Queries running in other query windows are ended too: Busy.')
    expect(all).toContain('Open transactions are rolled back: Open.')
    expect(all).toContain('not written: Saves.')
    expect(all).toContain('Only in memory, and lost: kept.')
    expect(all).toContain('are lost in: Own.')
  })
})
