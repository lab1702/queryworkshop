/**
 * That the statement which keeps a CSV file as a table keeps all of it, as it is in the query window once the preview has
 * been shown: every row and value, under the names of the preview, or else the window says what is missing. Tried on the
 * real DuckDB with files that are awkward in one or more ways, through what the page does with them.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { DuckDBInstance } from '@duckdb/node-api'
import type { DuckDBConnection } from '@duckdb/node-api'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { findKeeping } from '../src/engine/fileReading'
import { EngineSession } from '../src/engine/session'
import { utf16Of } from '../src/engine/sqlServerHints'
import { opened } from './helpers/openedFiles'

// The recent files are kept by the window, which is not there.
vi.mock('../src/renderer/src/recent', () => ({ noteRecent: () => undefined }))

/** What a file is opened with, and where the table of it is made: a run of a query window does much besides, for each of the many files. */
interface Lane {
  session: EngineSession
  tables: DuckDBConnection
}

/** How many of the many files are worked through at once, each in a lane that shares nothing with the others. */
const LANES = 3
let lanes: Lane[]
/** Those of the first lane, for the tests that take one file after another. */
let session: EngineSession
let tables: DuckDBConnection
let dir: string
/** Whether DuckDB has its extension for windows-1252, which these tests do not have it download. */
let encodings = false
const rowsOf = async (sql: string, from = tables): Promise<unknown[][]> => (await from.runAndReadAll(sql)).getRowsJson()

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-kept-'))
  lanes = []
  for (let lane = 0; lane < LANES; lane++) {
    const instance = await DuckDBInstance.create(':memory:', { autoinstall_known_extensions: 'false' })
    lanes.push({ session: await EngineSession.open(':memory:'), tables: await instance.connect() })
    encodings = await lanes[lane].tables.run('LOAD encodings').then(
      () => true,
      () => false
    )
  }
  ;[{ session, tables }] = lanes
})
afterAll(() => {
  for (const lane of lanes) {
    lane.session.close()
    lane.tables.closeSync()
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

/** Does `work` with each of `all`, in every lane at once, and gives what came of each, in the order of `all`. Fails only once no lane is at work. */
async function inLanes<T, R>(all: T[], work: (each: T, lane: Lane) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  let next = 0
  const ends = await Promise.allSettled(
    lanes.map(async (lane) => {
      while (next < all.length) {
        const at = next++
        results[at] = await work(all[at], lane)
      }
    })
  )
  for (const end of ends) if (end.status === 'rejected') throw end.reason
  return results
}

const ENCODINGS = {
  utf8: (text: string) => Buffer.from(text),
  latin: (text: string) => Buffer.from(text, 'latin1'),
  windows: (text: string) => Buffer.from(text.replaceAll('\u20ac', '\u0080'), 'latin1'),
  utf16: (text: string) => Buffer.from(`\ufeff${text}`, 'utf16le')
}

interface Awkward {
  names: 'names' | 'none' | 'texts'
  odd: 'even' | 'type' | 'short' | 'long'
  /** Where the odd row is. */
  at: 'early' | 'middle' | 'end'
  count: number
  encoding: keyof typeof ENCODINGS
  separator: string
  more: 'nothing' | 'quotes' | 'comments' | 'title' | 'blanks' | 'crlf'
}
const EVEN: Awkward = { names: 'names', odd: 'even', at: 'end', count: 6, encoding: 'utf8', separator: ',', more: 'nothing' }

/** The rows of a file, those with names not among them, and its bytes. */
function made({ names, odd, at, count, encoding, separator, more }: Awkward): { rows: string[][]; content: Buffer } {
  const letter = encoding === 'windows' ? '\u20ac' : encoding === 'utf8' ? 'e' : '\u00fc'
  const rows = Array.from({ length: count }, (_each, index) => [names === 'texts' ? `k${index + 1}` : `${index + 1}`, `M${letter}${index + 1}`, `c${index + 1}`])
  const place = { early: 1, middle: Math.floor(count / 2), end: count - 1 }[at]
  if (odd === 'type') rows[place][0] = 'A12'
  if (odd === 'short') rows[place].pop()
  if (odd === 'long') rows[place].push('extra')
  const written = rows.map((row, index) => row.map((value, column) => (more === 'quotes' && column === 1 && index === count - 2 ? `"${value}${separator} ""x"""` : value)))
  if (more === 'quotes') rows[count - 2][1] += `${separator} "x"`
  const lines = [...(names === 'names' ? [['id', 'name', 'city']] : []), ...written].map((row) => row.join(separator))
  if (more === 'title') lines.unshift('Report of 2024', '')
  if (more === 'comments') lines.splice(3, 0, '# checked by hand')
  if (more === 'blanks') lines.splice(3, 0, '')
  return { rows, content: ENCODINGS[encoding](`${lines.join(more === 'crlf' ? '\r\n' : '\n')}${more === 'crlf' ? '\r\n' : '\n'}${more === 'blanks' ? '\n\n' : ''}`) }
}

let files = 0
/** What is wrong with how the app keeps a file with these rows, or null: rows or values that are gone, without a word of it. */
async function wrong(rows: string[][], content: Buffer, { session, tables }: Lane): Promise<string | null> {
  const table = `file${++files}`
  const path = join(dir, `${table}.csv`)
  writeFileSync(path, content)
  const { text, offered, preview, notice } = await opened(session, [path], table)
  const script = offered !== undefined && preview === undefined ? offered : text
  const said = `${script}\n${notice}`
  const create = /^-- CREATE TABLE .*? (AS SELECT .*)$/m.exec(script)?.[1]
  if (create === undefined) return /DuckDB (?:left out|read it as one column)|Line \d+ has/.test(said) ? null : `no statement and no word\n${said}`
  const failed = await tables.run(`CREATE OR REPLACE TABLE kept ${create}`).then(
    () => null,
    (error: Error) => error.message
  )
  if (failed !== null) return `${failed.split('\n').slice(0, 3).join('\n')}\n${script}`
  const kept = (await rowsOf('SELECT * FROM kept', tables))
    .map((row) => row.filter((value) => value !== null).map(String))
    .filter((row) => row.length > 0)
  // What is above the rows, or is a comment, is read as rows where they are filled.
  const lacks = rows.filter((row) => row.length > 0).length - kept.length
  const names = (await rowsOf('SELECT column_name FROM (DESCRIBE kept)', tables)).map(([name]) => String(name))
  const values = new Set(kept.map((row) => row.join('\u0001')))
  const gone = rows.map((row) => row.join('\u0001')).filter((row) => !values.has(row))
  if (gone.length > 0 && !(gone.length === 1 && gone[0] === rows[0].join('\u0001') && names.slice(0, rows[0].length).join('\u0001') === gone[0] && said.includes('DuckDB took the first line for the names'))) {
    return `${names.join()}: ${gone.length} rows are gone, such as ${JSON.stringify(gone[0])}, of ${rows.length} (${lacks})\n${said}`
  }
  if (preview && !said.includes('DuckDB read it as one column') && !said.includes('DuckDB left out its first') && !/names = \[|comment = ''/.test(create) && names.join() !== preview.columns.join()) {
    return `named ${names.join()} and not ${preview.columns.join()}\n${script}`
  }
  return null
}

const every = <T>(...values: T[]): T[] => values
const crossed: Awkward[] = [
  // A few rows, in all ways.
  ...every<Awkward['names']>('names', 'none', 'texts').flatMap((names) =>
    every<[Awkward['odd'], Awkward['at']]>(['even', 'end'], ['type', 'middle'], ['type', 'end'], ['short', 'early'], ['short', 'middle'], ['short', 'end'], ['long', 'early'], ['long', 'middle'], ['long', 'end']).flatMap(([odd, at]) =>
      every<Awkward['more']>('nothing', 'quotes', 'comments', 'title', 'blanks', 'crlf').flatMap((more) =>
        // Not in UTF-8 where it has names, which is what most such files have.
        every<Awkward['encoding']>('utf8', 'latin').flatMap((encoding) => (encoding === 'latin' && names !== 'names') || ((at === 'middle' || odd === 'type') && more !== 'nothing' && more !== 'quotes') ? [] : { ...EVEN, names, odd, at, more, encoding })
      )
    )
  ),
  ...every(';', '\t').flatMap((separator) =>
    every<Awkward['encoding']>('utf16', 'windows').flatMap((encoding) =>
      every<Awkward['odd']>('even', 'short', 'long').flatMap((odd) => every<Awkward['more']>('quotes', 'crlf').map((more) => ({ ...EVEN, separator, encoding, odd, more })))
    )
  ),
  // More than a preview has, more than DuckDB skips, and more than it looks at for the types.
  ...every(1_500, 5_000, 25_000).flatMap((count) =>
    every<Awkward['names']>('names', 'none').flatMap((names) =>
      every<Awkward['odd']>('type', 'short', 'long').flatMap((odd) => [
        { ...EVEN, count, names, odd },
        { ...EVEN, count, names, odd, encoding: 'latin' as const, separator: ';' },
        { ...EVEN, count, names, odd, more: 'quotes' as const }
      ])
    )
  )
]

describe('the statement that keeps a CSV file as a table, once its preview is shown', () => {
  it('has every row and value of awkward files, under the names of the preview, or the window says what is missing', async () => {
    const found = await inLanes(crossed, async (file, lane) => {
      if (file.encoding === 'windows' && !encodings) return []
      const { rows, content } = made(file)
      const problem = await wrong(rows, content, lane)
      return problem === null ? [] : [`${JSON.stringify(file)}\n${problem}`]
    })
    const problems = found.flat()
    expect(problems.length === 0 ? '' : `${problems.length} of ${crossed.length}\n\n${problems.slice(0, 12).join('\n\n')}`).toBe('')
  }, 300_000)

  it.each([
    ['one column', 'name\nAnn\nBob\n', [['Ann'], ['Bob']]],
    ['one column with blank lines and no name', '1\n\n3\n\n', [['1'], ['3']]],
    ['one column with a late text and no name', `${Array.from({ length: 25_000 }, (_each, at) => at).join('\n')}\nx\n`, [['0'], ['24999'], ['x']]],
    ['rows after a # that is no comment', 'id,name\n1,a\n#2,b\n3,c\n', [['1', 'a'], ['#2', 'b'], ['3', 'c']]],
    ['values with a # in them', 'id,name\n1,a\n# note\n2,x#y\n3,c\n', [['1', 'a'], ['2', 'x#y'], ['3', 'c']]],
    ['dates and a late text, and no names', `${Array.from({ length: 25_000 }, (_each, at) => `2024-01-01,${at}`).join('\n')}\nlater,1\n`, [['2024-01-01', '0'], ['later', '1']]],
    ['late quotes that separators do not tell', `id;name\n${Array.from({ length: 25_000 }, (_each, at) => `${at};n`).join('\n')}\n1;"a ""b"""\n`, [['0', 'n'], ['1', 'a "b"']]],
    ['a late long row, a late text and no names', `${Array.from({ length: 25_000 }, (_each, at) => `${at},n`).join('\n')}\nA12,b\n1,b,c\n`, [['0', 'n'], ['A12', 'b'], ['1', 'b', 'c']]]
  ])('has all of a file with %s', async (_name, text, rows) => {
    expect(await wrong(rows, Buffer.from(text), lanes[0])).toBeNull()
  })

  // What the first rows have, what comes after those that DuckDB looks at, and whether it would be changed without an error.
  const late: [first: string, last: string, silent: boolean][] = [
    ['5', '1.75', true],
    ['5', '00123', true],
    ['5', '-0012', true],
    ['5', '12345678901234567890', false],
    ['5', '+5', true],
    ['5', 'true', false],
    ['5', 'A12', false],
    ['1.5', '0012.5', true],
    ['1.5', '12345678901234567890', true],
    ['1.5', 'n/a', false],
    ['true', '0', true],
    ['true', 'maybe', false],
    ['2024-01-01', '2024-01-01 10:30:00', true],
    ['2024-01-01', '2024-01-01 10:30:00+02:00', true],
    ['2024-01-01', 'later', false],
    ['2024-01-01 10:00:00', '2024-01-01 10:30:00+02:00', true],
    ['2024-01-01 10:00:00', '2024-01-01 10:30:00 UTC', true],
    ['2024-01-01 10:00:00', '2024-01-01 10:30:00.1234567', true],
    // Which no type for times has room for that has as many decimals.
    ['2024-01-01 10:00:00', '9999-12-31 23:59:59.9999999', true],
    ['2024-01-01T10:00:00Z', '2024-01-01T10:30:00', true],
    ['10:00:00', '10:30:00.1234567', true],
    ['10:00:00', '2024-01-01 10:00:00', true],
    ['10:00:00', '25:00:00', false]
  ]
  it('has values of a wider type as they are in the file where they first come after the rows DuckDB looks at', async () => {
    const both = late.flatMap((each) => [true, false].map((names) => [...each, names] as const))
    const found = await inLanes(both, async ([first, last, silent, names], { session, tables }) => {
      const problems: string[] = []
      const table = `file${++files}`
      const path = join(dir, `${table}.csv`)
      writeFileSync(path, `${names ? 'id,v\n' : ''}${Array.from({ length: 25_000 }, (_each, at) => `${at},${first}`).join('\n')}\n25000,${last}\n`)
      const { text } = await opened(session, [path], table)
      await tables.run(`CREATE OR REPLACE TABLE kept ${/^-- CREATE TABLE .*? (AS SELECT .*)$/m.exec(text)![1]}`)
      const [[count, value]] = await rowsOf('SELECT count(*)::INTEGER, max(v) FILTER (id = 25000) FROM (SELECT id, v::VARCHAR AS v FROM kept AS t(id, v))', tables)
      if (count !== 25_001 || value !== last) problems.push(`${last} after ${first}${names ? '' : ' without names'}: ${String(count)} rows, ${String(value)}\n${text}`)
      if (text.includes(`DuckDB changes values in column ${names ? 'v' : 'column1'} to fit`) !== silent) problems.push(`${last} after ${first}: said wrongly\n${text}`)
      return problems
    })
    expect(found.flat().join('\n\n')).toBe('')
  }, 120_000)

  /** A file with these lines, opened, and the rows of the table that its statement makes. */
  const tableOf = async (name: string, content: string | Buffer): Promise<{ text: string; notice: string; create: string; rows: unknown[][] }> => {
    const path = join(dir, name)
    writeFileSync(path, content)
    const { text, offered, preview, notice } = await opened(session, [path], name)
    const create = /^-- CREATE TABLE .*? (AS SELECT .*)$/m.exec(preview === undefined ? offered! : text)![1]
    await tables.run(`CREATE OR REPLACE TABLE kept ${create}`)
    return { text, notice, create, rows: await rowsOf('SELECT COLUMNS(*)::VARCHAR FROM kept') }
  }
  const many = (count: number, line: (at: number) => string): string => Array.from({ length: count }, (_each, at) => `${line(at)}\n`).join('')

  it('has times as they are in the file also where DuckDB looks at all of it', async () => {
    const zoned = await tableOf('zoned.csv', `n,t\n${many(20_470, (at) => `${at},2024-01-01 10:00:00`)}930,2024-01-01 10:30:00+02:00\n`)
    expect(zoned.rows.at(-1)).toEqual(['930', '2024-01-01 10:30:00+02:00'])
    // As SQL Server writes those of datetime2, with a type that has all of its decimals.
    const exact = await tableOf('exact.csv', 'n,t\n1,2024-01-01 10:00:00.1234567\n2,2024-01-01 10:00:00.0000000\n')
    expect(exact.rows.map(([, time]) => time)).toEqual(['2024-01-01 10:00:00.1234567', '2024-01-01 10:00:00'])
    expect(exact.create).toContain("exact.csv', types = {'t': 'TIMESTAMP_NS'})")
    expect(exact.text).toContain('DuckDB changes values in column t to fit')
    // A value that is missing is no time that this type has no room for.
    const gaps = await tableOf('gaps.csv', `n,t\n1,2024-01-01 10:00:00.1234567\n2,\n${many(20, (at) => `${at},2024-01-01 10:00:00.7654321`)}`)
    expect(gaps.create).toContain("gaps.csv', types = {'t': 'TIMESTAMP_NS'})")
    expect(gaps.rows.slice(0, 2)).toEqual([['1', '2024-01-01 10:00:00.1234567'], ['2', null]])
    expect((await tableOf('zeros.csv', 'n,t\n1,2024-01-01 10:00:00.0000000\n')).create).toContain("zeros.csv')")
  })

  it('has a file in UTF-16 with commas in quotes, which DuckDB reads as if it were in UTF-8', async () => {
    const lines = many(23_000, (at) => `${at},"Smith, John",${at % 2 === 0}`)
    const { text, notice, create, rows } = await tableOf('wide.csv', ENCODINGS.utf16(`id,name,ok\n${lines}`))
    expect(create).toContain("wide.csv', encoding = 'utf-16')")
    expect(rows).toHaveLength(23_000)
    expect(rows[1]).toEqual(['1', 'Smith, John', 'false'])
    expect(notice).toContain('"wide.csv": it is in UTF-16, and was read as if it were not.')
    expect(text).not.toContain('changes values')
    // Compressed, with the ends of lines of Windows, DuckDB finds no way to split it.
    for (const [name, pack] of [['wide.csv.gz', gzipSync], ['wide.csv.zst', zstdCompressSync]] as const) {
      const packed = await tableOf(name, pack(ENCODINGS.utf16(`id,name,ok\n${lines}`.replaceAll('\n', '\r\n'))))
      expect(packed.rows, name).toEqual(rows)
    }
  })

  it('has a compressed file in UTF-16 of which a small part unpacks to very much', async () => {
    // More than is unpacked of any file to see how it begins, from rows that are all the same.
    const row = ENCODINGS.utf16('1,"Smith, John",5\n').subarray(2)
    const content = Buffer.concat([ENCODINGS.utf16('id,name,n\n'), Buffer.alloc(row.length * 500_000, row)])
    for (const [name, pack] of [['same.csv.gz', gzipSync], ['same.csv.zst', zstdCompressSync]] as const) {
      const path = join(dir, name)
      writeFileSync(path, pack(content))
      expect(utf16Of(path), name).toBe('little')
    }
  })

  it('has rows that differ in length split at what separates them, and not at the commas of decimals', async () => {
    const files: [name: string, first: string, line: (at: number) => string, columns: string[]][] = [
      ['one long', '', (at) => `${at};n${at};${at},50${at === 5 ? ';x' : ''}`, ['id', 'name', 'betrag', 'column3']],
      ['ends left off', '', (at) => `${at};n${at};${at},50${at % 3 === 0 ? ';x' : ''}`, ['id', 'name', 'betrag', 'note']],
      ['a title too', 'Bericht 2024\n\n', (at) => `${at};n${at};${at},50${at % 3 === 0 ? ';x' : ''}`, ['id', 'name', 'betrag', 'note']]
    ]
    for (const [name, title, line, columns] of files) {
      for (const separator of [';', '|']) {
        const heading = `id;name;betrag${columns[3] === 'note' ? ';note' : ''}\n`
        const { text, notice, rows } = await tableOf(`${name}.csv`, title + `${heading}${many(30, line)}`.replaceAll(';', separator))
        expect(rows, name).toHaveLength(30)
        expect(rows[6], name).toEqual(['6', 'n6', '6,50', columns[3] === 'note' ? 'x' : null])
        expect((await rowsOf('SELECT column_name FROM (DESCRIBE kept)')).flat(), name).toEqual(columns)
        expect(notice, name).toContain(`its rows were split at commas, and not at ${separator === ';' ? 'semicolons' : '|'}.`)
        // The names of the columns are no title.
        expect(text, name).not.toContain('DuckDB left out what is above')
      }
    }
    // The same in UTF-16, which is found out first.
    const wide = await tableOf('wide decimals.csv', ENCODINGS.utf16(`id\tname\tbetrag\tnote\n${many(30, (at) => `${at}\tn${at}\t${at},50${at % 3 === 0 ? '\tx' : ''}`)}`))
    expect(wide.create).toContain("encoding = 'utf-16', null_padding = true, delim = '\\t'")
    expect(wide.rows[6]).toEqual(['6', 'n6', '6,50', 'x'])
    // Lists in a column are no reason to split it, nor are texts with commas in a single one.
    for (const [name, content] of [['lists', `id,tags\n${many(30, (at) => `${at},a;b;c`)}`], ['no names', many(30, (at) => `${at},a;b;c`)], ['texts', `name\n${many(30, (at) => `Smith${at}`)}`]]) {
      expect((await tableOf(`${name}.csv`, content)).create, name).toContain(`${name}.csv')`)
    }
  })

  it('is not split at what is in its title and in its texts too', async () => {
    const files: [name: string, title: string, heading: string, line: (at: number) => string][] = [
      ['decimals', 'Umsatz, Januar 2024\n\n', 'id;netto', (at) => `${at};${at},50`],
      ['two decimals', 'Umsatz, Januar 2024\n\n', 'id;netto;brutto', (at) => `${at};0,50;0,60`],
      ['names', 'Staff, all sites\n\n', 'id\tname', (at) => `${at}\tSmith, John`],
      ['bars', 'Export, 2024\n', 'id|name', (at) => `${at}|Smith, John`],
      ['comment', '# Export, 2024\n', 'id;name', (at) => `${at};Smith, John`],
      ['agents', 'Access log; server A\n', 'at,status,agent', (at) => `2024-01-01 10:00:00,${at},Mozilla/5.0 (Windows NT 10.0; Win64; x64)`],
      ['paths', 'Shop export | 2024\n\n', 'id,path,price', (at) => `${at},Home | Kitchen | Pans ${at},0.5`],
      ['lists', 'Products; 2024\n\n', 'id,name,tags', (at) => `${at},n${at},a;b;c`],
      ['tabs', 'Report\n\n', 'id,txt', (at) => `${at},a\tb${at}`]
    ]
    for (const [name, title, heading, line] of files) {
      const { create, notice, rows } = await tableOf(`${name}.csv`, `${title}${heading}\n${many(30, line)}`)
      expect(create, name).toContain(`${name}.csv')`)
      expect(notice, name).not.toContain('split')
      expect(rows, name).toHaveLength(30)
      expect((await rowsOf('SELECT column_name FROM (DESCRIBE kept)')).flat(), name).toEqual(heading.split(/[;,|\t]/))
    }
  })

  it('has the options that were found where there is no more time to count the rows with them', async () => {
    const path = join(dir, 'late.csv')
    writeFileSync(path, `id,v\n${many(23_000, (at) => `${at},5`)}1,1.75\n1,2,3\n`)
    let isStopped = false
    // As DuckDB has it where a statement is stopped.
    const stopping = new Proxy(tables, {
      get: (target, name) =>
        name !== 'runAndReadAll'
          ? Reflect.get(target, name, target)
          : (sql: string) => {
              isStopped ||= sql.startsWith('SELECT count(COLUMNS(*)), count(*) FROM ')
              return isStopped ? Promise.reject(new Error('INTERRUPT Error: Interrupted!')) : target.runAndReadAll(sql)
            }
    })
    const kept = await findKeeping(stopping, path, () => isStopped)
    expect(isStopped).toBe(true)
    expect(kept?.reading?.options.join()).toContain('null_padding = true')
    expect(kept?.reading?.options).toContain('sample_size = -1')
  })

  it('has all rows of a file from Excel with quotes around its names alone and a last row that is too long', async () => {
    for (const separator of [';', '|', '\t']) {
      const lines = `"code";"name";"n"\n${many(30, (at) => `A${at};Smith, J;${at}${at === 29 ? ';more' : ''}`)}`
      const { text, create, rows } = await tableOf('orders.csv', `\ufeff${lines.replaceAll(';', separator).replaceAll('\n', '\r\n')}`)
      expect(text).toContain('With null_padding = true, as in the line with CREATE TABLE, it reads them too.')
      expect(create).toContain('null_padding = true')
      expect(rows).toHaveLength(30)
      expect(rows[29]).toEqual(['A29', 'Smith, J', '29', 'more'])
    }
  })

  it('goes back to fewer options where all of them together would lose a row', async () => {
    // Without the title, DuckDB takes the row that begins with # for a comment, and cannot be told that it is none.
    const line = (at: number): string => `${at === 3 ? '#N/A' : `A${at}`},x${at},${at}${at === 5 ? ',more' : ''}`
    const { text, create, rows } = await tableOf('hash.csv', `Sales report 2024\n\ncode,name,n\n${many(30, line)}`)
    expect(create).toContain("hash.csv', null_padding = true)")
    expect(rows).toHaveLength(31)
    expect(rows).toContainEqual(['#N/A', 'x3', '3', null])
    expect(text).not.toContain('skip')
    // Here it can be told.
    const two = await tableOf('two.csv', 'Sales report 2024\n\ncode,name,n\nA0,x0,0\n#1,x1,1\n')
    expect(two.rows).toEqual([['A0', 'x0', '0'], ['#1', 'x1', '1']])
    expect(two.text).toContain('as a title: 1 line.')
  })

  it('has names that differ only by a line break told from each other', async () => {
    const { create, rows } = await tableOf('names.csv', `id,"a\nb","A b"\n${many(25_000, (at) => `${at},2024-01-01 10:00:00,5`)}1,2024-01-01 10:00:00+02:00,1.75\n`)
    expect(create).toContain("names = ['id', 'a b', 'A b_1']")
    expect(rows.at(-1)).toEqual(['1', '2024-01-01 10:00:00+02:00', '1.75'])
  })

  it('has the rows of a file from Excel with a line break in a name, which does not end as they do', async () => {
    const { create, rows } = await tableOf('excel.csv', 'id,"a\nb"\r\n1,x\r\n2,"y\nz"\r\n')
    expect(create).toContain("new_line = '\\r\\n'")
    expect(rows).toEqual([['1', 'x'], ['2', 'y\nz']])
  })

  it('leaves out a title above the names where rows differ in length too, as the preview does', async () => {
    const lines = many(23_000, (at) => `${at},5,x`)
    for (const [name, last, columns] of [['short', '1,2', 3], ['long', '1,2,3,4', 4]] as const) {
      const { create, rows } = await tableOf(`title ${name}.csv`, `Report 2024\n\nid,v,w\n${lines}${last}\n`)
      expect(create, name).toContain('skip = 2')
      expect(rows, name).toHaveLength(23_001)
      expect(rows[0], name).toHaveLength(columns)
      expect(await rowsOf('SELECT column_name FROM (DESCRIBE kept) LIMIT 3'), name).toEqual([['id'], ['v'], ['w']])
    }
    const early = await tableOf('title early.csv', 'Report 2024\n\nid,v,w\n1,5,x\n2,5,x\n3,5\n')
    expect(early.rows).toEqual([['1', '5', 'x'], ['2', '5', 'x'], ['3', '5', null]])
    expect(early.notice).toContain('skip = 2 leaves out what is above the names of the columns, as a title: 1 line.')
    // The first line of a name in quotes is no title.
    const broken = await tableOf('no title.csv', '"x\ny",v\n1,5\n2,5\n3\n')
    expect(broken.rows).toEqual([['1', '5'], ['2', '5'], ['3', null]])
  })

  it('has rows that DuckDB would split inside of quotes, as one of them is short', async () => {
    const { notice, rows } = await tableOf('quoted.csv', `id|name|v|w\n${many(1500, (at) => `${at}|"a, ""b"" ${at}"|0.5|1`)}1500|"a, ""b"" 1500"|0.5\n`)
    expect(notice).toContain('its rows were split inside of quotes')
    expect(rows).toHaveLength(1501)
    expect(rows.at(-1)).toEqual(['1500', 'a, "b" 1500', '0.5', null])
  })

  it('is said to lack rows that are left out also where lines end in more than one way', async () => {
    const { text, rows } = await tableOf('two ends.csv', `Report 2024\n\n"x\ny";"x\r\ny";v\n${many(1500, (at) => `${at};5;x`)}1;5;x;more\n`)
    expect(text).toContain('DuckDB left out its first')
    expect(rows.filter((row) => row[2] === 'x')).toHaveLength(1501)
  })

  it('has them so too in a file that is awkward in another way', async () => {
    const whole = Array.from({ length: 25_000 }, (_each, at) => `${at},5,n${at}`).join('\n')
    const files: [name: string, content: string | Buffer, rows: number][] = [
      ['title', `Report of 2024\n\nid,v,name\n${whole}\n25000,1.75,x\n`, 25_001],
      ['comment', `id,v,name\n1,5,a\n# by hand\n${whole}\n25000,1.75,x\n`, 25_002],
      ['early quotes', `id,v,name\n1,5,"a, ""b"""\n${whole}\n25000,1.75,"x, y"\n`, 25_002],
      ['late quotes', `id,v,name\n${whole}\n25000,1.75,"x, y"\n`, 25_001],
      ['line breaks', `id,v,name\n1,5,"a\nb"\n${whole}\n25000,1.75,"x\ny"\n`, 25_002],
      ['short row', `id,v,name\n${whole}\n25000,1.75\n`, 25_001],
      ['long row', `id,v,name\n${whole}\n25000,1.75,x,more\n`, 25_001],
      ['encoding', Buffer.from(`id,v,name\n1,5,M\u00fcller\n${whole}\n25000,1.75,x\n`, 'latin1'), 25_002],
      ['a text too', `id,v,name\n${whole}\n25000,1.75,x\nA12,5,x\n`, 25_002]
    ]
    for (const [name, content, rows] of files) {
      const path = join(dir, `late with ${name}.csv`)
      writeFileSync(path, content)
      const { text, offered } = await opened(session, [path], name)
      // The query that is offered where the preview could not be shown.
      const create = /^-- CREATE TABLE .*? (AS SELECT .*)$/m.exec(name === 'encoding' ? offered! : text)![1]
      await tables.run(`CREATE OR REPLACE TABLE kept ${create}`)
      expect(await rowsOf("SELECT count(*)::INTEGER, max(v::VARCHAR) FILTER (id::VARCHAR = '25000') FROM kept"), `${name}: ${create}`).toEqual([[rows, '1.75']])
    }
  })

  it('keeps whole numbers that a decimal further down would round', async () => {
    const [long, short] = ['9007199254740993', '1.5']
    const path = join(dir, 'long.csv')
    writeFileSync(path, `id,v\n${Array.from({ length: 25_000 }, (_each, at) => `${at},${long}`).join('\n')}\n25000,${short}\n`)
    const { text } = await opened(session, [path], 'long')
    await tables.run(`CREATE OR REPLACE TABLE kept ${/^-- CREATE TABLE .*? (AS SELECT .*)$/m.exec(text)![1]}`)
    expect(await rowsOf('SELECT DISTINCT v::VARCHAR FROM kept ORDER BY ALL')).toEqual([[short], [long]])
  })

  it('has no options for a file that DuckDB looks at all of, or that has nothing it would change', async () => {
    const lines = (count: number): string => Array.from({ length: count }, (_each, at) => `${at},5,1.5,true,2024-01-01,2024-01-01 10:00:00,10:00:00,2024-01-01T10:00:00Z,x`).join('\n')
    const names = 'id,whole,part,yes,day,moment,time,zoned,text\n'
    for (const [name, content] of [['inside', `${names}${lines(20_000)}\n9,1.75,0012,0,2024-01-01 10:00:00,,,,\n`], ['even', `${names}${lines(30_000)}\n`]]) {
      const path = join(dir, `${name}.csv`)
      writeFileSync(path, content)
      const { text } = await opened(session, [path], name)
      expect(text, name).toContain(`${name}.csv');`)
      expect(text.match(/^-- (?!CREATE)/gm), name).toHaveLength(2)
    }
  })

  it('has the values of the file, and not of the folder it is in', async () => {
    const folder = join(dir, 'year=2020')
    mkdirSync(folder)
    for (const [name, content] of [['a.csv', 'id,year\n1,1999\n'], ['a.json', '{"id":1,"year":1999}\n']]) {
      const path = join(folder, name)
      writeFileSync(path, content)
      const { text, preview } = await opened(session, [path], name)
      expect(preview?.rows.map((row) => row.map(Number)), name).toEqual([[1, 1999]])
      await tables.run(`CREATE OR REPLACE TABLE kept ${/^-- CREATE TABLE .*? (AS SELECT .*)$/m.exec(text)![1]}`)
      expect((await rowsOf('SELECT * FROM kept')).map((row) => row.map(Number)), name).toEqual([[1, 1999]])
    }
  })
})
