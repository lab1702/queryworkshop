/** Saving a result as Parquet: the types its columns get, and a window that is moved, asked or closed meanwhile. */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { CellValue, ResultSource } from '../src/shared/protocol'
import { end, inSession, quoted, rowsOf, sourcesOf } from './helpers/engineSession'

let dir: string
let session: EngineSession
const { run, save } = inSession(() => session)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-parquet-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('saving a result as Parquet', () => {
  it('takes a database named in another case for the same one', async () => {
    const { name } = await session.attach({ path: join(dir, 'sales.duckdb'), readOnly: false, create: true, alias: 'sales' })
    const events = await run(`USE ${name.toUpperCase()}; SELECT 42 AS n`)
    const source = events.flatMap((event) => (event.type === 'resultStart' && event.source ? [event.source] : []))[0]
    expect(source.context).toBe('SALES.main')
    await session.useDatabase('tab', 'memory')
    await session.useDatabase('tab', name)
    const path = join(dir, 'out.parquet')
    const saved = await session.exportParquet({ tabId: 'tab', runId: 'save', source, path, part: `${path}.part` })
    expect(saved).toEqual({ rows: 1, cancelled: false })
  })
})

describe('saving a GEOMETRY column as Parquet', () => {
  it('does not report the column as saved as another type', async () => {
    const events = await run(`SELECT 'POINT(1 2)'::GEOMETRY AS g, 1::HUGEINT AS h`)
    const source = events.flatMap((event) => (event.type === 'resultStart' && event.source ? [event.source] : []))[0]
    const path = join(dir, 'geo.parquet')
    const saved = await session.exportParquet({ tabId: 'tab', runId: 'save', source, path, part: `${path}.part` })
    // The HUGEINT is one Parquet lacks; the GEOMETRY is not.
    expect(saved.retyped?.map((column) => column.column)).toEqual(['h'])
  })
})

describe('saving results as Parquet while the window is being asked about its transaction', () => {
  const sourced = async (): Promise<ResultSource> => {
    const [source] = sourcesOf(await run('select 42 as answer', 't'))
    return source!
  }

  it('stops, and gives the window no connection, when the window is closed meanwhile', async () => {
    const source = await sourced()
    const path = join(dir, 'closed.parquet')
    // The probe takes the tab at once, and the save waits for it.
    const asked = session.openTransaction('t')
    const saving = session.exportParquet({ tabId: 't', runId: 'save', source, path, part: `${path}.part` })
    session.closeTab('t')
    expect(await saving).toEqual({ rows: 0, cancelled: true })
    await asked
    expect(existsSync(path)).toBe(false)
    expect(readdirSync(dir)).toEqual([])
    expect(session.tabDatabaseList().map((tab) => tab.tabId)).not.toContain('t')
  })

  it('stops when it is cancelled meanwhile', async () => {
    const source = await sourced()
    const path = join(dir, 'cancelled.parquet')
    const asked = session.openTransaction('t')
    const saving = session.exportParquet({ tabId: 't', runId: 'save', source, path, part: `${path}.part` })
    session.cancel('t', 'save')
    expect(await saving).toEqual({ rows: 0, cancelled: true })
    await asked
    expect(existsSync(path)).toBe(false)
    // The window is still there, and free.
    expect(rowsOf(await run('select 1', 't'))).toEqual([[1]])
  })

  it('stops before it asks DuckDB anything, when the window is closed while a database is being opened', async () => {
    const source = await sourced()
    const path = join(dir, 'queued.parquet')
    const internals = session as unknown as {
      utility: (task: unknown) => Promise<unknown>
      connectionFor: (tabId: string, database?: string) => Promise<unknown>
    }
    // The attach is held up, as one that replays a large file's log is, and the save waits for it.
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    const utility = internals.utility.bind(session)
    const slow = vi.spyOn(internals, 'utility').mockImplementation(async (task) => {
      await held
      return utility(task)
    })
    const connected = vi.spyOn(internals, 'connectionFor')
    try {
      const attaching = session.attach({ path: join(dir, 'slow.duckdb'), readOnly: false, create: true })
      const saving = session.exportParquet({ tabId: 'u', runId: 'save', source, path, part: `${path}.part` })
      session.closeTab('u')
      release()
      expect(await saving).toEqual({ rows: 0, cancelled: true })
      await attaching
      expect(connected).not.toHaveBeenCalledWith('u', undefined)
      expect(existsSync(path)).toBe(false)
      expect(existsSync(`${path}.part`)).toBe(false)
      expect(session.tabDatabaseList().map((tab) => tab.tabId)).not.toContain('u')
    } finally {
      slow.mockRestore()
      connected.mockRestore()
    }
  })

  it('is still made once the question is answered', async () => {
    const source = await sourced()
    const path = join(dir, 'made.parquet')
    const asked = session.openTransaction('t')
    expect(await session.exportParquet({ tabId: 't', runId: 'save', source, path, part: `${path}.part` })).toEqual({
      rows: 1,
      cancelled: false
    })
    expect(await asked).toBe(false)
    expect(existsSync(path)).toBe(true)
  })
})

describe('an INTERVAL saved as Parquet', () => {
  const back = async (path: string): Promise<CellValue[][]> => rowsOf(await run(`select * from read_parquet(${quoted(path)})`, 'reader'))

  it('keeps every digit, as text, and is said to be saved so', async () => {
    const path = join(dir, 'took.parquet')
    const sql =
      "select 1 id, timestamp '2024-05-01 10:00:00.250731' - timestamp '2024-04-30 09:59:58.000019' took, interval '1 microsecond' tiny, " +
      "-interval '3 days' back, interval '1 year 2 months' long"
    const shown = rowsOf(await run(sql))
    expect(await save(sql, path)).toEqual({
      rows: 1,
      cancelled: false,
      retyped: ['took', 'tiny', 'back', 'long'].map((column) => ({ column, from: 'INTERVAL', to: 'VARCHAR' }))
    })
    expect(await back(path)).toEqual(shown)
    expect(shown[0].slice(1, 3)).toEqual(['1 day 00:00:02.250712', '00:00:00.000001'])
    // And it is the same INTERVAL again once cast back.
    expect(rowsOf(await run(`select took::interval = (${sql.replace(/^select 1 id, (.*) took,.*$/, 'select $1')}) from read_parquet(${quoted(path)})`))).toEqual([[true]])
  })

  it('also inside a list, an array, a struct, a map or a union, and one of a type of its own', async () => {
    expect(end(await run('create type wait as interval')).status).toBe('ok')
    const one = "interval '1 microsecond'"
    const sql =
      `select [${one}] l, array_value(${one}, ${one}) a, {'i': ${one}, 'n': 5} s, map([${one}], [[${one}]]) m, ` +
      `union_value(u := ${one}) u, row(${one}, 1) r, (${one})::wait w`
    const shown = rowsOf(await run(sql))
    const path = join(dir, 'nested.parquet')
    const saved = await save(sql, path)
    expect(saved.retyped?.map(({ column }) => column)).toEqual(expect.arrayContaining(['l', 'a', 's', 'm', 'r', 'w']))
    const [l, , s, m, , r, w] = (await back(path))[0]
    const [L, , S, M, , , W] = shown[0]
    expect([l, s, m, w]).toEqual([L, S, M, W])
    expect(JSON.stringify(r)).toContain('00:00:00.000001')
    expect(JSON.stringify(await back(path)).match(/00:00:00\.000001/g)).toHaveLength(9)
  })
})
