/** A result cut off at the row limit: what of the rest of its query is run, and what becomes of its changes. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'
import { end, inSession, messages, quoted, rowsOf } from './helpers/engineSession'

let dir: string
let session: EngineSession
const { run } = inSession(() => session)

async function open(rowLimit?: number): Promise<void> {
  session = await EngineSession.open(':memory:', { rowLimit })
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-row-limit-'))
  await open()
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a result cut off at the row limit', () => {
  /** Work for many seconds, on every processor there is, of which none of the first rows needs any. */
  const HEAVY = 'select (sum(range % 7) % 1000)::int from range(20000000000)'

  beforeEach(async () => {
    session.close()
    await open(10_000)
    expect(end(await run('create table sales as select range::int x from range(3000000); create table t(x int)')).status).toBe('ok')
  })

  it('does not hold the engine up with the rest of a query, whose rows nobody will see', async () => {
    let last = performance.now()
    let gap = 0
    const beat = setInterval(() => {
      gap = Math.max(gap, performance.now() - last)
      last = performance.now()
    }, 10)
    const events = await run(`select x from sales union all ${HEAVY}`)
    gap = Math.max(gap, performance.now() - last)
    clearInterval(beat)
    expect(end(events).status).toBe('ok')
    expect(messages(events)).toEqual(['(first 10,000 rows shown; the result was cut off at the row limit)'])
    // Run to its end, the query takes many times this long.
    expect(gap).toBeLessThan(3000)
    expect(end(events).elapsedMs).toBeLessThan(3000)
    // The same in a transaction, which is as it was.
    expect(end(await run(`begin; insert into t values (1); select x from sales union all ${HEAVY}; insert into t values (2)`)).status).toBe('ok')
    expect(end(await run('commit')).status).toBe('ok')
    expect(rowsOf(await run('select x from t order by x'))).toEqual([[1], [2]])
  }, 120_000)

  it('keeps what a query changes that hands back more rows than are shown', async () => {
    const changing = 'with added as (insert into t select x from sales returning x) select x from added'
    expect(messages(await run(changing))).toEqual(['(first 10,000 rows shown; the result was cut off at the row limit)'])
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[3000000]])
    // In a transaction DuckDB would take back all of it, and a COMMIT would not say so.
    expect(end(await run(`begin; insert into t values (-1); ${changing}; commit`)).status).toBe('ok')
    expect(rowsOf(await run('select count(*)::int, min(x) from t'))).toEqual([[6000001, -1]])
    // So is a TRUNCATE that comes after something with a result of its own.
    const copied = quoted(join(dir, 'copied.csv'))
    expect(end(await run(`with c as (copy (select 1) to ${copied} (return_files true)), d as (truncate t) select x from sales`)).status).toBe('ok')
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[0]])
    expect(end(await run('insert into t values (1)')).status).toBe('ok')
    // So it is for the statements that say what they changed.
    expect(end(await run('delete from t returning x')).status).toBe('ok')
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[0]])
  }, 60_000)

  it('reads on for no query that only has such a word as a name', async () => {
    const events = await run("begin; insert into t values (1); select case when x = 2900000 then error('x') else x end as update from sales; commit")
    expect(end(events).status).toBe('ok')
    expect(rowsOf(await run('select x from t'))).toEqual([[1]])
    // One with a WITH of its own is still seen to change something.
    await run('with added as (with source as (select x from sales) insert into t select x from source returning x) select x from added')
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[3000001]])
  }, 60_000)

  it('lets a cancel stop what such a query still has to do, and the engine answer other windows meanwhile', async () => {
    let other: Promise<RunEvent[]> | undefined
    let finished = false
    let answeredFirst = false
    const events = await run(
      `with added as (insert into t select x from sales limit 5 returning x) select x from sales union all select x from added union all ${HEAVY}`,
      'tab',
      {},
      (event, runId) => {
        if (event.type !== 'resultEnd') return
        other = run('select 7', 'other').then((answer) => {
          answeredFirst = !finished
          session.cancel('tab', runId)
          return answer
        })
      }
    )
    finished = true
    expect(rowsOf(await other!)).toEqual([[7]])
    expect(answeredFirst).toBe(true)
    expect(end(events).status).toBe('cancelled')
    expect(messages(events).at(-1)).toBe('Query was cancelled by user.')
    expect(end(events).elapsedMs).toBeLessThan(10_000)
    // Stopped, it has changed nothing.
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[0]])
  }, 120_000)

  it('says what a cancel that comes once the grid is full leaves of a change', async () => {
    const cancel = (event: RunEvent, runId: string): void => {
      if (event.type === 'resultEnd') session.cancel('tab', runId)
    }
    // Made as a whole before its first row comes, the change of a statement that is not a query cannot be stopped.
    const inserted = await run('insert into t select x from sales returning x; delete from t', 'tab', {}, cancel)
    expect(messages(inserted)).toContainEqual(expect.stringMatching(/^Cancelled while the rows .* and it is committed: the cancel undid none of it\./))
    expect(end(inserted).status).toBe('cancelled')
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[3000000]])
    const query = await run('with gone as (delete from t returning x) select x from gone', 'tab', {}, cancel)
    expect(end(query).status).toBe('cancelled')
    expect(rowsOf(await run('select count(*)::int from t'))).toEqual([[3000000]])
  }, 60_000)
})
