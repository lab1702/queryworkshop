import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { CellValue, ResultSource, RunEvent } from '../src/shared/protocol'

let dir: string
let session: EngineSession
let closed = false
let runCounter = 0

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

async function run(sql: string, tabId = 'tab', plan?: 'actual'): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql, ...(plan ? { plan } : {}) }, (event) => events.push(event))
  return events
}

const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd
const rowsOf = (events: RunEvent[]): CellValue[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
const texts = (events: RunEvent[]): string[] => events.flatMap((event) => (event.type === 'message' ? [event.text] : []))
const sourcesOf = (events: RunEvent[]): (ResultSource | undefined)[] =>
  events.flatMap((event) => (event.type === 'resultStart' ? [event.source] : []))

beforeEach(async () => {
  closed = false
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review9-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  if (!closed) session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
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

describe('reopening a database whose file cannot be opened again either way', () => {
  it('takes it out of the search path of the other query windows, as a detach does', async () => {
    await session.attach({ path: join(dir, 'sales.duckdb'), readOnly: false, create: true, alias: 'sales' })
    expect(end(await run("set search_path = 'memory.main,sales.main'", 't2')).status).toBe('ok')
    // Stands in for a drive that has dropped: every ATTACH on the utility connection fails.
    const internals = session as unknown as { utilityConnection: { run: (sql: string) => Promise<unknown> } }
    const utility = internals.utilityConnection
    const realRun = utility.run.bind(utility)
    utility.run = (sql: string) => (/^ATTACH/i.test(sql) ? Promise.reject(new Error('IO Error: the drive is gone')) : realRun(sql))
    await expect(session.setReadOnly('sales', true)).rejects.toThrow(/the drive is gone/)
    utility.run = realRun
    expect((await session.catalog()).map((database) => database.name)).not.toContain('sales')
    // Not "Catalog "sales" does not exist!" for a query that has nothing to do with it.
    const events = await run('select * from range(1)', 't2')
    expect(end(events).status).toBe('ok')
    expect(rowsOf(events)).toEqual([['0']])
  })

  it('leaves the search path alone when the database could be put back as it was', async () => {
    await session.attach({ path: join(dir, 'sales.duckdb'), readOnly: false, create: true, alias: 'sales' })
    expect(end(await run("set search_path = 'memory.main,sales.main'", 't2')).status).toBe('ok')
    const internals = session as unknown as { utilityConnection: { run: (sql: string) => Promise<unknown> } }
    const utility = internals.utilityConnection
    const realRun = utility.run.bind(utility)
    // Only the read-only one fails: the database is attached again as it was.
    utility.run = (sql: string) => (/^ATTACH.*READ_ONLY/i.test(sql) ? Promise.reject(new Error('IO Error: no')) : realRun(sql))
    await expect(session.setReadOnly('sales', true)).rejects.toThrow(/no/)
    utility.run = realRun
    const path = await run("select current_setting('search_path') as p", 't2')
    expect(rowsOf(path)).toEqual([['memory.main,sales.main']])
  })
})

describe('the folder the profiles for actual plans are written in', () => {
  const folderOf = (): string | undefined =>
    (session as unknown as { profileFolder?: { path: string } }).profileFolder?.path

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

describe('a database a script attached with options DuckDB does not list', () => {
  for (const option of ["DEFAULT_TABLE 'x'", "RECOVERY_MODE 'no_wal_writes'"]) {
    it(`is neither reopened nor remembered when attached with ${option.split(' ')[0]}`, async () => {
      const path = join(dir, 'd5.duckdb').replaceAll("'", "''")
      const made = await run(`attach '${path}' as d5 (${option}); create table d5.x as select 42 as v`)
      expect(end(made).status).toBe('ok')
      await expect(session.setReadOnly('d5', true)).rejects.toThrow(/cannot repeat/)
      const d5 = (await session.catalog()).find((database) => database.name === 'd5')
      expect(d5?.reopenable).toBe(false)
      expect(d5?.readOnly).toBe(false)
      if (option.startsWith('DEFAULT_TABLE')) expect(rowsOf(await run('select * from d5'))).toEqual([[42]])
    })
  }

  it('is reopenable again once it is attached anew without them', async () => {
    const path = join(dir, 'd5.duckdb').replaceAll("'", "''")
    expect(end(await run(`attach '${path}' as d5 (DEFAULT_TABLE 'x'); detach d5; attach '${path}' as d5`)).status).toBe('ok')
    const d5 = (await session.catalog()).find((database) => database.name === 'd5')
    expect(d5?.reopenable).toBeUndefined()
    await session.setReadOnly('d5', true)
  })

  it('does not hold back one attached plainly', async () => {
    const path = join(dir, 'plain.duckdb').replaceAll("'", "''")
    expect(end(await run(`attach '${path}' as plain`)).status).toBe('ok')
    expect((await session.catalog()).find((database) => database.name === 'plain')?.reopenable).toBeUndefined()
    await session.setReadOnly('plain', true)
  })
})

describe('saving a result as Parquet after the time zone has changed', () => {
  const save = (source: ResultSource, name: string): ReturnType<EngineSession['exportParquet']> =>
    session.exportParquet({
      tabId: 'tab',
      runId: `export-${++runCounter}`,
      source,
      path: join(dir, name),
      part: join(dir, `${name}.part`),
      database: 'memory'
    })
  const query =
    "select timestamptz '2024-01-01 00:00:00' as t, (timestamptz '2024-07-01 02:00:00+00')::date as d, " +
    "strftime(timestamptz '2024-07-01 02:00:00+00', '%H') as h"

  it('is refused, rather than save other instants, dates and hours than the grid shows', async () => {
    const events = await run(`set timezone = 'America/New_York'; ${query}`)
    expect(end(events).status).toBe('ok')
    const [source] = sourcesOf(events)
    expect(source).toMatchObject({ context: 'memory.main', timeZone: 'America/New_York' })
    expect(end(await run("set timezone = 'Asia/Tokyo'")).status).toBe('ok')
    await expect(save(source!, 'zoned.parquet')).rejects.toThrow(/time zone America\/New_York.*now in Asia\/Tokyo/)
    expect(readdirSync(dir).filter((name) => name.includes('parquet'))).toEqual([])
    // Back in the zone it ran in, it is saved.
    await run("set timezone = 'America/New_York'")
    expect(await save(source!, 'zoned.parquet')).toEqual({ rows: 1, cancelled: false })
  })

  it('records the zone a later SET in the same script changed to', async () => {
    const events = await run(`select 1 as a; set timezone = 'Asia/Tokyo'; select 2 as b`)
    expect(texts(events).some((text) => /error/i.test(text))).toBe(false)
    const [first, second] = sourcesOf(events)
    expect(second?.timeZone).toBe('Asia/Tokyo')
    expect(first?.timeZone).not.toBe('Asia/Tokyo')
  })
})
