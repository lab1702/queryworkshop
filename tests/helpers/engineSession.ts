/** What the tests of the engine's session run scripts with, and read what a run sent with. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect } from 'vitest'
import { EngineSession } from '../../src/engine/session'
import type { CellValue, ColumnInfo, ExportResult, ResultSource, RunEvent, RunRequest } from '../../src/shared/protocol'

export type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

export const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd
export const rowsOf = (events: RunEvent[]): CellValue[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
/** The columns of the first result. */
export const columnsOf = (events: RunEvent[]): ColumnInfo[] => events.find((event) => event.type === 'resultStart')?.columns ?? []
export const messages = (events: RunEvent[], severity?: 'info' | 'error'): string[] =>
  events.flatMap((event) => (event.type === 'message' && (severity === undefined || event.severity === severity) ? [event.text] : []))
export const texts = (events: RunEvent[]): string[] => messages(events)
export const errors = (events: RunEvent[]): string[] => messages(events, 'error')
export const planCount = (events: RunEvent[]): number => events.filter((event) => event.type === 'plan').length
/** The source of each result, undefined for one that has none. */
export const sourcesOf = (events: RunEvent[]): (ResultSource | undefined)[] =>
  events.flatMap((event) => (event.type === 'resultStart' ? [event.source] : []))
/** The source of the first result that has one. */
export const sourceOf = (events: RunEvent[]): ResultSource =>
  events.flatMap((event) => (event.type === 'resultStart' && event.source ? [event.source] : []))[0]

/** A path as the text of a SQL string, with forward slashes, which DuckDB takes on Windows too. */
export const pathInSql = (path: string): string => path.replaceAll('\\', '/').replaceAll("'", "''")
/** The same as a SQL string literal. */
export const quoted = (path: string): string => `'${pathInSql(path)}'`
/** The statement DuckDB last wrote a profile for, in the file the user named. */
export const profiled = (path: string): string => (JSON.parse(readFileSync(path, 'utf8')) as { query: { sql: string } }).query.sql

/**
 * Runs for half a minute or so, longer than a test may take, and sends no row before it ends. It does
 * end, so that a cancel that is lost fails its test instead of holding up every test after it.
 */
export const SLOW = 'select count(*) from range(10000000000) t(i) where i % 7 = 3'

/**
 * Resolves once the first result of a run has begun, given the `events` it sends. The engine is then waiting on
 * DuckDB for that result's rows, so a query as long as `SLOW` is under way.
 */
export const untilReading = (events: RunEvent[]): Promise<void> =>
  expect.poll(() => events.some((event) => event.type === 'resultStart'), { timeout: 15_000 }).toBe(true)

type OnEvent = (event: RunEvent, runId: string) => void

/**
 * Before each test makes a temporary folder with `name` in its name and opens a session in memory, which `begin` is
 * given. After it closes the session `current` gives, as a test may have opened another, and removes the folder.
 */
export function eachInMemory(name: string, begin: (session: EngineSession, dir: string) => void, current: () => EngineSession): void {
  let dir: string
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), `queryworkshop-${name}-`))
    begin(await EngineSession.open(':memory:'), dir)
  })
  afterEach(() => {
    current().close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
}

export interface SessionHelpers {
  /** Starts a run without waiting for it. What it has sent so far is in `events`, and all of it once `done` resolves. */
  start: (tabId: string, sql: string, runId?: string, more?: Partial<RunRequest>, onEvent?: OnEvent) => { events: RunEvent[]; done: Promise<unknown> }
  /** Resolves once every run that was started has ended. */
  settled: () => Promise<unknown>
  run: (sql: string, tabId?: string, more?: Partial<RunRequest>, onEvent?: OnEvent) => Promise<RunEvent[]>
  /** The first value of the first row. */
  value: (sql: string, tabId?: string) => Promise<unknown>
  count: (table: string, tabId?: string) => Promise<number>
  /** Runs `sql` in `tab` and saves its first result as Parquet to `path`. */
  save: (sql: string, path: string, more?: { file?: string | null; tabId?: string }) => Promise<ExportResult>
  /** Holds the queue of attaches and detaches until `release` is called, as a slow attach would. */
  holdAdmin: () => () => void
}

/** Works in the session `current` gives at the time of each call, as a test file opens one for each test. */
export function inSession(current: () => EngineSession): SessionHelpers {
  let runCounter = 0
  const started: Promise<unknown>[] = []

  const launch = (request: Omit<RunRequest, 'type'>, onEvent?: OnEvent): ReturnType<SessionHelpers['start']> => {
    const events: RunEvent[] = []
    const done = current().run({ type: 'run', ...request }, (event) => {
      events.push(event)
      onEvent?.(event, request.runId)
    })
    started.push(done)
    return { events, done }
  }

  const run: SessionHelpers['run'] = async (sql, tabId = 'tab', more = {}, onEvent) => {
    const { events, done } = launch({ tabId, runId: `run-${++runCounter}`, sql, ...more }, onEvent)
    await done
    return events
  }

  return {
    start: (tabId, sql, runId = `run-${++runCounter}`, more = {}, onEvent) => launch({ tabId, runId, sql, ...more }, onEvent),
    settled: () => Promise.all(started.splice(0)),
    run,
    value: async (sql, tabId = 'reader') => rowsOf(await run(sql, tabId))[0]?.[0],
    count: async (table, tabId = 'other') => Number(rowsOf(await run(`select count(*) from ${table}`, tabId))[0][0]),
    save: async (sql, path, more = {}) => {
      const tabId = more.tabId ?? 'tab'
      const source = sourceOf(await run(sql, tabId))
      return current().exportParquet({ tabId, runId: `save-${++runCounter}`, source, path, part: `${path}.0123456789ab.part`, ...more })
    },
    holdAdmin: () => {
      let release = (): void => undefined
      const held = new Promise<void>((resolve) => (release = resolve))
      void (current() as unknown as { admin: (task: () => Promise<void>) => Promise<void> }).admin(() => held)
      return release
    }
  }
}
