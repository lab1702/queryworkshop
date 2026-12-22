/** The profiles that actual plans are read from: the folder they are written in, and what a run does without it. */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'
import { end, errors, inSession, rowsOf, texts } from './helpers/engineSession'

let session: EngineSession
let closed = false
let runCounter = 0
const helpers = inSession(() => session)
const { run, count } = helpers

beforeEach(async () => {
  closed = false
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  if (!closed) session.close()
})

describe('the profiles written for actual plans', () => {
  const run = (sql: string, plan: 'actual', onEvent: (event: RunEvent) => void): Promise<RunEvent[]> => helpers.run(sql, 'tab', { plan }, onEvent)

  it('are written in a folder of their own that only this user can read, which is deleted on close', async () => {
    const { profiling } = session as unknown as { profiling: { folder?: { path: string } } }
    let folder: string | undefined
    let written: string[] = []
    const events = await run('select 42 as answer', 'actual', (event) => {
      // As the plan is sent the profile is still there, where DuckDB wrote it.
      if (event.type === 'plan') {
        folder = profiling.folder!.path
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

describe('the folder the profiles for actual plans are written in', () => {
  const run = (sql: string, tabId = 'tab', plan?: 'actual'): Promise<RunEvent[]> => helpers.run(sql, tabId, plan ? { plan } : {})
  const folderOf = (): string | undefined =>
    (session as unknown as { profiling: { folder?: { path: string } } }).profiling.folder?.path

  it('is not taken back when another folder has been made under its name', async () => {
    expect(end(await run('select 1', 'tab', 'actual')).status).toBe('ok')
    const first = folderOf()!
    expect(first).toBeDefined()
    // Something cleaning the temporary folder took it away, and someone else made one of that name.
    rmSync(first, { recursive: true, force: true })
    mkdirSync(first, { mode: 0o777 })
    try {
      expect(end(await run('select 2', 'tab', 'actual')).status).toBe('ok')
      const second = folderOf()!
      expect(second).not.toBe(first)
      expect(dirname(second)).toBe(tmpdir())
      // Nothing was written to the folder that is not this session's own, and it is not deleted on close.
      expect(readdirSync(first)).toEqual([])
      session.close()
      closed = true
      expect(statSync(first).isDirectory()).toBe(true)
    } finally {
      rmSync(first, { recursive: true, force: true })
    }
  })

  it('is still used while it is the one that was made', async () => {
    await run('select 1', 'tab', 'actual')
    const first = folderOf()
    await run('select 2', 'tab', 'actual')
    expect(folderOf()).toBe(first)
  })
})

describe('actual plans when the profile cannot be written', () => {
  /** Takes away the folders the profiles of actual plans are written in, as something cleaning the temporary folder would. */
  const removeProfileFolders = (): void => {
    for (const name of readdirSync(tmpdir())) {
      if (name.startsWith(`queryworkshop-profiles-${process.pid}-`)) rmSync(join(tmpdir(), name), { recursive: true, force: true })
    }
  }
  const runWith = async (sql: string, onEvent: (event: RunEvent) => void, tabId = 'tab'): Promise<RunEvent[]> => {
    const events: RunEvent[] = []
    const emit = (event: RunEvent): void => {
      events.push(event)
      onEvent(event)
    }
    await session.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql, plan: 'actual' }, emit)
    return events
  }
  const plansOf = (events: RunEvent[]): string[] => events.flatMap((event) => (event.type === 'plan' ? [event.plan.sql] : []))

  it('writes the next profile in a folder made again, when the folder was taken away between statements', async () => {
    expect(end(await run('create table q(i bigint)')).status).toBe('ok')
    let removed = false
    const events = await runWith('select 1 as a; insert into q select 42 returning i; select 2 as b', (event) => {
      if (event.type === 'resultEnd' && !removed) {
        removed = true
        removeProfileFolders()
      }
    })
    expect(removed).toBe(true)
    expect(end(events).status).toBe('ok')
    expect(errors(events)).toEqual([])
    expect(rowsOf(events)).toEqual([[1], ['42'], [2]])
    expect(plansOf(events).some((sql) => /insert into q/.test(sql))).toBe(true)
    expect(await count('q')).toBe(1)
  })

  it('reports a change DuckDB failed for want of writing its profile as made, inside a transaction too, and runs on', async () => {
    expect(end(await run('create table q(i bigint)')).status).toBe('ok')
    // Taken away again and again while the script runs, as a long INSERT does its work.
    const timer = setInterval(removeProfileFolders, 5)
    let events: RunEvent[]
    try {
      const script = 'begin; insert into q select count(*) from range(300000000) t(i) where i % 7 = 3; select 2 as after'
      events = await runWith(script, () => undefined)
    } finally {
      clearInterval(timer)
    }
    expect(end(events).status).toBe('ok')
    expect(errors(events)).toEqual([])
    expect(texts(events)).toContainEqual(
      expect.stringMatching(/could not write its actual plan.*What it changes was changed, and it is part of the transaction.*Actual plans are off/s)
    )
    // The script went on after it.
    expect(rowsOf(events).at(-1)).toEqual([2])
    expect(await session.openTransaction('tab')).toBe(true)
    expect(end(await run('commit')).status).toBe('ok')
    expect(await count('q')).toBe(1)
  })

  it('keeps the rows of a query that had arrived when its profile could not be written, and says so', async () => {
    let removed = false
    const events = await runWith('select * from range(100000) t(i); select 3 as after', (event) => {
      if (event.type === 'rows' && !removed) {
        removed = true
        removeProfileFolders()
      }
    })
    expect(end(events).status).toBe('ok')
    expect(errors(events)).toEqual([])
    expect(texts(events)).toContainEqual(expect.stringMatching(/could not write its actual plan.*The grid has only the rows that had arrived/s))
    expect(rowsOf(events).at(-1)).toEqual([3])
    expect(plansOf(events)).toEqual([])
  })
})
