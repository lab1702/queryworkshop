/** What the tests of the engine's session run scripts with, and read what a run sent with. */
import { readFileSync } from 'node:fs'
import type { EngineSession } from '../../src/engine/session'
import type { CellValue, ExportResult, ResultSource, RunEvent, RunRequest } from '../../src/shared/protocol'

export type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

export const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd
export const rowsOf = (events: RunEvent[]): CellValue[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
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

export interface SessionHelpers {
  /** Starts a run without waiting for it. What it emits is in `events` once `done` resolves. */
  start: (tabId: string, sql: string, runId?: string, plan?: RunRequest['plan']) => { events: RunEvent[]; done: Promise<unknown> }
  /** Resolves once every run that was started has ended. */
  settled: () => Promise<unknown>
  run: (sql: string, tabId?: string, more?: Partial<RunRequest>, onEvent?: (event: RunEvent, runId: string) => void) => Promise<RunEvent[]>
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

  const launch = (request: Omit<RunRequest, 'type'>, onEvent?: (event: RunEvent, runId: string) => void): ReturnType<SessionHelpers['start']> => {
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
    start: (tabId, sql, runId = `run-${++runCounter}`, plan) => launch({ tabId, runId, sql, ...(plan ? { plan } : {}) }),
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
