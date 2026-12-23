import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDBConnection, DuckDBPreparedStatement, StatementType } from '@duckdb/node-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shutDown } from '../src/engine/closing'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'
import { end, inSession, quoted, rowsOf, SLOW, texts, untilReading } from './helpers/engineSession'

let session: EngineSession
const { run, start, settled } = inSession(() => session)

type ResultEnd = Extract<RunEvent, { type: 'resultEnd' }>

/**
 * Sends rows all the while, a million of them in half a second or so: far more than come before a test
 * cancels it. It does end, so that a cancel that is lost ends the run as finished, which fails its test,
 * instead of streaming rows until the worker runs out of memory.
 */
const STREAMING = 'select * from range(1000000)'

const tables = async (): Promise<string[]> =>
  (await session.catalog()).flatMap((database) => database.objects.map((object) => object.name)).sort()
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
  await settled()
  session.close()
})

describe('cancelling a query while its rows are arriving', () => {
  it('ends the result with the rows that came, reports the run as cancelled and leaves the tab usable', async () => {
    let seen = 0
    const running = start('tab', STREAMING, 'stream', {}, (event) => {
      // Only once rows are on their way: a cancel before that would test something else.
      if (event.type === 'rows' && (seen += event.rows.length) >= 10_000) session.cancel('tab', 'stream')
    })
    await running.done
    expect(end(running.events).status).toBe('cancelled')
    expect(texts(running.events)).toEqual(['Query was cancelled by user.'])
    const ended = running.events.filter((event): event is ResultEnd => event.type === 'resultEnd')
    expect(ended).toHaveLength(1)
    // Every row sent is counted, and no row comes after the result has ended.
    expect(ended[0].rowCount).toBe(rowsOf(running.events).length)
    expect(ended[0].rowCount).toBeGreaterThanOrEqual(10_000)
    expect(running.events.at(-3)).toBe(ended[0])
    // Not cut off at the row limit, but short of rows all the same, and it says so.
    expect(ended[0].truncated).toBe(false)
    expect(ended[0].partial).toBe(true)
    expect(rowsOf(await run('select 1'))).toEqual([[1]])
  })
})

describe('cancelling while the rows a change returns are arriving', () => {
  /** Starts a run that is cancelled as soon as rows of it have come: more of them are then still to come. */
  const cancelledAtItsRows = (runId: string, sql: string): { events: RunEvent[]; done: Promise<unknown> } => {
    let asked = false
    return start('tab', sql, runId, {}, (event) => {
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
      const running = cancelledAtItsRows(`returning ${sql}`, sql)
      await running.done
      // The statement was the last of its script, so the cancel stopped nothing.
      expect(end(running.events).status).toBe('ok')
      expect(texts(running.events)).toHaveLength(1)
      expect(texts(running.events)[0]).toMatch(/^Cancelled while the rows .* had already been made, and it is committed/)
      // The grid is short of rows, and says so.
      expect(resultEnds(running.events)[0]).toMatchObject({ partial: true, truncated: false })
      expect(rowsOf(running.events).length).toBeLessThan(50000)
      expect(await session.openTransaction('tab')).toBe(false)
      expect(rowsOf(await run('select count(*) from t', 'other'))).toEqual([[left]])
    }
    expect(rowsOf(await run('select count(*) from t where i = -1', 'other'))).toEqual([['0']])
  })

  it('reports the script as cancelled when more of it was left unrun, and still says the change was made', async () => {
    const running = cancelledAtItsRows('inside', 'begin; insert into t select * from range(100000) returning i; commit; drop table t')
    await running.done
    expect(end(running.events).status).toBe('cancelled')
    expect(texts(running.events)).toEqual([
      expect.stringMatching(/had already been made, and it is part of the transaction this query window has open/),
      'Query was cancelled by user, before the statement at line 1.'
    ])
    // The COMMIT was not run: the change is there for this window alone, to be committed or rolled back.
    expect(await session.openTransaction('tab')).toBe(true)
    expect(rowsOf(await run('select count(*) from t'))).toEqual([['150000']])
    expect(rowsOf(await run('select count(*) from t', 'other'))).toEqual([['50000']])
    await run('rollback')
  })

  it('says as much of an EXECUTE, which may be of a statement that changes data', async () => {
    await run('prepare add as insert into t select * from range(100000) returning i')
    const running = cancelledAtItsRows('execute', 'execute add')
    await running.done
    expect(end(running.events).status).toBe('ok')
    expect(texts(running.events)).toEqual([expect.stringMatching(/If what it executes changes data, that change had already been made, and it is committed/)])
    expect(rowsOf(await run('select count(*) from t', 'other'))).toEqual([['150000']])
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
    const running = start('tab', sql, 'script', {}, cancelAfter('tab', 'script', '(1 row affected)'))
    await running.done
    expect(end(running.events).status).toBe('cancelled')
    // What ran before the cancel is kept, as after an error.
    // The cancel meets the slow statement as it runs or, on a slow machine, before DuckDB has begun it.
    expect(texts(running.events)).toEqual(['(1 row affected)', expect.stringMatching(/^Query was cancelled by user, (?:in|before) the statement at line 1\.$/)])
    expect(await tables()).toEqual(['staging'])
    expect(rowsOf(await run('select count(*) from staging'))).toEqual([['0']])
  })

  it('runs none of the batches after it either', async () => {
    const running = start('tab', `${SLOW}\nGO\ndrop table staging\nGO\ncreate table after_cancel(a int)`, 'batches')
    await untilReading(running.events)
    session.cancel('tab', 'batches')
    await running.done
    expect(end(running.events).status).toBe('cancelled')
    expect(texts(running.events)).toEqual([expect.stringMatching(/^Query was cancelled by user, (?:in|before) the statement at line 1\.$/)])
    expect(await tables()).toEqual(['staging'])
  })

  it('runs nothing at all when the cancel comes before the script has reached DuckDB', async () => {
    const running = start('tab', 'drop table staging; create table after_cancel(a int)', 'early')
    session.cancel('tab', 'early')
    await running.done
    expect(end(running.events).status).toBe('cancelled')
    expect(texts(running.events)).toEqual(['Query was cancelled by user, before the statement at line 1.'])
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
    const running = start('tab', sql, 'inside', {}, cancelWhileReading('tab', 'inside'))
    await running.done
    expect(end(running.events).status).toBe('cancelled')
    expect(await session.openTransaction('tab')).toBe(true)
    // DuckDB refuses everything until the rollback. The COMMIT of the script was not run.
    const refused = await run('select count(*) from t')
    expect(end(refused).status).toBe('error')
    expect(texts(refused).join('\n')).toMatch(/transaction is aborted/i)
    expect(rowsOf(await run('rollback; select count(*) from t'))).toEqual([['1']])
    expect(await session.openTransaction('tab')).toBe(false)
  })
})

describe('cancelling a COMMIT', () => {
  const ROWS = 200_000
  const CAME_LATE = 'The cancel came while the COMMIT was under way and did not stop it: the transaction is committed.'
  let dir: string

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'queryworkshop-commit-'))
    // A file, and a key: its COMMIT then has much to write and to check.
    await run(`attach ${quoted(join(dir, 'f.duckdb'))} as f; create table f.t(i bigint primary key)`, 'setup')
    await run(`begin; insert into f.t select range from range(${ROWS})`)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await run('rollback')
    await run('detach f', 'setup')
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  /** Has `act` called as soon as DuckDB has been given the COMMIT. What it returns counts the interrupts since. */
  function onceCommitting(act: () => void): () => number {
    const { stream } = DuckDBPreparedStatement.prototype
    const interrupt = vi.spyOn(DuckDBConnection.prototype, 'interrupt')
    vi.spyOn(DuckDBPreparedStatement.prototype, 'stream').mockImplementation(function (this: DuckDBPreparedStatement, ...args) {
      const committing = this.statementType === StatementType.TRANSACTION
      const running = stream.apply(this, args)
      // Not at once: the engine is still asking for it, as it would never be when the page's cancel arrives.
      if (committing) queueMicrotask(() => (interrupt.mockClear(), act()))
      return running
    })
    return () => interrupt.mock.calls.length
  }
  const kept = async (): Promise<unknown> => rowsOf(await run('select count(*) from f.t', 'other'))[0][0]

  it('that is under way lets it go through, and says so: DuckDB would keep the changes, and might say it was interrupted', async () => {
    const interrupts = onceCommitting(() => session.cancel('tab', 'commit'))
    const { events, done } = start('tab', 'COMMIT;', 'commit')
    await done
    expect(interrupts()).toBe(0)
    expect([end(events).status, texts(events)]).toEqual(['ok', [CAME_LATE]])
    expect(await session.openTransaction('tab')).toBe(false)
    expect(await kept()).toBe(String(ROWS))
  })

  it('stops the script after it, whose end says that it was committed', async () => {
    onceCommitting(() => session.cancel('tab', 'script'))
    const { events, done } = start('tab', 'commit; drop table f.t', 'script')
    await done
    expect([end(events).status, texts(events)]).toEqual(['cancelled', [CAME_LATE, 'Query was cancelled by user, before the statement at line 1.']])
    expect(await kept()).toBe(String(ROWS))
  })

  it('that fails says why, and not that it was cancelled', async () => {
    // Another window adds one of its keys first.
    await run('begin; insert into f.t values (7)', 'other')
    expect(end(await run('commit', 'other')).status).toBe('ok')
    onceCommitting(() => session.cancel('tab', 'fails'))
    const { events, done } = start('tab', 'commit', 'fails')
    await done
    expect([end(events).status, texts(events)]).toEqual(['error', [expect.stringMatching(/Failed to commit: .*duplicate key/)]])
    expect(await kept()).toBe('1')
  })

  it('that has not begun leaves the transaction open, with its changes', async () => {
    const { events, done } = start('tab', 'commit', 'early')
    session.cancel('tab', 'early')
    await done
    expect([end(events).status, texts(events)]).toEqual(['cancelled', ['Query was cancelled by user.']])
    expect(await session.openTransaction('tab')).toBe(true)
    expect(await kept()).toBe('0')
    expect(end(await run('commit')).status).toBe('ok')
    expect(await kept()).toBe(String(ROWS))
  })

  it('by closing its window lets it go through too', async () => {
    const interrupts = onceCommitting(() => session.closeTab('tab'))
    await start('tab', 'commit', 'closed').done
    expect(interrupts()).toBe(0)
    expect(await kept()).toBe(String(ROWS))
  })

  it('by closing the app has it waited for, as long as it is under way', async () => {
    let committed = (): void => undefined
    const slow = new Promise<void>((resolve) => (committed = resolve))
    const { stream } = DuckDBPreparedStatement.prototype
    let begun = (): void => undefined
    const committing = new Promise<void>((resolve) => (begun = resolve))
    vi.spyOn(DuckDBPreparedStatement.prototype, 'stream').mockImplementation(async function (this: DuckDBPreparedStatement, ...args) {
      if (this.statementType === StatementType.TRANSACTION) {
        begun()
        await slow
      }
      return stream.apply(this, args)
    })
    const { done } = start('tab', 'commit', 'quitting')
    await committing
    const pending = new Set<Promise<unknown>>([done])
    void done.then(() => pending.delete(done))
    const progress = vi.fn()
    const shutting = shutDown(session, pending, progress)
    // Writing the databases out calls it a few times. Then only what is under way does, each second.
    await vi.waitFor(() => expect(progress.mock.calls.length).toBeGreaterThan(5), { timeout: 20_000 })
    committed()
    await shutting
    session = await EngineSession.open(':memory:')
    await run(`attach ${quoted(join(dir, 'f.duckdb'))} as f`, 'setup')
    expect(await kept()).toBe(String(ROWS))
  }, 40_000)
})
