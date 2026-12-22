/** How a data file can be read that its preview fails for, or misreads, tried on real files: what is offered then reads all of it. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { previewScript } from '../src/shared/files'
import type { FileReading } from '../src/shared/protocol'
import { end, errors, inSession, rowsOf } from './helpers/engineSession'
import { workbook } from './helpers/workbook'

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
      "types = {'id': 'VARCHAR'}",
      "names = ['id', 'name', 'column2', 'column3', 'column4']",
      'header = true'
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
  it('has the types of all rows, and not of the first', async () => {
    const csv = made('late type.csv', `id,code\n${lines(30_000, (at) => `${at},${at}`)}\n30001,A12\n`)
    expect(await kept(csv, previewScript([csv]))).toEqual({ rows: 30_001, columns: 2 })
    const json = made('late type.jsonl', `${lines(30_000, (at) => `{"id":${at},"c":${at}}`)}\n{"id":1,"c":"A12","more":1}\n`)
    expect(await kept(json, previewScript([json]))).toEqual({ rows: 30_001, columns: 3 })
  })

  it('fails and leaves no table without some of the rows where a row further down is of another length', async () => {
    for (const [name, odd] of [['far long.csv', '30001,x,y'], ['far short.csv', '30001']]) {
      const path = made(name, `id,name\n${lines(30_000, (at) => `${at},n${at}`)}\n${odd}\n`)
      const script = previewScript([path])
      expect(errors(await run(script)), name).toEqual([])
      const events = await run(/^-- (CREATE TABLE .*)$/m.exec(script)![1])
      expect(end(events).status, name).toBe('error')
      expect(errors(events)[0], name).toMatch(/^Invalid Input Error: Error when sniffing file [^\n]*\nHint: a row may have more or fewer values/)
    }
  })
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
