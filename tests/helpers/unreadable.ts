/** What the tests of databases that cannot be read run scripts with, read the catalog with and lock a file with. */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { takeLogMark } from '../../src/engine/errors'
import { EngineSession } from '../../src/engine/session'
import type { RunTrace } from '../../src/engine/touched'
import { ENGINE_LOG_MARK_VARIABLE } from '../../src/shared/protocol'
import type { CatalogDatabase } from '../../src/shared/protocol'

const quoted = (path: string): string => `'${path.replaceAll("'", "''")}'`
/** What the tree would show of each database: the names in it, or why it cannot be read. */
export const shown = (catalog: CatalogDatabase[]): Record<string, string[] | string | undefined> =>
  Object.fromEntries(catalog.map(({ name, problem, objects, macros }) => [name, problem ?? [...objects, ...macros].map((entry) => entry.name)]))

// Node has SQLite of its own only from 22.13 on, and the tests are to run on 22.12 too.
export const sqlite = await import('node:sqlite').catch(() => null)

/** Whether DuckDB has its SQLite extension here: without it, attaching such a file would download it. */
async function hasSqlite(): Promise<boolean> {
  const instance = await DuckDBInstance.create(':memory:')
  const connection = await instance.connect()
  const reader = await connection.runAndReadAll("SELECT installed FROM duckdb_extensions() WHERE extension_name = 'sqlite_scanner'")
  const [row] = reader.getRows()
  connection.closeSync()
  instance.closeSync()
  return row?.[0] === true
}
/** Whether a SQLite file can be made and attached here. */
export const attachesSqlite = sqlite !== null && (await hasSqlite())

/**
 * Has another program lock a SQLite file, and gives what lets go of it. It has to be another: on Linux and macOS a lock
 * keeps out other processes only, and DuckDB would read a file that this one has locked.
 */
export async function lockElsewhere(path: string): Promise<() => Promise<void>> {
  // It lets go once it is told no more, so also when the tests end without saying so.
  const program = `
    const { DatabaseSync } = require('node:sqlite')
    const file = new DatabaseSync(process.argv[1])
    file.exec('BEGIN EXCLUSIVE')
    process.stdin.on('end', () => { file.exec('COMMIT'); file.close() }).resume()
    process.stdout.write('locked')`
  const child = spawn(process.execPath, ['--no-warnings', '-e', program, path], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  const ended = once(child, 'exit')
  const said = await Promise.race([once(child.stdout, 'data'), ended.then(([code]) => [`ended with ${code}`])])
  expect(String(said[0])).toBe('locked')
  return async () => {
    child.stdin.end()
    expect((await ended)[0]).toBe(0)
  }
}

export interface UnreadableHelpers {
  ran: (sql: string, cancelAfter?: number) => Promise<{ problems: string[]; trace: RunTrace; status?: string }>
  run: (sql: string) => Promise<RunTrace>
  attached: () => Promise<string>
}

/**
 * Before each test opens a session in memory, which `begin` is given with what is logged as an error, and makes a
 * temporary folder. After it closes the one and removes the other.
 */
export function eachUnreadable(begin: (session: EngineSession, logged: ReturnType<typeof vi.spyOn>) => void): UnreadableHelpers {
  let session: EngineSession
  let dir: string

  beforeEach(async () => {
    takeLogMark({ [ENGINE_LOG_MARK_VARIABLE]: '[QW mark] ' })
    dir = mkdtempSync(join(tmpdir(), 'queryworkshop-unreadable-'))
    session = await EngineSession.open(':memory:')
    begin(session, vi.spyOn(console, 'error').mockImplementation(() => undefined))
  })

  afterEach(() => {
    session.close()
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  /** Runs `sql`, and gives the errors it ended with and what it showed of the databases. `cancelAfter` cancels it that many milliseconds in. */
  async function ran(sql: string, cancelAfter?: number): Promise<{ problems: string[]; trace: RunTrace; status?: string }> {
    const problems: string[] = []
    let status: string | undefined
    const runId = String(Math.random())
    const running = session.run({ type: 'run', tabId: 'tab', runId, sql }, (event) => {
      if (event.type === 'message' && event.severity === 'error') problems.push(event.text)
      if (event.type === 'runEnd') status = event.status
    })
    if (cancelAfter !== undefined) setTimeout(() => session.cancel('tab', runId), cancelAfter)
    const trace = await running
    return { problems, trace, status }
  }

  /** Runs `sql`, which is to end without error, and gives what it showed of the databases. */
  async function run(sql: string): Promise<RunTrace> {
    const { problems, trace } = await ran(sql)
    expect(problems).toEqual([])
    return trace
  }

  /** Attaches a SQLite file with one table. */
  async function attached(): Promise<string> {
    const path = join(dir, 'lite.sqlite')
    const file = new sqlite!.DatabaseSync(path)
    file.exec('create table one (a integer)')
    file.close()
    await run(`attach ${quoted(path)} as lite`)
    return path
  }

  return { ran, run, attached }
}
