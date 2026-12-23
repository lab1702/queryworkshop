/** How a data file can be read that its preview fails for, or misreads, tried on real files: what is offered then reads all of it. */
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { DuckDBInstance } from '@duckdb/node-api'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { findKeeping } from '../src/engine/fileReading'
import { EngineSession } from '../src/engine/session'
import { readCells } from '../src/engine/workbookCells'
import { previewScript } from '../src/shared/files'
import type { FileKeeping, FileReading } from '../src/shared/protocol'
import { errors, inSession, rowsOf } from './helpers/engineSession'
import { opened } from './helpers/openedFiles'
import { workbook } from './helpers/workbook'
import type { Cell } from './helpers/workbook'

// The recent files are kept by the window, which is not there.
vi.mock('../src/renderer/src/recent', () => ({ noteRecent: () => undefined }))

let session: EngineSession
let dir: string
const { run } = inSession(() => session)

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-reading-'))
})
afterAll(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

const made = (name: string, content: string | Buffer): string => {
  const path = join(dir, name)
  writeFileSync(path, content)
  return path
}
const lines = (count: number, line: (at: number) => string): string => Array.from({ length: count }, (_each, at) => line(at + 1)).join('\n')
const latin = (text: string): Buffer => Buffer.from(text, 'latin1')

/** The rows and columns that the statement which keeps the file as a table gives it, as it is written in this preview. */
async function kept(path: string, script: string): Promise<{ rows: number; columns: number }> {
  const create = /^-- CREATE TABLE .*? (AS SELECT .*)$/m.exec(script)![1]
  expect(errors(await run(`CREATE OR REPLACE TABLE kept ${create}`)), path).toEqual([])
  const [[rows, columns]] = rowsOf(await run('SELECT (SELECT count(*) FROM kept)::INTEGER, (SELECT count(*) FROM (DESCRIBE kept))::INTEGER')) as [[number, number]]
  return { rows, columns }
}

/** Has the script that is offered for a file run, its preview and then its table. Gives the options it is read with. */
async function offered(path: string, padded: boolean, all: { rows: number; columns: number }): Promise<string[]> {
  const reading = (await session.fileReading({ path, padded })) as FileReading
  expect(reading, path).toMatchObject({ whole: true })
  const { options } = reading
  const script = previewScript([path], null, new Map([[path, { shown: options, kept: options }]]))
  const events = await run(script)
  expect(errors(events), path).toEqual([])
  expect(rowsOf(events), path).toHaveLength(Math.min(all.rows, 1000))
  expect(await kept(path, script), path).toEqual(all)
  return options
}

describe('a CSV file whose rows differ in length', () => {
  it('is read with the short rows filled, wherever the odd one is', async () => {
    const padding = ['null_padding = true']
    expect(await offered(made('late.csv', `id,name\n${lines(1500, (at) => (at === 1500 ? '1500,x,oops' : `${at},n${at}`))}\n`), true, { rows: 1500, columns: 3 })).toEqual(padding)
    expect(await offered(made('semicolon.csv', 'id;name\n1;a\n2;b\n3;c;zz\n4;d;yy\n'), true, { rows: 4, columns: 3 })).toEqual(padding)
    // Its preview fails: DuckDB finds no way to split it.
    expect(await offered(made('footer.csv', `id,name,amt\n${lines(3000, (at) => `${at},n${at},${at}`)}\n3001,x\n`), false, { rows: 3001, columns: 3 })).toEqual(padding)
  })

  it('has its columns named where a long row comes too late for DuckDB to make room for it', async () => {
    const options = await offered(made('far.csv', `id,name\n${lines(3000, (at) => `${at},n${at}`)}\nx,y,z,w,v\n`), false, { rows: 3001, columns: 5 })
    // And the types of those that would not have the value it has.
    expect(options).toEqual([
      'null_padding = true',
      'sample_size = -1',
      'header = true',
      "types = {'id': 'VARCHAR'}",
      "names = ['id', 'name', 'column2', 'column3', 'column4']"
    ])
    // One without names has a first row like any other, which is not taken for the names.
    const bare = await offered(made('bare.csv', `${lines(3000, (at) => `${at},b${at}`)}\n3001,y,z\n`), false, { rows: 3001, columns: 3 })
    expect(bare).toContain('header = false')
  })

  it('is read by one thread where its values have line breaks in them, and with its quotes for what they are', async () => {
    const path = made('notes.csv', 'id,note\n1,"one\ntwo"\n2,"b"\n3,"c\nd",x\n')
    expect(await offered(path, true, { rows: 3, columns: 3 })).toEqual(['null_padding = true', `quote = '"'`, 'parallel = false'])
    expect(rowsOf(await run('SELECT note FROM kept'))).toEqual([['one\ntwo'], ['b'], ['c\nd']])
    // One quote alone is a part of its value.
    expect(await offered(made('inch.csv', 'id,size\n1,"3 in\n2,4\n3,5,x\n'), true, { rows: 3, columns: 3 })).toEqual(['null_padding = true'])
  })

  it('is read in its encoding too, in whichever order that is found', async () => {
    const both = ['null_padding = true', "encoding = 'latin-1'"]
    // The row with the letter is one of those left out, so nothing was wrong with it so far.
    expect((await offered(made('cut.csv', latin('id;name;x\n1;M\u00fcller\n2;b;c\n3;c;d;extra\n')), true, { rows: 3, columns: 4 })).sort()).toEqual([...both].sort())
    const rows = lines(3000, (at) => `${at},M\u00fc${at},${at}`)
    expect((await offered(made('both.csv', latin(`id,name,amt\n${rows}\n3001,x\n`)), false, { rows: 3001, columns: 3 })).sort()).toEqual([...both].sort())
  })
})

describe('a CSV file that is not in UTF-8', () => {
  it('is read in the encoding it is in, also when it is compressed', async () => {
    const text = 'id,name\n1,M\u00fcller\n2,Bo\n'
    const wide = Buffer.from(text, 'utf16le')
    const marked = Buffer.concat([Buffer.from([0xff, 0xfe]), wide])
    const files: [string, Buffer, string][] = [
      ['latin.csv', latin(text), 'latin-1'],
      ['wide.csv', marked, 'utf-16'],
      ['unmarked.csv', wide, 'utf-16'],
      ['latin.csv.gz', gzipSync(latin(text)), 'latin-1'],
      ['wide.csv.gz', gzipSync(marked), 'utf-16']
    ]
    for (const [name, content, encoding] of files) {
      expect(await offered(made(name, content), false, { rows: 2, columns: 2 }), name).toEqual([`encoding = '${encoding}'`])
      expect(rowsOf(await run('SELECT name FROM kept')), name).toEqual([['M\u00fcller'], ['Bo']])
    }
  })

  it('is given that of Windows for a character of its own, also far behind the preview, and not latin-1', async () => {
    // Without the extension for it, which these tests have DuckDB neither download nor find.
    const alone = await EngineSession.open(':memory:')
    try {
      const settings = `SET autoinstall_known_extensions = false; SET extension_directory = '${join(dir, 'none').replaceAll("'", "''")}'`
      await alone.run({ type: 'run', tabId: 'tab', runId: 'set', sql: settings }, () => undefined)
      const euro = Buffer.concat([latin(`id,name\n1,M\u00fcller\n${lines(30_000, (at) => `${at},n`)}\n1,`), Buffer.from([0x80]), Buffer.from('5\n')])
      expect(await alone.fileReading({ path: made('euro.csv', euro), padded: false })).toEqual({ options: ["encoding = 'windows-1252'"], whole: true })
    } finally {
      alone.close()
    }
  })

  it('is given none where DuckDB does not read it', async () => {
    const high = Buffer.from('\ufeffid,name\n1,M\u00fc\n', 'utf16le').swap16()
    expect(await session.fileReading({ path: made('high.csv', high), padded: false })).toBeNull()
    expect(await session.fileReading({ path: made('high.csv.gz', gzipSync(high)), padded: false })).toBeNull()
  })
})

it('nothing is found for a file that has nothing in its way, one that is not there, or one that stays a single column', async () => {
  expect(await session.fileReading({ path: made('good.csv', 'id,name\n1,Ann\n'), padded: false })).toBeNull()
  expect(await session.fileReading({ path: join(dir, 'gone.csv'), padded: false })).toBeNull()
  expect(await session.fileReading({ path: made('one.csv', 'name\nAnn\nBob\n'), padded: true })).toBeNull()
})

describe('the statement that keeps a file as a table', () => {
  /** The options the statement for a CSV file needs, whose preview is fine, and what there is to know of it. */
  const keeping = async (name: string, content: string | Buffer): Promise<FileKeeping | null> => session.fileKeeping(made(name, content))

  it('has the types of all rows, and still the names that the first ones give', async () => {
    const late = lines(30_000, (at) => `${at},n${at}`)
    // Looking at all rows, DuckDB would take the first one for the names of the columns.
    expect(await keeping('bare late.csv', `${late}\nA12,last\n`)).toEqual({ notes: [], reading: { options: ['sample_size = -1', 'header = false'], whole: true } })
    expect(await keeping('named late.csv', `id,name\n${late}\nA12,last\n`)).toEqual({ notes: [], reading: { options: ['sample_size = -1', 'header = true'], whole: true } })
    expect(await keeping('even.csv', `id,name\n${late}\n`)).toBeNull()
    const json = made('late type.jsonl', `${lines(30_000, (at) => `{"id":${at},"c":${at}}`)}\n{"id":1,"c":"A12","more":1}\n`)
    expect(await kept(json, previewScript([json]))).toEqual({ rows: 30_001, columns: 3 })
  })

  it('is safe for whatever comes further down where there was no time to look at all of a file', async () => {
    const connection = await (await DuckDBInstance.create(':memory:')).connect()
    try {
      const found = await findKeeping(connection, made('slow.csv', `${lines(30_000, (at) => `${at},n${at}`)}\nA12,last\n`), () => true)
      expect(found).toEqual({ notes: [], reading: { options: ['sample_size = -1', 'header = false', "comment = ''"], whole: true } })
    } finally {
      connection.closeSync()
    }
  })

  it('does not have DuckDB look at all rows of a large file, which nothing stops', async () => {
    const path = made('large.csv', 'id,name\n')
    const wide = 'x'.repeat(100_000)
    // Read quickly, as it is, and larger than what is looked at.
    for (let part = 0; part < 27; part++) appendFileSync(path, `${lines(100, (at) => `${part * 1000 + at},${wide}`)}\n${lines(900, (at) => `${part * 1000 + at},n`)}\n`)
    appendFileSync(path, '1.75,last\n')
    // What the values of a column are is known from one look at them, and that text keeps them.
    expect((await session.fileKeeping(path))?.reading).toEqual({ options: ['sample_size = -1', 'header = true', "types = {'id': 'VARCHAR'}", "comment = ''"], whole: true })
  }, 60_000)

  it('does not try the options for a large file with all of its rows either, nor for a compressed one that is large once unpacked', async () => {
    const content = `id,name\n${lines(30_000, (at) => `${at},${'x'.repeat(at < 1000 ? 2 : 1150)}`)}\n1.75,last\n`
    const path = made('packed.csv.gz', gzipSync(content, { level: 0 }))
    const plain = made('unpacked.csv', content)
    for (let part = 0; part < 8; part++) appendFileSync(plain, content.slice('id,name\n'.length))
    const connection = await (await DuckDBInstance.create(':memory:')).connect()
    try {
      for (const each of [path, plain]) {
        const asked: string[] = []
        const noted = new Proxy(connection, {
          get: (target, name) => (name !== 'runAndReadAll' ? Reflect.get(target, name, target) : (sql: string) => (asked.push(sql), target.runAndReadAll(sql)))
        })
        const found = await findKeeping(noted, each, () => false)
        expect(found?.reading?.options, each).toContain('sample_size = -1')
        expect(asked.length, each).toBeGreaterThan(2)
        expect(asked.filter((sql) => sql.includes('sample_size = -1')), each).toEqual([])
      }
    } finally {
      connection.closeSync()
    }
  }, 60_000)

  it('has no line break of a name in its options', async () => {
    const path = made('broken name.csv', `id,"a\nb"\n${lines(25_000, (at) => `${at},2024-01-01`)}\n1,2024-01-01 10:00:00+02:00\n`)
    const { options } = (await session.fileKeeping(path))!.reading!
    const script = previewScript([path], null, new Map([[path, { kept: options }]]))
    expect(await kept(path, script)).toEqual({ rows: 25_001, columns: 2 })
    expect(rowsOf(await run('SELECT "a b" FROM kept OFFSET 25000'))).toEqual([['2024-01-01 10:00:00+02:00']])
  })

  it('names the line that is of another length than those before it, and fills it or the others', async () => {
    const rows = lines(30_000, (at) => `${at},n${at}`)
    for (const [name, odd, columns] of [['far long.csv', '30001,x,y', 3], ['far short.csv', '30001', 2]] as const) {
      const path = made(name, `id,name\n${rows}\n${odd}\n`)
      const found = await session.fileKeeping(path)
      expect(found?.notes[0], name).toMatch(/^Line 30002 has more or fewer values than those before it\./)
      expect(await kept(path, previewScript([path], null, new Map([[path, { kept: found!.reading!.options }]]))), name).toEqual({ rows: 30_001, columns })
    }
  })

  it('has quotes that come late for what they are', async () => {
    const found = await keeping('late quotes.csv', `id,name\n${lines(30_000, (at) => `${at},n${at}`)}\n1,"a, ""b"" x"\n`)
    expect(found).toEqual({ notes: [], reading: { options: [`quote = '"'`, 'header = true'], whole: true } })
  })

  it('keeps what DuckDB takes for a comment where it is none, and only tells of it where it is one', async () => {
    const values = await keeping('hash.csv', 'id,name\n1,a\n# note\n2,x#y\n3,c\n')
    expect(values).toMatchObject({
      notes: [expect.stringContaining('left out the 1 line that begins with it and what comes after it in 1 other line.'), expect.any(String)],
      lacks: 'what comes after a # was left out, as if it were a comment',
      reading: { options: ["comment = ''", 'null_padding = true'], whole: true }
    })
    const comments = await keeping('comments.csv', 'id,name\n1,a\n# note\n3,c\n')
    expect(comments).toEqual({ notes: [expect.stringContaining('left out the 1 line that begins with it.')] })
  })
})

it('a file that cannot be split is said to be so with the line that is in the way, or with its encoding', async () => {
  const path = made('odd.csv', `id,name\n${lines(30_000, (at) => `${at},n${at}`)}\nx,y,oops\n`)
  const [error] = errors(await run(`SELECT * FROM read_csv('${path.replaceAll("'", "''")}', sample_size = -1)`))
  expect(error).toMatch(/^Invalid Input Error: Error when sniffing file [^\n]*\nHint: line 30002 of the file has 3 values and not 2: read_csv\('...', null_padding = true\)/)
  const wide = made('wide windows.csv', Buffer.from('\ufeffid;name\r\n1;b\r\n', 'utf16le'))
  expect(errors(await run(`SELECT * FROM read_csv('${wide.replaceAll("'", "''")}')`))[0]).toContain("Hint: this file is in UTF-16: give its encoding, as in read_csv('...', encoding = 'utf-16').")
  expect(await offered(wide, false, { rows: 1, columns: 2 })).toEqual(["encoding = 'utf-16'"])
})

it('a text file is blank with nothing in it, or nothing but blanks', async () => {
  for (const [name, content] of [['none.csv', ''], ['lines.json', '\n \n\t\n'], ['mark.csv', '\ufeff']]) expect(await session.isBlank(made(name, content)), name).toBe(true)
  expect(await session.isBlank(made('none.csv.gz', gzipSync('')))).toBe(true)
  for (const [name, content] of [['names.csv', 'column0\n'], ['list.json', '[]']]) expect(await session.isBlank(made(name, content)), name).toBe(false)
})

describe('an Excel workbook', () => {
  /** Whether DuckDB has its extension for them, which these tests do not have it download. */
  let there = false
  beforeAll(async () => {
    there = errors(await run('LOAD excel')).length === 0
  })

  it('has all rows of its first sheet shown and kept, those under an empty one too, and another sheet by its name', async ({ skip }) => {
    if (!there) return skip()
    // Brackets are no pattern here.
    const path = made("it's [1].xlsx", workbook({ Notes: [['id', 'note'], [1, 'a'], [], [2, 'b']], Sales: [['id', 'amount'], [1, 10], [2, 20], [3, 30]] }))
    const script = previewScript([path])
    expect(rowsOf(await run(script))).toEqual([[1, 'a'], [null, null], [2, 'b']])
    expect(await kept(path, script)).toEqual({ rows: 3, columns: 2 })
    const other = script.replaceAll(/^(?!-- This).*read_xlsx\('.*xlsx'/gm, "$&, sheet = 'Sales'")
    expect(rowsOf(await run(other))).toHaveLength(3)
    expect(await kept(path, other)).toEqual({ rows: 3, columns: 2 })
  })

  it('is read as text where a cell is not of the type of its column, with a hint for queries of the user', async ({ skip }) => {
    if (!there) return skip()
    const mixed = made('mixed.xlsx', workbook({ S: [['id', 'n'], [1, 1], [2, 2], [3, 'n/a']] }))
    expect(errors(await run(previewScript([mixed])))[0]).toContain("Hint: a column gets its type from the first row of the sheet")
    expect(await offered(mixed, false, { rows: 3, columns: 2 })).toEqual(['all_varchar = true'])
    // The numbers stay numbers where it is only an empty cell that says nothing of its column.
    const late = made('late.xlsx', workbook({ S: [['id', 'n'], [1, null], [2, 'late']] }))
    expect(await offered(late, false, { rows: 2, columns: 2 })).toEqual(['empty_as_varchar = true'])
    expect(rowsOf(await run('SELECT typeof(id), n FROM kept'))).toEqual([['DOUBLE', null], ['DOUBLE', 'late']])
  })

  it('has the cells beside its first row told of and kept, and a title above a table left out of that', async ({ skip }) => {
    if (!there) return skip()
    const cases: [string, Cell[][], string, string, { rows: number; columns: number }][] = [
      ['no heading', [['id', 'name'], [1, 'a', 99], [2, 'b', 98]], 'A1:C3', 'columns A to B', { rows: 2, columns: 3 }],
      ['title', [['Report 2024'], [], ['id', 'name', 'x'], [1, 'a', 2], [2, 'b', 3]], 'A3:C5', 'column A', { rows: 2, columns: 3 }],
      ['left', [[null, 'id', 'name'], [7, 1, 'a']], 'A1:C2', 'columns B to C', { rows: 1, columns: 3 }],
      ['numbers', [[1, 2], [3, 4, 5]], 'A1:C2', 'columns A to B', { rows: 2, columns: 3 }]
    ]
    for (const [name, rows, range, spans, all] of cases) {
      const path = made(`${name}.xlsx`, workbook({ S: rows }))
      const found = await session.fileKeeping(path)
      expect(found, name).toMatchObject({ notes: [expect.stringContaining(`here ${spans}:`)], lacks: 'cells beside the columns of its first row were left out' })
      const { options, notes } = found!.reading!
      expect(options[0], name).toBe(`range = '${range}'`)
      expect(notes![0].includes('but the title above row 3'), name).toBe(name === 'title')
      expect(await kept(path, previewScript([path], null, new Map([[path, { kept: options }]]))), name).toEqual(all)
    }
    expect(await session.fileKeeping(made('whole.xlsx', workbook({ S: [['id', 'name'], [1, 'a'], [], [2]] })))).toBeNull()
  })

  it('has the cells of its first row for what they are where it has no names and is read with the cells beside them', async ({ skip }) => {
    if (!there) return skip()
    const sheet = (value: (at: number) => Cell): Buffer => workbook({ S: Array.from({ length: 8 }, (_each, at) => [at + 1, value(at), at * 1.5, ...(at === 7 ? ['note'] : [])]) })
    const typesOf = async (name: string, content: Buffer): Promise<{ types: unknown[]; reading: FileReading }> => {
      const path = made(name, content)
      const reading = (await session.fileKeeping(path))!.reading!
      const { options, select } = reading
      await kept(path, previewScript([path], null, new Map([[path, { kept: options, selected: { kept: select } }]])))
      return { types: rowsOf(await run('SELECT column_type FROM (DESCRIBE kept)')).flat(), reading }
    }
    // An empty text among dates is no text that DuckDB makes a number of.
    for (const [as, type] of [['date', 'DATE'], ['time', 'TIME']] as const) {
      const { types } = await typesOf(`empty ${as}.xlsx`, sheet((at) => (at === 5 ? '' : { day: as === 'date' ? 45_000 + at : (at + 1) / 24, as })))
      expect(types, as).toEqual(['DOUBLE', type, 'DOUBLE', 'VARCHAR'])
    }
    // A number in the first row is no date, whatever comes below it.
    const { types, reading } = await typesOf('first number.xlsx', sheet((at) => (at === 0 ? 5 : { day: 45_000 + at })))
    expect(types).toEqual(['DOUBLE', 'DOUBLE', 'DOUBLE', 'VARCHAR'])
    expect(reading.select).toBeUndefined()
    expect(reading.notes).toContainEqual(expect.stringContaining('Dates or times in column B are given as numbers'))
  })

  it('has all rows of a single column with a note beside the last one, which is no heading', async ({ skip }) => {
    if (!there) return skip()
    const path = made('note.xlsx', workbook({ S: [['name'], ['Ann'], ['Bob'], ['Cid', 'note']] }))
    const { options, notes } = (await session.fileKeeping(path))!.reading!
    expect(options.slice(0, 2)).toEqual(["range = 'A1:B4'", 'header = true'])
    expect(await kept(path, previewScript([path], null, new Map([[path, { kept: options }]])))).toEqual({ rows: 3, columns: 2 })
    // With nothing but texts, the first of them can be a row too.
    expect(notes).toContainEqual(expect.stringContaining('If it is a row, both statements need header = false.'))
  })

  it('has its dates as dates also where DuckDB gives them as numbers, or is told that they are numbers', async ({ skip }) => {
    if (!there) return skip()
    const [day, next] = [{ day: 45292 }, { day: 45293 }]
    const shown = async (name: string, rows: Cell[][]): Promise<{ values: unknown[][]; reading: FileReading; keeping: FileKeeping | null }> => {
      const path = made(name, workbook({ S: rows }))
      const keeping = await session.fileKeeping(path)
      const reading = (await session.fileReading({ path, padded: false })) ?? keeping?.reading ?? { options: [], whole: true }
      const { options, select } = reading
      const events = await run(previewScript([path], null, new Map([[path, { shown: options, kept: options, selected: { shown: select, kept: select } }]])))
      expect(errors(events), name).toEqual([])
      return { values: rowsOf(events), reading, keeping }
    }
    const mixed = await shown('mixed dates.xlsx', [['id', 'shipped', 'paid'], [1, day, true], [2, 'TBD', false]])
    expect(mixed.values).toEqual([['1', '2024-01-01', true], ['2', 'TBD', false]])
    expect(mixed.reading.notes).toEqual([expect.stringContaining('the dates in column shipped as numbers')])
    expect((await shown('spoilt dates.xlsx', [['shipped', 'n'], [day, 1], [next, 'n/a']])).values).toEqual([['2024-01-01', '1'], ['2024-01-02', 'n/a']])
    // The preview does not fail for want of a date in the first row.
    const late = await shown('late date.xlsx', [['id', 'shipped'], [1, null], [2, { day: 45292.5 }]])
    expect(late.keeping).toMatchObject({ lacks: 'dates in it were read as numbers' })
    expect(late.values).toEqual([[1, null], [2, '2024-01-01 12:00:00']])
    // Which of them are dates is not known where others are not, and a text can look like one.
    for (const other of [5, '45000']) {
      const { reading, keeping } = await shown(`some ${typeof other}.xlsx`, [['id', 'shipped'], [1, other], [2, day]])
      expect(reading.select).toBeUndefined()
      expect(keeping?.reading?.notes ?? keeping?.notes).toEqual([expect.stringContaining("DATE '1899-12-30' + n::INTEGER is the date of n")])
    }
    expect((await shown('numbers.xlsx', [['shipped'], [day], [5]])).keeping?.notes).toEqual([expect.stringContaining('Numbers in column shipped are given as dates')])
  })

  /** What there is to know of a workbook, and the rows of its preview and of its table, as they are offered. */
  const offeredOf = async (name: string, content: Buffer): Promise<{ keeping: FileKeeping | null; script: string; shown: unknown[][]; table: unknown[][] }> => {
    const path = made(name, content)
    const keeping = await session.fileKeeping(path)
    const { options = [], select, keptSelect } = keeping?.reading ?? {}
    const script = previewScript([path], null, new Map([[path, { shown: options, kept: options, selected: { shown: select, kept: keptSelect ?? select } }]]))
    const events = await run(script)
    expect(errors(events), name).toEqual([])
    await kept(path, script)
    return { keeping, script, shown: rowsOf(events), table: rowsOf(await run('SELECT * FROM kept')) }
  }

  it('has texts that look like numbers as they are, where the first row has a number', async ({ skip }) => {
    if (!there) return skip()
    for (const code of ['00456', '12345678901234567890', '1.10', '1E5', '+5']) {
      const { keeping, shown, table } = await offeredOf('codes.xlsx', workbook({ S: [['id', 'code'], [1, 123], [2, code]] }))
      expect(keeping, code).toMatchObject({ notes: [expect.stringContaining('texts in column code as numbers')], lacks: 'texts in it were read as numbers', reading: { options: ['all_varchar = true'] } })
      expect(shown, code).toEqual([['1', '123'], ['2', code]])
      expect(table, code).toEqual(shown)
    }
    // A number that is written so is none of them, and nor is a text that is the number.
    expect(await session.fileKeeping(made('plain codes.xlsx', workbook({ S: [['id', 'code'], [1, 1e21], [2, '456'], [3, '']] })))).toBeNull()
    // Beside dates, which of the numbers are dates is then only said.
    const days = await offeredOf('day code.xlsx', workbook({ S: [['d'], [{ day: 45292 }], ['5']] }))
    expect(days.table).toEqual([['45292'], ['5']])
    expect(days.keeping?.reading?.notes).toContainEqual(expect.stringContaining('Dates or times in column d are given as numbers'))
    expect(await session.fileKeeping(made('empty text.xlsx', workbook({ S: [[{ day: 45292 }, 1], [{ day: 45293 }, 2], ['', 3]] })))).toBeNull()
  })

  it('has the dates of one that counts them from 1904, also where DuckDB gives them as numbers', async ({ skip }) => {
    if (!there) return skip()
    const facts = '<workbookPr date1904="1"/>'
    const rows: Cell[][] = [['d', 'm', 'late'], [{ day: 43001 }, { day: 43001.5, as: 'moment' }, null], [{ day: 30 }, { day: 30.5, as: 'moment' }, { day: 43001 }]]
    const { keeping, shown, table } = await offeredOf('mac.xlsx', workbook({ S: rows }, facts))
    expect(shown).toEqual([['2021-09-24', '2021-09-24 12:00:00', null], ['1904-01-31', '1904-01-31 12:00:00', '2021-09-24']])
    expect(table).toEqual(shown)
    expect(keeping?.reading?.notes).toEqual([expect.stringContaining('the days since 1904-01-01'), expect.stringContaining('makes the dates in columns d, m four years later')])
    const { keeping: early } = await offeredOf('mac dates.xlsx', workbook({ S: [['d'], [{ day: 43001 }]] }, facts))
    expect(early?.lacks).toBe('dates in it were read four years too early')
    expect(await session.fileKeeping(made('not mac.xlsx', workbook({ S: [['d'], [{ day: 43001 }]] }, '<workbookPr date1904="0"/>')))).toBeNull()
  })

  it('has numbers beside an empty text or one that is the number, however the numbers are written', async ({ skip }) => {
    if (!there) return skip()
    // As Excel writes hours, and small numbers.
    const cells = (last: string): Record<string, string> => ({
      'xl/worksheets/sheet1.xml':
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">${['who', 'took'].map((name, at) => `<c r="${'AB'[at]}1" t="inlineStr"><is><t>${name}</t></is></c>`).join('')}</row>` +
        `<row r="2"><c r="A2"><v>1</v></c><c r="B2" s="3"><v>0.33333333333333331</v></c></row><row r="3"><c r="A3"><v>2</v></c><c r="B3" s="3"><v>4.1666666666666664E-2</v></c></row>` +
        `<row r="4"><c r="A4"><v>3</v></c><c r="B4" t="inlineStr"><is><t>${last}</t></is></c></row></sheetData></worksheet>`,
      'xl/styles.xml': `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs>${[0, 0, 0, 46].map((format) => `<xf numFmtId="${format}"/>`).join('')}</cellXfs></styleSheet>`
    })
    for (const last of ['', '5']) {
      const { keeping, table } = await offeredOf('hours.xlsx', workbook({ S: [['who']] }, '', cells(last)))
      expect(keeping?.lacks, last).toBeUndefined()
      expect(keeping?.reading, last).toBeUndefined()
      expect(table.map(([who]) => who), last).toEqual([1, 2, 3])
    }
  })

  it('has dates that are written as dates as they are, also in a workbook that counts its days from 1904', async ({ skip }) => {
    if (!there) return skip()
    const sheet = (more: string): Record<string, string> => ({
      'xl/worksheets/sheet1.xml':
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>d</t></is></c></row>' +
        `<row r="2"><c r="A2" s="1" t="d"><v>2021-09-24</v></c></row>${more}</sheetData></worksheet>`
    })
    const facts = '<workbookPr date1904="1"/>'
    const { keeping, table } = await offeredOf('written.xlsx', workbook({ S: [['d']] }, facts, sheet('')))
    expect(table).toEqual([['2021-09-24']])
    expect(keeping).toBeNull()
    // One that is a number too is not taken for a day four years earlier.
    const both = await offeredOf('both kinds.xlsx', workbook({ S: [['d']] }, facts, sheet('<row r="3"><c r="A3" s="1"><v>43001</v></c></row>')))
    expect(both.table).toEqual([['2021-09-24'], ['2021-09-24']])
    // The same may be said with other quotes.
    const quoted = await offeredOf('other quotes.xlsx', workbook({ S: [['d'], [{ day: 43001 }]] }, "<workbookPr date1904='1'/>"))
    expect(quoted.table).toEqual([['2021-09-24']])
  })

  it('is said to have days before March 1900 a day off, and no times of day where there are none', async ({ skip }) => {
    if (!there) return skip()
    const { keeping } = await offeredOf('early.xlsx', workbook({ S: [['paid'], [{ day: 45292 }], [{ day: 0 }]] }))
    expect(keeping).toEqual({ notes: [expect.stringMatching(/^Dates before 1 March 1900 in column paid are a day earlier than in Excel/)] })
    expect((await offeredOf('noon.xlsx', workbook({ S: [['paid'], [{ day: 45292 }], [{ day: 45293.5 }]] }))).keeping).toEqual({ notes: [expect.stringContaining('The times of day in column paid')] })
  })

  it('is said to lack the dates where the first row has only a time of day', async ({ skip }) => {
    if (!there) return skip()
    const { keeping, table } = await offeredOf('times.xlsx', workbook({ S: [['t'], [{ day: 0.5, as: 'time' }], [{ day: 45000.5, as: 'moment' }]] }))
    expect(table).toEqual([['12:00:00'], ['12:00:00']])
    expect(keeping).toEqual({ notes: ['The dates in column t are left out, as the first row has only a time of day there.'] })
  })

  it('is kept with its dates where their name has a line break in it', async ({ skip }) => {
    if (!there) return skip()
    const { keeping, script, shown, table } = await offeredOf('broken name.xlsx', workbook({ S: [['id', 'a\nb', 'c'], [1, null, null], [2, { day: 45292 }, { day: 45293 }]] }))
    expect(shown).toEqual([[1, null, null], [2, '2024-01-01', '2024-01-02']])
    expect(table).toEqual(shown)
    expect(script).toContain('-- CREATE TABLE')
    expect(keeping?.reading?.notes).toContainEqual(expect.stringContaining('they are spaces there'))
    expect(rowsOf(await run('SELECT "a b", c FROM kept WHERE id = 2'))).toEqual([['2024-01-01', '2024-01-02']])
    // As the page has it too.
    expect((await opened(session, [join(dir, 'broken name.xlsx')])).text).toContain(/^-- CREATE TABLE .*$/m.exec(script)![0])
  })

  it('does not hold up anything with parts that are made to be slow to read', async () => {
    const size = 8_000_000
    const styles = (inside: string): Record<string, string> => ({ 'xl/styles.xml': `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${inside}</styleSheet>` })
    const formats = `<cellXfs>${'<xf numFmtId="0"/>'.repeat(4)}</cellXfs>`
    const slow: Record<string, Record<string, string>> = {
      'open brackets': styles(`<numFmts><numFmt numFmtId="164" formatCode="${'['.repeat(size)}"/></numFmts><cellXfs>${'<xf numFmtId="164"/>'.repeat(1000)}</cellXfs>`),
      'a long name': styles(`<numFmts><numFmt ${'a'.repeat(size)}/></numFmts>${formats}`),
      'elements without an end': styles(`${'<numFmt '.repeat(size / 8)}${formats}`),
      'lists without an end': styles('<cellXfs '.repeat(size / 8)),
      'cells without an end': { 'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row>${'<c '.repeat(size / 3)}` },
      'one long cell': { 'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row><c><v>${'1'.repeat(size * 4)}</v></c></row></sheetData></worksheet>` },
      'too many columns': { 'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row>${'<c><v>1</v></c>'.repeat(size / 15)}</row></sheetData></worksheet>` }
    }
    for (const [name, parts] of Object.entries(slow)) {
      const path = made(`${name}.xlsx`, workbook({ S: [['a'], [1]] }, '', parts))
      const before = performance.now()
      await readCells(path, () => false).catch(() => null)
      // Hours, or minutes, where it looks to the end from each place.
      expect(performance.now() - before, name).toBeLessThan(20_000)
    }
  }, 150_000)

  it('says what is wrong with one without rows, or that is none', async ({ skip }) => {
    if (!there) return skip()
    expect(errors(await run(previewScript([made('blank.xlsx', workbook({ S: [] }))])))[0]).toContain('Hint: the sheet has nothing in it')
    expect(errors(await run(previewScript([made('fake.xlsx', 'not a workbook')])))[0]).toContain('Hint: this is not a workbook DuckDB can read')
  })

  it('says what it wants where the extension for them cannot be downloaded', async () => {
    const alone = await EngineSession.open(':memory:')
    try {
      const path = made('any.xlsx', workbook({ S: [['a'], [1]] }))
      for (const off of ['autoinstall_known_extensions', 'autoload_known_extensions']) {
        const sql = `SET extension_directory = '${join(dir, 'none').replaceAll("'", "''")}'; SET ${off} = false; ${previewScript([path])}`
        const { run: runAlone } = inSession(() => alone)
        expect(errors(await runAlone(sql))[0], off).toContain('Hint: DuckDB reads Excel workbooks with its extension excel, which it downloads the first time')
      }
    } finally {
      alone.close()
    }
  })
})
