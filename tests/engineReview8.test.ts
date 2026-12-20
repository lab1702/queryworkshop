import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { CellValue, RunEvent } from '../src/shared/protocol'

let session: EngineSession
let closed = false
let runCounter = 0

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

async function run(sql: string, plan?: 'actual', emit?: (event: RunEvent) => void): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId: 'tab', runId: `run-${++runCounter}`, sql, ...(plan ? { plan } : {}) }, (event) => {
    events.push(event)
    emit?.(event)
  })
  return events
}

const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd
const rowsOf = (events: RunEvent[]): CellValue[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))

beforeEach(async () => {
  closed = false
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  if (!closed) session.close()
})

describe('the profiles written for actual plans', () => {
  it('are written in a folder of their own that only this user can read, which is deleted on close', async () => {
    const profiling = (session as unknown as { profiling: Map<string, { path: string }> }).profiling
    let folder: string | undefined
    let written: string[] = []
    const events = await run('select 42 as answer', 'actual', (event) => {
      // As the plan is sent the profile is still there, where DuckDB wrote it.
      if (event.type === 'plan') {
        folder = dirname(profiling.get('tab')!.path)
        written = readdirSync(folder)
      }
    })
    expect(end(events).status).toBe('ok')
    expect(events.filter((event) => event.type === 'plan')).toHaveLength(1)
    // Not the temporary folder itself, which on Linux every user can list.
    expect(folder).toBeDefined()
    expect(folder).not.toBe(tmpdir())
    expect(dirname(folder!)).toBe(tmpdir())
    expect(written).toHaveLength(1)
    // Windows has no such modes; its temporary folder is the user's own.
    if (process.platform !== 'win32') expect(statSync(folder!).mode & 0o077).toBe(0)
    session.close()
    closed = true
    expect(existsSync(folder!)).toBe(false)
  })
})

describe('a TIMESTAMPTZ inside an unnamed struct', () => {
  it('is sent in the time zone of the query window, alone and inside a list', async () => {
    // No plain TIMESTAMPTZ column beside it: one would have the same instant written in the zone for it.
    const events = await run(
      "set timezone = 'America/New_York'; " +
        "select row(v) as b, [row(v)] as c, v::varchar as text from (select timestamptz '2024-07-01 12:00:00+00' as v)"
    )
    expect(end(events).status).toBe('ok')
    const [[b, c, text]] = rowsOf(events)
    expect(text).toBe('2024-07-01 08:00:00-04')
    // Not '2024-07-01 12:00:00+00', the same instant in UTC.
    expect([b, c]).toEqual([[text], [[text]]])
  })
})

describe('a Parquet export whose part path names a folder', () => {
  it('leaves the folder and what is in it, as the path comes from the page', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'qw-part-'))
    writeFileSync(join(folder, 'keep.txt'), 'kept')
    try {
      // A query window in an open transaction cannot export; the part is let go of on the way out.
      await run('begin')
      await expect(
        session.exportParquet({
          tabId: 'tab',
          runId: `export-${++runCounter}`,
          source: { sql: 'select 1', context: 'memory.main' },
          path: join(folder, 'out.parquet'),
          part: folder,
          database: 'memory'
        })
      ).rejects.toThrow()
      expect(readdirSync(folder)).toEqual(['keep.txt'])
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
