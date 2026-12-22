/** How the values of a result, and the types of its columns, are written: as DuckDB writes them. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { ColumnInfo, RunEvent } from '../src/shared/protocol'
import { end, errors, inSession, rowsOf, sourcesOf } from './helpers/engineSession'

let dir: string
let session: EngineSession
const { run } = inSession(() => session)

const columnsOf = (events: RunEvent[]): ColumnInfo[] =>
  events.flatMap((event) => (event.type === 'resultStart' ? event.columns : []))

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-values-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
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

describe('a BLOB with a backslash byte in it', () => {
  it('is written as DuckDB writes it, which casts back to the same bytes', async () => {
    const events = await run(
      "select '\\x5Cx41'::blob as a, 'a\\x5Cb'::blob as b, '\\x00\"''\\x7F\\xFFz'::blob as c, " +
        "('\\x5Cx41'::blob)::varchar as a_text, ('a\\x5Cb'::blob)::varchar as b_text, ('\\x00\"''\\x7F\\xFFz'::blob)::varchar as c_text, " +
        "[('\\x5C'::blob)] as nested"
    )
    expect(end(events).status).toBe('ok')
    const [[a, b, c, aText, bText, cText, nested]] = rowsOf(events)
    // Not `\x41`, which is the 1-byte blob 'A', nor `a\b`, which DuckDB cannot cast back at all.
    expect(a).toBe('\\x5Cx41')
    expect(b).toBe('a\\x5Cb')
    expect([a, b, c]).toEqual([aText, bText, cText])
    expect(nested).toEqual(['\\x5C'])
    // And what is shown casts back to the bytes the result had.
    const back = await run(`select octet_length('${String(a)}'::blob) as a, octet_length('${String(b)}'::blob) as b`)
    expect(rowsOf(back)).toEqual([['4', '3']])
  })
})

describe('the type a column is labelled with', () => {
  it('names JSON inside a list, struct, map, array or union as JSON, as DuckDB does', async () => {
    const events = await run(
      `select ['{"a":1}'::json] as j, {'k': '{}'::json} as s, map {'k': '{}'::json} as m, ['{}'::json, '[]'::json]::json[2] as a,
              union_value(k := '{}'::json) as u, '{}'::json as x, [1, 2] as l, {'n': 1} as plain`
    )
    expect(errors(events)).toEqual([])
    expect(Object.fromEntries(columnsOf(events).map((column) => [column.name, column.type]))).toEqual({
      j: 'JSON[]',
      s: 'STRUCT("k" JSON)',
      m: 'MAP(VARCHAR, JSON)',
      a: 'JSON[2]',
      u: 'UNION("k" JSON)',
      x: 'JSON',
      l: 'INTEGER[]',
      plain: 'STRUCT("n" INTEGER)'
    })
  })

  it('does not report a list of JSON as of another type once it is saved as Parquet', async () => {
    const events = await run(`select ['{"a":1}'::json] as j`)
    const [source] = sourcesOf(events)
    const saved = await session.exportParquet({
      tabId: 'tab',
      runId: 'save',
      source: source!,
      path: join(dir, 'j.parquet'),
      part: join(dir, 'j.parquet.part')
    })
    expect(saved).toEqual({ rows: 1, cancelled: false })
  })

  it('names JSON inside a struct as JSON where saving as Parquet reports the column as of another type, as the grid does', async () => {
    const sql = `select {'h': 1::hugeint, 'j': '{}'::json} as st, {'k': ['{}'::json]} as kept`
    const events = await run(sql)
    expect(errors(events)).toEqual([])
    expect(columnsOf(events).map((column) => column.type)).toEqual(['STRUCT("h" HUGEINT, "j" JSON)', 'STRUCT("k" JSON[])'])
    const [source] = sourcesOf(events)
    const saved = await session.exportParquet({
      tabId: 'tab',
      runId: 'save',
      source: source!,
      path: join(dir, 'st.parquet'),
      part: join(dir, 'st.parquet.part')
    })
    // The file holds the JSON as JSON, nested as it is; only the HUGEINT is another type there.
    expect(saved).toEqual({
      rows: 1,
      cancelled: false,
      retyped: [{ column: 'st', from: 'STRUCT("h" HUGEINT, "j" JSON)', to: 'STRUCT("h" DECIMAL(38,0), "j" JSON)' }]
    })
  })
})
