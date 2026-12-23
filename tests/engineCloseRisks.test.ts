import { afterEach, describe, expect, it, vi } from 'vitest'
import { ENGINE_CLOSE_RISKS, ENGINE_CLOSE_RISKS_ANSWER } from '../src/shared/protocol'
import { startEngine, stopEngine } from './helpers/engineProcess'

afterEach(() => {
  stopEngine()
  vi.restoreAllMocks()
})

/** Work that goes on until it is told how to end. */
function held(): { work: () => Promise<unknown>; end: (value?: unknown) => void; fail: () => void } {
  let end = (_value?: unknown): void => undefined
  let fail = (): void => undefined
  const promise = new Promise((resolve, reject) => {
    end = resolve
    fail = () => reject(new Error('it failed'))
  })
  return { work: () => promise, end: (value) => end(value), fail: () => fail() }
}

type Engine = Awaited<ReturnType<typeof startEngine>>
let asked = 0
/** What the engine says that closing would lose, asked as the main process asks it. */
async function risks({ send, toMain }: Engine, quick = false): Promise<Record<string, unknown>> {
  const id = ++asked
  send({ type: ENGINE_CLOSE_RISKS, id, quick })
  const answer = await vi.waitFor(() => {
    const found = toMain.find((message) => message.type === ENGINE_CLOSE_RISKS_ANSWER && message.id === id)
    if (!found) throw new Error('no answer yet')
    return found
  })
  const { running, exporting, transactions } = answer
  return { running, exporting, transactions }
}

const tabs = (...ids: string[]) => () => ids.map((tabId) => ({ tabId, database: 'memory' }))

describe('what the engine says that closing would lose', () => {
  it('has a query that is running in it until the query has ended, also when its page is gone', async () => {
    const query = held()
    const engine = await startEngine({ run: query.work, tabDatabaseList: tabs('a') })
    expect(await risks(engine)).toEqual({ running: 0, exporting: 0, transactions: 0 })
    engine.page.ask({ type: 'run', tabId: 'a', runId: '1', sql: 'select 1' })
    expect(await risks(engine)).toEqual({ running: 1, exporting: 0, transactions: 0 })
    expect(await risks(engine, true)).toEqual({ running: 1, exporting: 0, transactions: 0 })
    // The page crashed, and another took its place: the query is still letting go.
const connecting = engine.connect()
    expect((await risks(engine)).running).toBe(1)
    query.end()
    await connecting
    await vi.waitFor(async () => expect((await risks(engine)).running).toBe(0))
  })

  it('has no query in it that failed in a way nobody expected', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const query = held()
    const engine = await startEngine({ run: query.work })
    engine.page.ask({ type: 'run', tabId: 'a', runId: '1', sql: 'select 1' })
    expect((await risks(engine)).running).toBe(1)
    query.fail()
    await vi.waitFor(async () => expect((await risks(engine)).running).toBe(0))
  })

  it.each(['ends', 'fails'])('has results being saved in it until the save %s, and does not ask that window anything', async (how) => {
    const saving = held()
    const openTransaction = vi.fn(async () => true)
    const engine = await startEngine({ exportParquet: saving.work, tabDatabaseList: tabs('a', 'b'), openTransaction })
    engine.page.ask({
      type: 'exportParquet',
      requestId: 'save',
      tabId: 'a',
      runId: '1',
      source: { sql: 'select 1', context: 'memory.main' },
      path: 'out.parquet',
      part: 'out.parquet.part'
    })
    // The other window has an open transaction, which is told with it.
    expect(await risks(engine)).toEqual({ running: 0, exporting: 1, transactions: 1 })
    expect(openTransaction.mock.calls).toEqual([['b']])
    if (how === 'ends') saving.end({ rows: 1, cancelled: false })
    else saving.fail()
    await vi.waitFor(() => expect(engine.page.told('reply')).toHaveLength(1))
    expect(await risks(engine)).toEqual({ running: 0, exporting: 0, transactions: 2 })
  })
})
