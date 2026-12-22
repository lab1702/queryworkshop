import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DuckDBInstance } from '@duckdb/node-api'
import { logFailure, takeLogMark } from '../src/engine/errors'
import { engineLineCleaner } from '../src/main/logText'
import { ENGINE_LOG_MARK_VARIABLE } from '../src/shared/protocol'

/** The mark the engine of these tests was started with. */
const MARK = '[QW 0123456789abcdef] '

beforeEach(() => takeLogMark({ [ENGINE_LOG_MARK_VARIABLE]: MARK }))
afterEach(() => void vi.restoreAllMocks())

/** What logging an error prints, as it comes on the engine's stderr. */
function printed(error: unknown): string {
  const written = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  logFailure('It failed', error)
  expect(written.mock.calls).toHaveLength(1)
  const text = written.mock.calls[0].join(' ')
  written.mockRestore()
  return text
}

/** The lines that logging an error writes, after the mark that says the engine wrote them. */
function lines(error: unknown): string[] {
  const text = printed(error)
  expect(text.startsWith(MARK)).toBe(true)
  return text.slice(MARK.length).split('\n')
}

describe('a failure in the log of the engine', () => {
  it('is one line, without the SQL or the values DuckDB puts in its errors', async () => {
    const instance = await DuckDBInstance.create(':memory:')
    const connection = await instance.connect()
    try {
      await connection.run('create table people (name varchar primary key)')
      await connection.run("insert into people values ('Agda Karlsson')")
      const statements = [
        "select cast('Agda Karlsson' as integer)",
        "insert into people values ('Agda Karlsson')",
        "select 'Agda Karlsson' from\n  at Agda Karlsson",
        "select cast('it''s Agda\nKarlsson' as date)"
      ]
      for (const sql of statements) {
        const error = await connection.run(sql).then(
          () => null,
          (failure: unknown) => failure
        )
        expect(error).toBeInstanceOf(Error)
        const written = lines(error)
        expect(written).toHaveLength(1)
        expect(written[0]).toMatch(/^It failed: \w+ Error: /)
        expect(written[0]).not.toMatch(/Agda|Karlsson/)
        vi.restoreAllMocks()
      }
    } finally {
      connection.closeSync()
      instance.closeSync()
    }
  })

  it('keeps the words around what is quoted, and where in the engine it came from', () => {
    const [line] = lines(new Error(`IO Error: Can't open file "C:\\Data\\it's mine.duckdb": Access is denied.`))
    expect(line).toMatch(/^It failed: IO Error: Can't open file \(\.\.\.\): Access is denied\. \(at .*engineLog\.test\.ts:\d+:\d+\)?\)$/)
  })

  it('takes what is no error too', () => {
    expect(lines('just text')).toEqual(['It failed: just text'])
  })

  it('has the mark the engine was started with, which is taken out of its environment so nothing it runs can read it', () => {
    const env: NodeJS.ProcessEnv = { PATH: 'x', [ENGINE_LOG_MARK_VARIABLE]: '[QW another] ' }
    takeLogMark(env)
    expect(env).toEqual({ PATH: 'x' })
    expect(printed('just text')).toBe('[QW another] It failed: just text')
  })
})

describe('what of the engine\'s errors the log of the app has', () => {
  /** The lines the log would have of what the engine printed, for those it has any of. */
  const logged = (text: string): string[] => {
    const clean = engineLineCleaner('/home/me', MARK)
    return text.split('\n').flatMap((line) => clean(line) ?? [])
  }

  it('is a failure the engine wrote itself, also after a carriage return', () => {
    const failure = printed(new Error('Catalog Error: Table with name patients does not exist!'))
    expect(logged(failure)).toEqual(['It failed: Catalog Error: …'])
    expect(logged(printed(new Error('the catalog was not read')))).toEqual([expect.stringMatching(/^It failed: the catalog was not read \(at /)])
    // DuckDB's progress bar ends no line of its own.
    expect(logged(`  45% ▕██████▏ \r${failure}`)).toEqual(logged(failure))
  })

  it('is nothing of what DuckDB prints of its own, which has the SQL and the names of tables and columns', () => {
    const profile = [
      '╭─ Summary ───────────╮',
      '│ Total Time: 0.0027s │',
      '╭─ Table Scan ───────┚┖───────────────────╮',
      '│ Table: memory.main.patients             │',
      '│ Projections: ssn                        │',
      'select ssn from patients',
      "  where name = 'Smith'",
      '29\tCONNECTION\t2\t8\t7\t\t2026-12-21 21:41:14.550841+00\tQueryLog\tINFO\tselect ssn from patients',
      // What Node prints of an error nobody caught has the error's message and a line of the code.
      "Error: Binder Error: Referenced column ssn not found in FROM clause!",
      '    at Session.run (C:\\app\\out\\main\\engine.js:1:2)',
      ' 1: 00007FF6C0A4D8BF node::SetCppgcReference+15599'
    ].join('\n')
    expect(logged(profile)).toEqual([])
  })

  it('is nothing with the mark but at the start of a line, nor with a mark other than its engine\'s', () => {
    const failure = printed(new Error('Catalog Error: Table with name patients does not exist!'))
    // DuckDB prints the names a profile has, at the start of a line or after other text.
    expect(logged(`│ ${failure} │`)).toEqual([])
    expect(logged(`Projections: ${failure}`)).toEqual([])
    // The fixed mark there was before, as a name may have it, and the mark of another engine.
    expect(logged('\u001eQW: secret5_zz │')).toEqual([])
    expect(logged(failure.replace(MARK, '[QW fedcba9876543210] '))).toEqual([])
    // An engine started without one has nothing logged.
    expect(engineLineCleaner('/home/me', '')('It failed: just text')).toBeNull()
  })

  it('has V8 running out of memory noted as Electron says it, in the log\'s own words', () => {
    const electron =
      '[22504:1221/171512.104:ERROR:electron\\shell\\common\\node_bindings.cc:208] OOM error in V8: CALL_AND_RETRY_LAST Allocation failed - JavaScript heap out of memory'
    expect(logged(electron)).toEqual(['V8 ran out of memory (OOM error in V8).'])
    expect(logged('<--- Last few GCs --->\n[1:0x1]   1234 ms: Mark-Compact 4000.1 (4100.2) -> 3990.3 (4090.4) MB')).toEqual([])
  })

  it('has a crash of V8 noted in its own words, and not with what V8 printed', () => {
    expect(logged('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory')).toEqual([
      'V8 ran out of memory (FATAL ERROR).'
    ])
    expect(logged('FATAL ERROR: v8::ToLocalChecked Empty MaybeLocal')).toEqual(['V8 or Node stopped the engine (FATAL ERROR).'])
  })
})
