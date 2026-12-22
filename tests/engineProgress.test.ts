// How far DuckDB is with what takes long, and which statement of a script each count of rows is of.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { percentSaid, PROGRESS_AFTER_MS, PROGRESS_EVERY_MS, watchProgress } from '../src/engine/progress'
import { EngineSession } from '../src/engine/session'
import type { RunEvent, RunRequest } from '../src/shared/protocol'
import { end, sourceOf } from './helpers/engineSession'

let session: EngineSession
beforeEach(async () => void (session = await EngineSession.open()))
afterEach(() => {
  vi.useRealTimers()
  session.close()
})

type Progress = Extract<RunEvent, { type: 'progress' }>
const progressOf = (events: RunEvent[]): Progress[] => events.filter((event): event is Progress => event.type === 'progress')

/** A query that no machine is done with before the test has seen how far it is and cancelled it. */
const ENDLESS = 'select sum(x.range * y.range) from range(400000) x, range(400000) y'

const run = async (sql: string, more: Partial<RunRequest> = {}, onEvent?: (event: RunEvent) => void): Promise<RunEvent[]> => {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId: 'tab', runId: 'run', sql, ...more }, (event) => {
    events.push(event)
    onEvent?.(event)
  })
  return events
}

describe('the percentage DuckDB gives', () => {
  it('is said where it tells something, and not at either end of the scale', () => {
    expect([-1, 0, 0.9, 1, 42.7, 98.9, 99.3, 100, NaN].map(percentSaid)).toEqual([null, null, null, 1, 42, 98, null, null, null])
  })

  it('is said once a statement takes long, each time it is higher, and taken back at its end', () => {
    vi.useFakeTimers()
    let percentage = 10
    const said: (number | null)[] = []
    const connection = { get progress() { return { percentage, rows_processed: 0n, total_rows_to_process: 0n } } }
    const over = watchProgress(connection, (percent) => said.push(percent))
    vi.advanceTimersByTime(PROGRESS_AFTER_MS - 1)
    expect(said).toEqual([])
    for (percentage of [10, 10.4, 12, 11, -1, 30]) vi.advanceTimersByTime(PROGRESS_EVERY_MS)
    expect(said).toEqual([10, 12, 30])
    over()
    percentage = 50
    vi.advanceTimersByTime(10 * PROGRESS_EVERY_MS)
    expect(said).toEqual([10, 12, 30, null])
    // Nothing is taken back of a statement of which nothing was said.
    watchProgress(connection, (percent) => said.push(percent))()
    expect(said).toHaveLength(4)
  })
})

describe('the progress of a run', () => {
  const cancelled = (event: RunEvent): void => {
    if (event.type === 'progress' && event.percent !== null) session.cancel('tab', event.runId)
  }

  it('is that of the only statement, without its line, and is taken back when it is stopped', async () => {
    const events = await run(ENDLESS, {}, cancelled)
    expect(end(events).status).toBe('cancelled')
    const [first, ...rest] = progressOf(events)
    expect(first.percent).toBeGreaterThan(0)
    expect(first).not.toHaveProperty('line')
    expect(rest.at(-1)?.percent).toBeNull()
  }, 60_000)

  it('has the line of the statement in a script of several', async () => {
    const events = await run(`select 1;\ngo\n-- slow\n${ENDLESS};\nselect 2`, {}, cancelled)
    expect(progressOf(events)[0]).toMatchObject({ line: 4 })
  }, 60_000)

  it('is told of a save as Parquet too, by its own id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-progress-'))
    try {
      const source = { ...sourceOf(await run('select 1 as a')), sql: ENDLESS }
      const path = join(dir, 'a.parquet')
      const events: Progress[] = []
      const saved = await session.exportParquet({ tabId: 'tab', runId: 'save', source, path, part: `${path}.0123456789ab.part` }, (event) => {
        events.push(event)
        cancelled(event)
      })
      expect(saved.cancelled).toBe(true)
      expect(events[0]).toMatchObject({ runId: 'save', type: 'progress' })
      expect(events.at(-1)?.percent).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('the counts of a script', () => {
  const counted = (events: RunEvent[]): unknown[] =>
    events.flatMap((event) => (event.type === 'message' ? [[event.text, event.place && `${event.place.line}:${event.place.column}`]] : []))

  it('have the place of their statements, past comments and right after GO', async () => {
    const script = 'select 1;\r\n-- two\r\n  select 2; select 3\nGO\nselect * from range(3);\ncreate table t(a int);\n\n/* more\n */ insert into t values (1), (2)'
    expect(counted(await run(script))).toEqual([
      ['(1 row)', '1:1'],
      ['(1 row)', '3:3'],
      ['(1 row)', '3:13'],
      ['(3 rows)', '5:1'],
      ['(2 rows affected)', '9:5']
    ])
  })

  it("have the script's own lines where selections are run", async () => {
    const pieces = [{ line: 1, script: 7, column: 5 }, { line: 2, script: 20 }]
    expect(counted(await run('select 1;\nselect 2', { pieces }))).toEqual([['(1 row)', '7:5'], ['(1 row)', '20:1']])
  })

  it('have none for the only statement', async () => {
    expect(counted(await run('\n\nselect 1;'))).toEqual([['(1 row)', undefined]])
  })
})
