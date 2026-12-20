import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { CellValue, RunEvent } from '../src/shared/protocol'

let session: EngineSession
let runCounter = 0
const started: Promise<void>[] = []

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>
type ResultEnd = Extract<RunEvent, { type: 'resultEnd' }>

/** Never ends by itself, and sends no row before it does. */
const SLOW = 'select count(*) from range(100000000000) t(i) where i % 7 = 3'
/** Never ends by itself either, and sends rows all the while. */
const STREAMING = 'select * from range(100000000000)'

/** Starts a run without waiting for it. What it emits is in `events` once `done` resolves. */
function start(tabId: string, runId: string, sql: string, emit?: (event: RunEvent) => void): { events: RunEvent[]; done: Promise<void> } {
  const events: RunEvent[] = []
  const done = session.run({ type: 'run', tabId, runId, sql }, (event) => {
    events.push(event)
    emit?.(event)
  })
  started.push(done)
  return { events, done }
}

async function run(sql: string, tabId = 'tab'): Promise<RunEvent[]> {
  const { events, done } = start(tabId, `run-${++runCounter}`, sql)
  await done
  return events
}

const texts = (events: RunEvent[]): string[] =>
  events.flatMap((event) => (event.type === 'message' ? [event.text] : []))
const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd
const rows = (events: RunEvent[]): CellValue[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
const tables = async (): Promise<string[]> =>
  (await session.catalog()).flatMap((database) => database.objects.map((object) => object.name)).sort()
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
/**
 * For a run's events: cancels the run once the statement before the slow one has reported
 * `text`, and a moment later, so that the slow one is under way. However long the run takes
 * to get that far, the cancel does not come before it.
 */
const cancelAfter = (tabId: string, runId: string, text: string) => (event: RunEvent): void => {
  if (event.type === 'message' && event.text === text) setTimeout(() => session.cancel(tabId, runId), 50)
}

beforeEach(async () => {
  // A limit no test reaches: a result is then never cut off for any reason but the cancel.
  session = await EngineSession.open(':memory:', { rowLimit: Number.MAX_SAFE_INTEGER })
})

afterEach(async () => {
  // Closing a session blocks until its queries end, so a test that failed midway must not leave one running.
  session.cancelAll()
  await Promise.all(started.splice(0))
  session.close()
})

describe('cancelling a query while its rows are arriving', () => {
  it('ends the result with the rows that came, reports the run as cancelled and leaves the tab usable', async () => {
    let seen = 0
    const running = start('tab', 'stream', STREAMING, (event) => {
      // Only once rows are on their way: a cancel before that would test something else.
      if (event.type === 'rows' && (seen += event.rows.length) >= 10_000) session.cancel('tab', 'stream')
    })
    await running.done
    expect(end(running.events).status).toBe('cancelled')
    expect(texts(running.events)).toEqual(['Query was cancelled by user.'])
    const ended = running.events.filter((event): event is ResultEnd => event.type === 'resultEnd')
    expect(ended).toHaveLength(1)
    // Every row sent is counted, and no row comes after the result has ended.
    expect(ended[0].rowCount).toBe(rows(running.events).length)
    expect(ended[0].rowCount).toBeGreaterThanOrEqual(10_000)
    expect(running.events.at(-3)).toBe(ended[0])
    // Not cut off at the row limit, but short of rows all the same, and it says so.
    expect(ended[0].truncated).toBe(false)
    expect(ended[0].partial).toBe(true)
    expect(rows(await run('select 1'))).toEqual([[1]])
  })
})

describe('cancelling a script with more statements to come', () => {
  beforeEach(async () => {
    await run('create table staging(i int); insert into staging values (1)', 'setup')
  })

  it('runs none of the statements after the one that was cancelled', async () => {
    const sql = `delete from staging; ${SLOW}; drop table staging; create table after_cancel(a int)`
    const running = start('tab', 'script', sql, cancelAfter('tab', 'script', '(1 row affected)'))
    await running.done
    expect(end(running.events).status).toBe('cancelled')
    // What ran before the cancel is kept, as after an error.
    expect(texts(running.events)).toEqual(['(1 row affected)', 'Query was cancelled by user.'])
    expect(await tables()).toEqual(['staging'])
    expect(rows(await run('select count(*) from staging'))).toEqual([['0']])
  })

  it('runs none of the batches after it either', async () => {
    const running = start('tab', 'batches', `${SLOW}\nGO\ndrop table staging\nGO\ncreate table after_cancel(a int)`)
    await pause(150)
    session.cancel('tab', 'batches')
    await running.done
    expect(end(running.events).status).toBe('cancelled')
    expect(texts(running.events)).toEqual(['Query was cancelled by user.'])
    expect(await tables()).toEqual(['staging'])
  })

  it('runs nothing at all when the cancel comes before the script has reached DuckDB', async () => {
    const running = start('tab', 'early', 'drop table staging; create table after_cancel(a int)')
    session.cancel('tab', 'early')
    await running.done
    expect(end(running.events).status).toBe('cancelled')
    expect(texts(running.events)).toEqual(['Query was cancelled by user.'])
    expect(await tables()).toEqual(['staging'])
    expect(end(await run('select 1')).status).toBe('ok')
  })
})

describe('cancelling a query inside a transaction', () => {
  it('leaves the transaction open and failed, to be rolled back by the user', async () => {
    await run('create table t(i int); insert into t values (1)')
    const sql = `begin; insert into t values (2); ${SLOW}; commit`
    const running = start('tab', 'inside', sql, cancelAfter('tab', 'inside', '(1 row affected)'))
    await running.done
    expect(end(running.events).status).toBe('cancelled')
    expect(await session.openTransaction('tab')).toBe(true)
    // DuckDB refuses everything until the rollback. The COMMIT of the script was not run.
    const refused = await run('select count(*) from t')
    expect(end(refused).status).toBe('error')
    expect(texts(refused).join('\n')).toMatch(/transaction is aborted/i)
    expect(rows(await run('rollback; select count(*) from t'))).toEqual([['1']])
    expect(await session.openTransaction('tab')).toBe(false)
  })
})
