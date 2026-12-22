import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { CellValue, RunEvent } from '../src/shared/protocol'

let session: EngineSession
let runCounter = 0
const started: Promise<unknown>[] = []

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>
type ResultEnd = Extract<RunEvent, { type: 'resultEnd' }>

/**
 * Runs for half a minute or so, longer than a test may take, and sends no row before it ends. It does
 * end, so that a cancel that is lost fails its test instead of holding up every test after it.
 */
const SLOW = 'select count(*) from range(10000000000) t(i) where i % 7 = 3'
/**
 * Sends rows all the while, a million of them in half a second or so: far more than come before a test
 * cancels it. It does end, so that a cancel that is lost ends the run as finished, which fails its test,
 * instead of streaming rows until the worker runs out of memory.
 */
const STREAMING = 'select * from range(1000000)'

/** Starts a run without waiting for it. What it emits is in `events` once `done` resolves. */
function start(tabId: string, runId: string, sql: string, emit?: (event: RunEvent) => void): { events: RunEvent[]; done: Promise<unknown> } {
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
 * `text`, and a moment later. However long the run takes to get that far, the cancel does not
 * come before it. The slow one may or may not be under way by then.
 */
const cancelAfter = (tabId: string, runId: string, text: string) => (event: RunEvent): void => {
  if (event.type === 'message' && event.text === text) setTimeout(() => session.cancel(tabId, runId), 50)
}
/**
 * For a run's events: cancels the run a moment after its first result has begun. By then the
 * engine is waiting on DuckDB for that result's rows, so the cancel interrupts the query as it runs.
 */
const cancelWhileReading = (tabId: string, runId: string) => (event: RunEvent): void => {
  if (event.type === 'resultStart') setTimeout(() => session.cancel(tabId, runId), 50)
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

describe('cancelling while the rows a change returns are arriving', () => {
  /** Starts a run that is cancelled as soon as rows of it have come: more of them are then still to come. */
  const cancelledAtItsRows = (runId: string, sql: string): { events: RunEvent[]; done: Promise<unknown> } => {
    let asked = false
    return start('tab', runId, sql, (event) => {
      if (event.type !== 'rows' || asked) return
      asked = true
      session.cancel('tab', runId)
    })
  }
  const resultEnds = (events: RunEvent[]): ResultEnd[] => events.filter((event): event is ResultEnd => event.type === 'resultEnd')

  beforeEach(async () => {
    await run('create table t as select range as i from range(50000)', 'setup')
  })

  it('does not report as cancelled a change that was made and committed, and says that it was', async () => {
    for (const [sql, left] of [
      ['insert into t select * from range(100000) returning i', '150000'],
      ['update t set i = -1 returning i', '150000'],
      ['delete from t returning i', '0']
    ]) {
      const running = cancelledAtItsRows(`returning-${++runCounter}`, sql)
      await running.done
      // The statement was the last of its script, so the cancel stopped nothing.
      expect(end(running.events).status).toBe('ok')
      expect(texts(running.events)).toHaveLength(1)
      expect(texts(running.events)[0]).toMatch(/^Cancelled while the rows .* had already been made, and it is committed/)
      // The grid is short of rows, and says so.
      expect(resultEnds(running.events)[0]).toMatchObject({ partial: true, truncated: false })
      expect(rows(running.events).length).toBeLessThan(50000)
      expect(await session.openTransaction('tab')).toBe(false)
      expect(rows(await run('select count(*) from t', 'other'))).toEqual([[left]])
    }
    expect(rows(await run('select count(*) from t where i = -1', 'other'))).toEqual([['0']])
  })

  it('reports the script as cancelled when more of it was left unrun, and still says the change was made', async () => {
    const running = cancelledAtItsRows('inside', 'begin; insert into t select * from range(100000) returning i; commit; drop table t')
    await running.done
    expect(end(running.events).status).toBe('cancelled')
    expect(texts(running.events)).toEqual([
      expect.stringMatching(/had already been made, and it is part of the transaction this query window has open/),
      'Query was cancelled by user.'
    ])
    // The COMMIT was not run: the change is there for this window alone, to be committed or rolled back.
    expect(await session.openTransaction('tab')).toBe(true)
    expect(rows(await run('select count(*) from t'))).toEqual([['150000']])
    expect(rows(await run('select count(*) from t', 'other'))).toEqual([['50000']])
    await run('rollback')
  })

  it('says as much of an EXECUTE, which may be of a statement that changes data', async () => {
    await run('prepare add as insert into t select * from range(100000) returning i')
    const running = cancelledAtItsRows('execute', 'execute add')
    await running.done
    expect(end(running.events).status).toBe('ok')
    expect(texts(running.events)).toEqual([expect.stringMatching(/If what it executes changes data, that change had already been made, and it is committed/)])
    expect(rows(await run('select count(*) from t', 'other'))).toEqual([['150000']])
  })

  it('still calls a query cancelled, which a cancel does stop', async () => {
    const running = cancelledAtItsRows('query', 'select * from range(1000000)')
    await running.done
    expect(end(running.events).status).toBe('cancelled')
    expect(texts(running.events)).toEqual(['Query was cancelled by user.'])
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
    // Interrupted as it runs, the query fails the transaction. A cancel that came before DuckDB had
    // begun it would stop the script and leave the transaction as the INSERT left it, still usable.
    const running = start('tab', 'inside', sql, cancelWhileReading('tab', 'inside'))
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
