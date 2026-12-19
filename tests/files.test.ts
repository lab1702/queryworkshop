import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { MAX_RECENT_FILES, fileKind, fileName, previewScript, previewStatement, withRecent } from '../src/shared/files'
import type { RunEvent } from '../src/shared/protocol'

describe('fileKind', () => {
  it('goes by the extension, whatever its case', () => {
    expect(fileKind('C:\\data\\Sales.CSV')).toBe('csv')
    expect(fileKind('/data/sales.tsv')).toBe('csv')
    expect(fileKind('/data/sales.parquet')).toBe('parquet')
    expect(fileKind('/data/events.ndjson')).toBe('json')
    expect(fileKind('/data/shop.duckdb')).toBe('database')
    expect(fileKind('C:\\work\\Report.SQL')).toBe('sql')
    expect(previewStatement('/work/report.sql')).toBeNull()
  })

  it('accepts compressed text files but not other compressed files', () => {
    expect(fileKind('/data/sales.csv.gz')).toBe('csv')
    expect(fileKind('/data/events.jsonl.zst')).toBe('json')
    expect(fileKind('/data/sales.parquet.gz')).toBeNull()
    expect(fileKind('/data/shop.duckdb.gz')).toBeNull()
  })

  it('does not know files without a usable extension', () => {
    expect(fileKind('/data/notes.txt')).toBeNull()
    expect(fileKind('/data/folder')).toBeNull()
    expect(fileKind('/data.csv/folder')).toBeNull()
    expect(fileKind('/data/.csv')).toBeNull()
    expect(fileKind('')).toBeNull()
  })
})

describe('previewScript', () => {
  it('writes one query per data file and skips the rest', () => {
    expect(previewScript(['C:\\data\\a.csv', '/x/shop.duckdb', '/x/b.parquet', '/x/readme.md'])).toBe(
      "-- a.csv\nSELECT * FROM read_csv('C:\\data\\a.csv') LIMIT 1000;\n\n" +
        "-- b.parquet\nSELECT * FROM read_parquet('/x/b.parquet') LIMIT 1000;\n"
    )
    expect(previewScript(['/x/readme.md'])).toBe('')
  })

  it('keeps a line break in a file name out of the comment', () => {
    expect(previewScript(['/x/odd\nname.csv']).split('\n')[0]).toBe('-- odd name.csv')
    expect(fileName('/x/y\\z.csv')).toBe('z.csv')
  })
})

describe('preview queries against real files', () => {
  let dir: string
  let session: EngineSession

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "querywright it's files-"))
    session = await EngineSession.open(':memory:')
  })

  afterAll(() => {
    session.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  async function run(sql: string): Promise<RunEvent[]> {
    const events: RunEvent[] = []
    await session.run({ type: 'run', tabId: 'tab', runId: crypto.randomUUID(), sql }, (event) => events.push(event))
    return events
  }

  const rowCounts = (events: RunEvent[]): number[] =>
    events.flatMap((event) => (event.type === 'resultEnd' ? [event.rowCount] : []))

  it('reads CSV, TSV, JSON and Parquet files, from a folder with a quote and spaces in its name', async () => {
    const csv = join(dir, 'sales 2026.csv')
    const tsv = join(dir, 'sales.tsv')
    const json = join(dir, 'events.jsonl')
    const parquet = join(dir, 'sales.parquet')
    writeFileSync(csv, 'id,name\n1,ann\n2,bob\n')
    writeFileSync(tsv, 'id\tname\n1\tann\n')
    writeFileSync(json, '{"id":1}\n{"id":2}\n{"id":3}\n')
    await run(`copy (select * from range(1500) t(id)) to '${parquet.replaceAll("'", "''")}' (format parquet)`)

    const events = await run(previewScript([csv, tsv, json, parquet]))
    expect(events.at(-1)).toMatchObject({ type: 'runEnd', status: 'ok' })
    // The Parquet file has 1,500 rows; a preview stops at 1,000.
    expect(rowCounts(events)).toEqual([2, 1, 3, 1000])
    expect(events.find((event) => event.type === 'resultStart')).toMatchObject({
      columns: [{ name: 'id' }, { name: 'name' }]
    })
  })

  it('reads the dropped file itself when its name looks like a pattern matching another file', async () => {
    writeFileSync(join(dir, 'a[1].csv'), 'who\nbracketed\n')
    writeFileSync(join(dir, 'a1.csv'), 'who\nplain\n')
    writeFileSync(join(dir, 'alone[2].csv'), 'who\nalone\n')
    const events = await run(previewScript([join(dir, 'a[1].csv'), join(dir, 'alone[2].csv')]))
    const rows = events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
    expect(rows).toEqual([['bracketed'], ['alone']])
  })

  it('writes a statement for each known data file only', () => {
    expect(previewStatement('/x/shop.duckdb')).toBeNull()
    expect(previewStatement("/x/it's.csv")).toBe("SELECT * FROM read_csv('/x/it''s.csv') LIMIT 1000;")
    expect(previewStatement('/x/a*b?[c].csv')).toBe("SELECT * FROM read_csv('/x/a[*]b[?][[]c].csv') LIMIT 1000;")
  })
})

describe('withRecent', () => {
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

  it('puts the file first and lists it once', () => {
    const paths = (list: { path: string }[]): string[] => list.map((entry) => entry.path)
    const of = (...names: string[]): { path: string }[] => names.map((path) => ({ path }))
    expect(paths(withRecent([], { path: 'a.sql' }, same))).toEqual(['a.sql'])
    expect(paths(withRecent(of('a.sql', 'b.sql'), { path: 'c.sql' }, same))).toEqual(['c.sql', 'a.sql', 'b.sql'])
    expect(paths(withRecent(of('a.sql', 'b.sql', 'c.sql'), { path: 'B.SQL' }, same))).toEqual(['B.SQL', 'a.sql', 'c.sql'])
  })

  it('drops the oldest once the list is full', () => {
    const full = Array.from({ length: MAX_RECENT_FILES }, (_, index) => ({ path: `${index}.sql` }))
    const next = withRecent(full, { path: 'new.sql' }, same).map((entry) => entry.path)
    expect(next).toHaveLength(MAX_RECENT_FILES)
    expect(next[0]).toBe('new.sql')
    expect(next).not.toContain(`${MAX_RECENT_FILES - 1}.sql`)
  })
})
