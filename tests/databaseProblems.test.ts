// What is said of a database file that is encrypted or was cut short, going by what DuckDB itself says of such files.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { problemNotice, reasonOf } from '../src/renderer/src/problems'
import type { RunEvent } from '../src/shared/protocol'

const CUT_SHORT = 'The file is incomplete or damaged: it ends too early.'
// With a quote in it, which the path in an ATTACH has to have doubled.
const folder = mkdtempSync(join(tmpdir(), "queryworkshop-anna's files-"))
const file = (name: string): string => join(folder, name)
const quoted = (name: string): string => `'${file(name).replaceAll("'", "''")}'`

let session: EngineSession
async function run(sql: string): Promise<{ status: string; errors: string[] }> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId: 'tab', runId: crypto.randomUUID(), sql }, (event) => events.push(event))
  return {
    status: (events.at(-1) as Extract<RunEvent, { type: 'runEnd' }>).status,
    errors: events.flatMap((event) => (event.type === 'message' && event.severity === 'error' ? [event.text] : []))
  }
}
/** Opens a file as File > Open Database does, which it cannot be. Resolves to what DuckDB said. */
async function failure(name: string): Promise<unknown> {
  return session.attach({ path: file(name), readOnly: false, create: false }).then(
    () => expect.fail(`${name} was opened`),
    (error: unknown) => error
  )
}

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
  const setup = await run(`
    attach ${quoted('locked.duckdb')} as locked (encryption_key 'secret'); create table locked.t as select 42 as a; detach locked;
    attach ${quoted('whole.duckdb')} as whole; create table whole.t as select range a, 'x' || range b from range(200000); detach whole;
  `)
  expect(setup).toEqual({ status: 'ok', errors: [] })
})

afterAll(() => {
  session.close()
  rmSync(folder, { recursive: true, force: true })
})

describe('a database file that is encrypted', () => {
  it('is said to be, with the statement that opens it', async () => {
    const error = await failure('locked.duckdb')
    const notice = problemNotice('Could not open "locked.duckdb"', error, file('locked.duckdb'))
    const attach = `ATTACH ${quoted('locked.duckdb')} (ENCRYPTION_KEY '...')`
    expect(notice.text).toBe(`Could not open "locked.duckdb": This file is encrypted. Open it from a query window with ${attach}.`)
    expect(notice.detail).toMatch(/Cannot open encrypted database .* without a key/)
    // With the wrong key a script says so, and with the right one it opens the file.
    expect((await run(attach.replace('...', 'wrong'))).errors.join()).toContain('Wrong encryption key')
    expect(await run(`${attach.replace('...', 'secret')}; select a from locked.t; detach locked`)).toEqual({ status: 'ok', errors: [] })
  })
})

describe('a database file that was cut short', () => {
  it('is said to be incomplete or damaged, wherever it ends, with what DuckDB said in the detail', async () => {
    const whole = readFileSync(file('whole.duckdb'))
    // In the first header, at the end of a header and in the next one, and in the data at a few places.
    for (const length of [100, 4096, 5000, 8192, 9000, 12288, 20000, whole.length >> 1, whole.length - 1000, whole.length - 1]) {
      writeFileSync(file('cut.duckdb'), whole.subarray(0, length))
      const error = await failure('cut.duckdb')
      const { text, detail } = problemNotice('Could not open "cut.duckdb"', error, file('cut.duckdb'))
      // Windows says in its own language that it reached the end: that is then left as it is.
      if (/ReadFile/.test(detail!) && !/Reached the end of the file/.test(detail!)) continue
      expect(text, `${length} bytes: ${detail}`).toBe(`Could not open "cut.duckdb": ${CUT_SHORT}`)
      expect(detail).toMatch(/IO Error: Could not read/)
    }
  })

  it('is not said of an empty file, or of one that never was a database', async () => {
    writeFileSync(file('empty.duckdb'), '')
    writeFileSync(file('text.duckdb'), 'name,amount\nann,1\n'.repeat(1000))
    for (const name of ['empty.duckdb', 'text.duckdb']) {
      expect(reasonOf(String((await failure(name)) as Error), file(name))).toContain('is not a valid DuckDB database file')
    }
  })

  it('is known by the sentences of every system, and of the file itself only', () => {
    const path = '/home/anna/sales.duckdb'
    const of = (text: string): string => reasonOf(text, path)
    expect(of(`IO Error: Could not read all bytes from file "${path}": wanted=4096 read=904`)).toBe(CUT_SHORT)
    expect(of(`IO Error: Could not read enough bytes from file "${path}": attempted to read 4096 bytes from location 8192`)).toBe(CUT_SHORT)
    expect(of(`IO Error: Could not read file "${path}" (error in ReadFile(location: 4096, nr_bytes: 4096)): Reached the end of the file.\r\n`)).toBe(CUT_SHORT)
    // By another path to it, as through a link.
    expect(of('IO Error: Could not read all bytes from file "/mnt/real/sales.duckdb": wanted=4096 read=904')).toBe(CUT_SHORT)
    for (const other of [
      `IO Error: Could not read all bytes from file "${path}.wal": wanted=4096 read=904`,
      'IO Error: Could not read all bytes from file "/srv/data/sales.parquet": wanted=4096 read=904',
      `IO Error: Could not read file "${path}" (error in ReadFile(location: 4096, nr_bytes: 4096)): Access is denied.`,
      `IO Error: Could not read from file "${path}": Input/output error`,
      `Conversion Error: Could not convert string 'Could not read all bytes from file "${path}": wanted=1 read=0' to INT32`,
      `Catalog Error: Cannot open encrypted database "/srv/other.duckdb" without a key`
    ]) {
      expect(of(other), other).not.toMatch(/incomplete|This file is encrypted/)
    }
  })
})
