/** A query that changes data in a WITH and has rows of its own: the rows are shown and the change is made once. */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { CellValue, RunEvent } from '../src/shared/protocol'
import { end, inSession, messages, rowsOf, sourceOf } from './helpers/engineSession'

let dir: string
let session: EngineSession
const { run } = inSession(() => session)

async function open(rowLimit?: number): Promise<void> {
  session = await EngineSession.open(':memory:', { rowLimit })
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-changing-queries-'))
  await open()
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a query that also changes data, without RETURNING', () => {
  const rows = async (): Promise<CellValue[][]> => rowsOf(await run('select a from t order by a', 'other'))
  const info = (events: RunEvent[]): string[] => messages(events, 'info')

  beforeEach(async () => {
    expect(end(await run('create table t as select unnest([1, 2, 3])::int as a; create table s as select unnest([7, 8])::int as x')).status).toBe('ok')
  })

  it.each([
    ['delete from t', []],
    ['truncate t', []],
    ['insert into t select 5', [[1], [2], [3], [5]]],
    ['update t set a = a + 10', [[11], [12], [13]]]
  ])('shows its rows, and not a count of none affected: %s', async (change, left) => {
    const events = await run(`with changed as (${change}) select x from s order by x`)
    expect(rowsOf(events)).toEqual([[7], [8]])
    expect(info(events)).toEqual(['(2 rows)'])
    expect(await rows()).toEqual(left)
  })

  it('shows them for an EXECUTE of one too, and the count for an EXECUTE of a statement that has no rows', async () => {
    await run('prepare gone as with g as (delete from t where a = 1) select x from s order by x; prepare plain as delete from t')
    const gone = await run('execute gone')
    expect(rowsOf(gone)).toEqual([[7], [8]])
    expect(info(gone)).toEqual(['(2 rows)'])
    const plain = await run('execute plain')
    expect(plain.some((event) => event.type === 'resultStart')).toBe(false)
    expect(info(plain)).toEqual(['(2 rows affected)'])
  })

  it('shows its columns where it finds no rows, and each result of a script in its own grid', async () => {
    const events = await run('with g as (delete from t) select x from s where false; select 1 as one; delete from s')
    expect(events.flatMap((event) => (event.type === 'resultStart' ? [[event.resultId, event.columns[0].name]] : []))).toEqual([
      [0, 'x'],
      [1, 'one']
    ])
    expect(info(events)).toEqual(['(0 rows)', '(1 row)', '(2 rows affected)'])
  })

  it('keeps the change where its rows are cut off, also in a transaction', async () => {
    session.close()
    await open(2)
    await run('create table t as select 1 as a')
    const events = await run('begin; with g as (delete from t) select x from range(100000) r(x); commit')
    expect(rowsOf(events)).toEqual([['0'], ['1']])
    expect(info(events)).toContain('(first 2 rows shown; the result was cut off at the row limit)')
    expect(await rows()).toEqual([])
  })

  it('says that the change stands when it is cancelled while its rows come', async () => {
    const events = await run('with g as (delete from t) select x from range(100000) r(x)', 'tab', {}, (event, runId) => {
      if (event.type === 'rows') session.cancel('tab', runId)
    })
    expect(info(events)).toContainEqual(expect.stringMatching(/^Cancelled while the rows .* had already been made, and it is committed: the cancel undid none of it\./))
    expect(await rows()).toEqual([])
  })

  it('is not run a second time to save it as Parquet', async () => {
    const path = join(dir, 'gone.parquet')
    const source = sourceOf(await run('with g as (insert into t select 5) select x from s'))
    await expect(
      session.exportParquet({ tabId: 'tab', runId: 'save', source, path, part: `${path}.0123456789ab.part` })
    ).rejects.toThrow('This query changes something when it runs, so it cannot be run again to save as Parquet.')
    expect(await rows()).toEqual([[1], [2], [3], [5]])
    expect(readdirSync(dir)).toEqual([])
  })
})
