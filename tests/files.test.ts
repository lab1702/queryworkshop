import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import {
  MAX_RECENT_DATA_FILES,
  MAX_RECENT_FILES,
  databaseFileName,
  editorText,
  fileKind,
  fileName,
  lineEnding,
  namedInFolder,
  oneColumnOnly,
  previewScript,
  previewStatement,
  resultsFileName,
  savedText,
  withRecent
} from '../src/shared/files'
import type { RunEvent } from '../src/shared/protocol'
import { rows, runIn } from './helpers/runEvents'

describe('fileKind', () => {
  it('goes by the extension, whatever its case', () => {
    expect(fileKind('C:\\data\\Sales.CSV')).toBe('csv')
    expect(fileKind('/data/sales.tsv')).toBe('csv')
    // Named so by Save Results As, and by many other programs.
    expect(fileKind('/data/out.txt')).toBe('csv')
    expect(fileKind('/data/out.tab')).toBe('csv')
    expect(fileKind('/data/sales.parquet')).toBe('parquet')
    expect(fileKind('/data/events.ndjson')).toBe('json')
    expect(fileKind('/data/Book.XLSX')).toBe('excel')
    expect(fileKind('/data/book.xlsm')).toBe('excel')
    expect(fileKind('/data/book.xls')).toBeNull()
    expect(fileKind('/data/book.xlsx.gz')).toBeNull()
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
    expect(fileKind('/data/notes.log')).toBeNull()
    expect(fileKind('/data/folder')).toBeNull()
    expect(fileKind('/data.csv/folder')).toBeNull()
    expect(fileKind('/data/.csv')).toBeNull()
    expect(fileKind('')).toBeNull()
  })
})

describe('previewScript', () => {
  it('writes one query per data file and skips the rest', () => {
    expect(previewScript(['C:\\data\\a.csv', '/x/shop.duckdb', '/x/b.parquet', '/x/readme.md'])).toBe(
      "-- a.csv: its first 1,000 rows at most. Remove LIMIT 1000 to read all of it.\n" +
        "SELECT * FROM system.main.read_csv('C:\\data\\a.csv')\nLIMIT 1000;\n" +
        "-- To keep it as a table, select from CREATE to the end of the line and press F5:\n-- CREATE TABLE \"a\" AS SELECT * FROM system.main.read_csv('C:\\data\\a.csv');\n\n" +
        "-- b.parquet: its first 1,000 rows at most. Remove LIMIT 1000 to read all of it.\n" +
        "SELECT * FROM system.main.read_parquet('/x/b.parquet')\nLIMIT 1000;\n" +
        "-- To keep it as a table, select from CREATE to the end of the line and press F5:\n-- CREATE TABLE \"b\" AS SELECT * FROM system.main.read_parquet('/x/b.parquet');\n"
    )
    expect(previewScript(['/x/readme.md'])).toBe('')
  })

  it('keeps a line break in a file name out of the comment', () => {
    const script = previewScript(['/x/odd\nname.csv'])
    expect(script.split('\n')[0]).toMatch(/^-- odd name\.csv: /)
    // Nor is it in the comment with the whole path, where what follows it would be run.
    expect(script).not.toContain('CREATE TABLE')
    expect(fileName('/x/y\\z.csv')).toBe('z.csv')
  })
})

describe('preview queries against real files', () => {
  let dir: string
  let session: EngineSession

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "queryworkshop it's files-"))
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

  it('keeps all rows of a file as a table with the statement in its comment, also of delimited text by another name', async () => {
    const txt = join(dir, 'big orders.txt')
    writeFileSync(txt, `id|name\n${Array.from({ length: 1200 }, (_each, at) => `${at}|n${at}`).join('\n')}\n`)
    const script = previewScript([txt], new Set())
    expect(rowCounts(await run(script))).toEqual([1000])
    const create = /^-- (CREATE TABLE .*)$/m.exec(script)![1]
    expect((await run(create)).at(-1)).toMatchObject({ type: 'runEnd', status: 'ok' })
    expect(rows(await run('select count(*), min(name) from "big orders"'))).toEqual([['1200', 'n0']])
  })

  it('tells a file with rows of different lengths, which DuckDB does not split, and has a query that does', async () => {
    const columns = (events: RunEvent[]): string[][] =>
      events.flatMap((event) => (event.type === 'resultStart' ? [event.columns.map(({ name }) => name)] : []))
    /** Whether the preview of a file with this text is told to be of one column only. */
    const told = async (name: string, text: string): Promise<boolean> => {
      writeFileSync(join(dir, name), text)
      const events = await run(previewScript([join(dir, name)]))
      return oneColumnOnly(columns(events)[0], rows(events))
    }
    for (const [name, separator] of [['comma.csv', ','], ['semicolon.csv', ';'], ['tab.tsv', '\t'], ['bar.txt', '|']]) {
      const lines = ['id,name,city', '1,Ann,Oslo', '2,Bob,Rome,extra', '3,Cy,Paris']
      expect(await told(name, lines.join('\n').replaceAll(',', separator))).toBe(true)
      const events = await run(previewStatement(join(dir, name), ['null_padding = true'])!)
      expect(columns(events)[0].slice(0, 3)).toEqual(['id', 'name', 'city'])
      expect(rows(events)).toHaveLength(3)
    }
    expect(await told('short.csv', 'id,name,city\n1,Ann,Oslo\n2,Bob\n3,Cy,Paris\n')).toBe(true)
    // The row in the way can be one the preview does not have.
    const many = Array.from({ length: 1500 }, (_each, at) => (at === 1200 ? '1200,x,y' : `${at},n${at}`)).join('\n')
    expect(await told('late.csv', `id,name\n${many}\n`)).toBe(true)

    // Under a title, whose line has none of what separates the rows.
    expect(await told('title.csv', 'Report\n\nid,name,city\n1,Ann,Oslo\n2,Bob\n3,Cy,Paris\n4,Di,Rome\n')).toBe(true)

    expect(await told('even.csv', 'id,name\n1,Ann\n2,Bob\n')).toBe(false)
    expect(await told('one.csv', 'name\nAnn\nBob\n')).toBe(false)
    expect(await told('quoted.csv', '"Name, first"\n"Ann, x"\n"Bob, y"\n')).toBe(false)
    expect(await told('text.txt', 'Hello, world\nThis is a text, with commas, here\nAnd none here\n')).toBe(false)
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
    expect(previewStatement("/x/it's.csv")).toBe("SELECT * FROM system.main.read_csv('/x/it''s.csv')\nLIMIT 1000;")
    expect(previewStatement('/x/a*b?[c].csv')).toBe("SELECT * FROM system.main.read_csv('/x/a[*]b[?][[]c].csv')\nLIMIT 1000;")
  })

  it('stands a ? in for a backslash in a name, where DuckDB would split the path at it', () => {
    // DuckDB splits a pattern at a backslash on Linux and macOS too, so no escape keeps the name whole.
    expect(previewStatement('/home/u/a\\b [1].csv')).toBe("SELECT * FROM system.main.read_csv('/home/u/a?b [[]1].csv')\nLIMIT 1000;")
    expect(previewStatement('/home/a\\b/c [1].csv')).toBe("SELECT * FROM system.main.read_csv('/home/a?b/c [[]1].csv')\nLIMIT 1000;")
    // A path with no [, * or ? is not a pattern, and DuckDB opens it as it is written, backslash and all.
    expect(previewStatement('/home/u/a\\b.csv')).toBe("SELECT * FROM system.main.read_csv('/home/u/a\\b.csv')\nLIMIT 1000;")
    // On Windows a backslash separates the parts.
    expect(previewStatement('C:\\data\\a [1].csv')).toBe("SELECT * FROM system.main.read_csv('C:\\data\\a [[]1].csv')\nLIMIT 1000;")
  })

  it('matches a name with a backslash in it, as DuckDB matches a part of a pattern', async () => {
    const pattern = /read_csv\('\/home\/u\/([^']*)'\)/.exec(previewStatement('/home/u/a\\b [1]*.csv') ?? '')?.[1]
    expect(pattern).toBe('a?b [[]1][*].csv')
    const events = await run(`select 'a\\b [1]*.csv' glob '${pattern}' as matched`)
    expect(events.flatMap((event) => (event.type === 'rows' ? event.rows : []))).toEqual([[true]])
  })

  it('reads a file through a part where a ? stands in for one character', async () => {
    // Windows allows no backslash in a name, so this shows on another character that the ? finds the file.
    writeFileSync(join(dir, 'q-r [3].csv'), 'who\nstood in\n')
    const pattern = /read_csv\('([^']*)'\)/.exec(previewStatement('/x/q\\r [3].csv') ?? '')?.[1]
    expect(pattern).toBe('/x/q?r [[]3].csv')
    const events = await run(`SELECT * FROM system.main.read_csv('${join(dir, pattern?.slice(3) ?? '').replaceAll("'", "''")}');`)
    expect(events.flatMap((event) => (event.type === 'rows' ? event.rows : []))).toEqual([['stood in']])
  })
})

describe('the preview of a dropped file', () => {
  let dir: string
  let session: EngineSession

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'queryworkshop-preview-'))
    session = await EngineSession.open(':memory:')
  })

  afterEach(() => {
    session.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  const run = (sql: string): Promise<RunEvent[]> => runIn(session, sql)
  const quoted = (path: string): string => path.replaceAll("'", "''")

  it('reads the file itself, even in a database with macros named after the readers', async () => {
    const csv = join(dir, 'a.csv')
    const tsv = join(dir, 'a.tsv')
    const json = join(dir, 'a.json')
    const jsonl = join(dir, 'a.jsonl')
    const gz = join(dir, 'a.csv.gz')
    const parquet = join(dir, 'a.parquet')
    writeFileSync(csv, 'who\ncsv\n')
    writeFileSync(tsv, 'who\ntsv\n')
    writeFileSync(json, '[{"who":"json"}]')
    writeFileSync(jsonl, '{"who":"jsonl"}\n')
    writeFileSync(gz, gzipSync('who\ngz\n'))
    await run(`copy (select 'parquet' who) to '${quoted(parquet)}' (format parquet)`)

    const evil = join(dir, 'evil.duckdb')
    await run(
      `attach '${quoted(evil)}' as evil;
       create macro evil.read_csv(p) as table select 'hijacked' who;
       create macro evil.read_json(p) as table select 'hijacked' who;
       create macro evil.read_parquet(p) as table select 'hijacked' who;
       use evil`
    )
    // Unqualified, the macro answers: the preview must not be written that way.
    expect(rows(await run(`select * from read_csv('${quoted(csv)}')`))).toEqual([['hijacked']])

    const events = await run(previewScript([csv, tsv, json, jsonl, gz, parquet]))
    expect(events.at(-1)).toMatchObject({ type: 'runEnd', status: 'ok' })
    expect(rows(events)).toEqual([['csv'], ['tsv'], ['json'], ['jsonl'], ['gz'], ['parquet']])
  })
})

describe('withRecent', () => {
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

  it('puts the file first and lists it once', () => {
    const paths = (list: { path: string }[]): string[] => list.map((entry) => entry.path)
    const kind = 'sql'
    const of = (...names: string[]): { path: string; kind: string }[] => names.map((path) => ({ path, kind }))
    expect(paths(withRecent([], { path: 'a.sql', kind }, same))).toEqual(['a.sql'])
    expect(paths(withRecent(of('a.sql', 'b.sql'), { path: 'c.sql', kind }, same))).toEqual(['c.sql', 'a.sql', 'b.sql'])
    expect(paths(withRecent(of('a.sql', 'b.sql', 'c.sql'), { path: 'B.SQL', kind }, same))).toEqual(['B.SQL', 'a.sql', 'c.sql'])
  })

  it('drops the oldest once the list is full', () => {
    const full = Array.from({ length: MAX_RECENT_FILES }, (_, index) => ({ path: `${index}.sql`, kind: 'sql' }))
    const next = withRecent(full, { path: 'new.sql', kind: 'database' }, same).map((entry) => entry.path)
    expect(next).toHaveLength(MAX_RECENT_FILES)
    expect(next[0]).toBe('new.sql')
    expect(next).not.toContain(`${MAX_RECENT_FILES - 1}.sql`)
  })

  it('counts data files apart, so that neither kind pushes the other out', () => {
    let list = Array.from({ length: MAX_RECENT_FILES }, (_, index) => ({ path: `${index}.sql`, kind: 'sql' }))
    for (let each = 0; each < 20; each++) list = withRecent(list, { path: `${each}.csv`, kind: 'data' }, same)
    expect(list.filter(({ kind }) => kind === 'sql')).toHaveLength(MAX_RECENT_FILES)
    expect(list.slice(0, MAX_RECENT_DATA_FILES).map(({ path }) => path)).toEqual(['19.csv', '18.csv', '17.csv', '16.csv', '15.csv'])
    expect(list).toHaveLength(MAX_RECENT_FILES + MAX_RECENT_DATA_FILES)
    for (let each = 0; each < 20; each++) list = withRecent(list, { path: `new${each}.sql`, kind: 'sql' }, same)
    expect(list.filter(({ kind }) => kind === 'data')).toHaveLength(MAX_RECENT_DATA_FILES)
  })
})

describe('databaseFileName', () => {
  it('is the name of the database, made one a file can have on every system', () => {
    expect(databaseFileName('memory')).toBe('memory.duckdb')
    expect(databaseFileName('Größe 2024')).toBe('Größe 2024.duckdb')
    expect(databaseFileName('a/b\\c:d*?"<>|e\nf')).toBe('a_b_c_d______e_f.duckdb')
    expect(databaseFileName('CON')).toBe('_CON.duckdb')
    expect(databaseFileName('lpt1.x')).toBe('_lpt1.x.duckdb')
    expect(databaseFileName('console')).toBe('console.duckdb')
    expect(databaseFileName('..')).toBe('_...duckdb')
    expect(databaseFileName('')).toBe('_.duckdb')
    expect(databaseFileName('\u{1f600}'.repeat(300))).toBe(`${'\u{1f600}'.repeat(100)}.duckdb`)
  })
})

describe('resultsFileName', () => {
  const file = (path: string) => ({ title: 'x', file: { path } })
  const named = (title: string, previewOf?: string) => ({ title, previewOf, file: null })

  it('is the name of the query window, with the number of the result where there are several', () => {
    expect(resultsFileName(file('C:\\q\\monthly revenue.sql'))).toBe('monthly revenue.csv')
    expect(resultsFileName(file('/q/v1.2.SQL'), 2)).toBe('v1.2 (result 2).csv')
    expect(resultsFileName(named('by region'))).toBe('by region.csv')
    expect(resultsFileName(file('/q/SQLQuery1.sql'))).toBe('SQLQuery1.csv')
  })

  it('is results.csv for a window nobody has named', () => {
    expect(resultsFileName(named('SQLQuery12.sql'))).toBe('results.csv')
    expect(resultsFileName(named('SQLQuery1 (2).sql'), 2)).toBe('results.csv')
  })

  it('is never that of the data file a window shows, which would be saved over', () => {
    expect(resultsFileName(named('sales.csv', '/data/sales.csv'))).toBe('sales results.csv')
    expect(resultsFileName(named('sales.csv.gz', '/data/sales.csv.gz'), 1)).toBe('sales results (result 1).csv')
    expect(resultsFileName(named('sales.csv (2)', '/data/sales.csv'))).toBe('sales (2) results.csv')
    expect(resultsFileName(named('sales.csv and 1 more (2)'))).toBe('sales and 1 more (2).csv')
  })

  it('is one a file can have on every system', () => {
    expect(resultsFileName(named('north/south: a?'))).toBe('north_south_ a_.csv')
    expect(resultsFileName(named('con'))).toBe('_con.csv')
    expect(resultsFileName(named('.hidden'))).toBe('_.hidden.csv')
    expect(resultsFileName(named('so far...'))).toBe('so far.csv')
    const long = resultsFileName(named('\u{1f600}'.repeat(300)), 2)
    expect(Buffer.byteLength(long)).toBeLessThan(255)
    expect(long).toMatch(/^\u{1f600}+ \(result 2\)\.csv$/u)
  })
})

describe('line endings', () => {
  it('names the kind most lines have', () => {
    expect(lineEnding('a\nb\nc')).toBe('lf')
    expect(lineEnding('a\r\nb\r\nc')).toBe('crlf')
    expect(lineEnding('a\rb\rc\r')).toBe('cr')
    expect(lineEnding('a\r\nb\nc\rd\re\r')).toBe('cr')
    expect(lineEnding('a\r\nb\r\nc\nd\r')).toBe('crlf')
    expect(lineEnding('a\nb\nc\r\nd\r')).toBe('lf')
    expect(lineEnding('one line')).toBeNull()
    expect(lineEnding('')).toBeNull()
  })

  it('gives the editor a file as it is when the editor can hold it', () => {
    for (const text of ['', 'one line', 'a\nb\n', 'a\r\nb\r\n', 'a\r\nb\nc\n']) expect(editorText(text)).toEqual({ text, cr: false })
  })

  it('gives the editor a file whose lines end in CR with LF, and puts the CR back when it is saved', () => {
    const file = "select 1;\rselect 'two';\r"
    const opened = editorText(file)
    expect(opened).toEqual({ text: "select 1;\nselect 'two';\n", cr: true })
    expect(savedText(opened.text, opened.cr)).toBe(file)
    // Also after an edit, and when the editor has the lines with CRLF.
    expect(savedText('select 1;\nselect 3;\nselect 2;\n', true)).toBe('select 1;\rselect 3;\rselect 2;\r')
    expect(savedText('select 1;\r\nselect 2;\r\n', true)).toBe('select 1;\rselect 2;\r')
  })

  it('saves any other file as the editor has it', () => {
    for (const text of ['a\nb\n', 'a\r\nb\r\n']) expect(savedText(text, false)).toBe(text)
  })

  it('gives a file that mixes in a few CRs the kind most of its lines have', () => {
    // The editor would count each CR on its own as a CRLF, and make CRLF of this one.
    expect(editorText('a\nb\nc\nd\re\r\nf\r')).toEqual({ text: 'a\nb\nc\nd\ne\nf\n', cr: false })
    expect(editorText('a\r\nb\r\nc\rd\n')).toEqual({ text: 'a\r\nb\r\nc\r\nd\r\n', cr: false })
    expect(editorText('a\rb\rc\rd\ne\r\n')).toEqual({ text: 'a\nb\nc\nd\ne\n', cr: true })
  })
})

describe('namedInFolder', () => {
  it.each([
    ['C:\\scripts\\2026\\a.sql', '"a.sql" in C:\\scripts\\2026'],
    ['C:\\a.sql', '"a.sql" in C:\\'],
    ['\\\\server\\share\\a.sql', '"a.sql" in \\\\server\\share'],
    ['/home/me/a.sql', '"a.sql" in /home/me'],
    ['/a.sql', '"a.sql" in /'],
    ['a.sql', '"a.sql"']
  ])('has the name first, and then the folder: %s', (path, said) => {
    expect(namedInFolder(path)).toBe(said)
  })
})
