import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'

/** While `held` is set every delete fails, as it does on Windows for a file another program has open. */
const files = vi.hoisted(() => ({ held: false }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const rmSync: typeof actual.rmSync = (path, options) => {
    if (files.held) throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${String(path)}'`), { code: 'EPERM' })
    actual.rmSync(path, options)
  }
  return { ...actual, rmSync, default: { ...actual, rmSync } }
})

let dir: string
let session: EngineSession
let runCounter = 0

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

async function run(sql: string, plan?: 'actual', emit?: (event: RunEvent) => void): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId: 'tab', runId: `run-${++runCounter}`, sql, plan }, (event) => {
    events.push(event)
    emit?.(event)
  })
  return events
}

const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-cleanup-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  files.held = false
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a temporary file that cannot be deleted', () => {
  it('does not keep the query window busy after a run with actual plans', async () => {
    // Held from the moment the plan has been read, so that putting the settings back is what meets it.
    const events = await run('select 1 as one', 'actual', (event) => {
      if (event.type === 'plan') files.held = true
    })
    expect(events.filter((event) => event.type === 'plan')).toHaveLength(1)
    expect(end(events)).toMatchObject({ type: 'runEnd', status: 'ok' })
    expect(end(await run('select 2')).status).toBe('ok')
    // Profiling was still turned off.
    files.held = false
    const settings = await run("select current_setting('enable_profiling')")
    expect(settings).toContainEqual(expect.objectContaining({ type: 'rows', rows: [[null]] }))
  })

  it('runs the rest of the script when the profile of a statement cannot be deleted, and never shows it for the next', async () => {
    // Held from the moment the first statement's plan has been read, as the second statement starts.
    // The second statement writes no profile of its own, so a file left where the first one's was
    // would be read again and shown as its plan.
    const events = await run('select 1 as first_marker; create table made_here (i integer); select 3 as third_marker', 'actual', (event) => {
      if (event.type === 'plan') files.held = true
    })
    expect(end(events)).toMatchObject({ type: 'runEnd', status: 'ok' })
    const rows = events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
    expect(rows).toEqual([[1], [3]])
    // Each plan is the statement's own: the file left behind is the first one's, and is not read again.
    const plans = events.flatMap((event) => (event.type === 'plan' ? [event.plan.sql] : []))
    expect(plans).toEqual(['select 1 as first_marker', 'select 3 as third_marker'])
    files.held = false
    expect(end(await run('select 4', 'actual')).status).toBe('ok')
  })

  it('does not keep the query window busy after its results were saved as Parquet', async () => {
    const save = (name: string, sql: string): ReturnType<EngineSession['exportParquet']> =>
      session.exportParquet({
        tabId: 'tab',
        runId: `export-${++runCounter}`,
        source: { sql, context: 'memory.main' },
        path: join(dir, name),
        part: join(dir, `${name}.part`)
      })
    files.held = true
    expect(await save('kept.parquet', 'select 1 as a')).toEqual({ rows: 1, cancelled: false })
    // The query's own error is what is reported, not the delete's; and the window is free either way.
    await expect(save('failed.parquet', 'select * from nope')).rejects.toThrow(/nope/)
    expect(end(await run('select 2')).status).toBe('ok')
    files.held = false
    expect(readdirSync(dir)).toEqual(['kept.parquet'])
  })
})
