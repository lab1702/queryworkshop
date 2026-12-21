import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { previewScript } from '../src/shared/files'
import type { CellValue, ColumnInfo, RunEvent } from '../src/shared/protocol'
import { cellText, exportEnd, exportRows, exportStart, indentedJson } from '../src/shared/results'
import type { TextFormat } from '../src/shared/results'

let dir: string
let session: EngineSession
let runCounter = 0

async function run(sql: string, tabId = 'tab'): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql }, (event) => events.push(event))
  return events
}

const rows = (events: RunEvent[]): CellValue[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
const columns = (events: RunEvent[]): ColumnInfo[] => {
  const start = events.find((event) => event.type === 'resultStart')
  return start && start.type === 'resultStart' ? start.columns : []
}
const quoted = (path: string): string => path.replaceAll("'", "''")

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review7-'))
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('the preview of a dropped file', () => {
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

describe('a FLOAT or DOUBLE that is not a finite number, saved as text', () => {
  const query = `select * from (values
    (1.5::double, 2.5::float, [1.5::double]),
    ('inf'::double, '-inf'::float, ['inf'::double, 'nan'::double]),
    ('-inf'::double, 'nan'::float, []::double[]),
    ('nan'::double, null, null)) v(d, f, l)`

  async function saved(format: TextFormat, name: string): Promise<string> {
    const events = await run(query)
    const cols = columns(events)
    const data = rows(events)
    const path = join(dir, name)
    writeFileSync(path, exportStart(format, cols) + exportRows(format, cols, data, 0, data.length) + exportEnd(format))
    return path
  }

  const readBack = async (path: string): Promise<CellValue[][]> =>
    rows(
      await run(
        `select typeof(d), typeof(f), typeof(l), d::varchar, f::varchar, l::varchar from '${quoted(path)}'`,
        'reader'
      )
    )

  const expected = [
    ['DOUBLE', 'DOUBLE', 'DOUBLE[]', '1.5', '2.5', '[1.5]'],
    ['DOUBLE', 'DOUBLE', 'DOUBLE[]', 'inf', '-inf', '[inf, nan]'],
    ['DOUBLE', 'DOUBLE', 'DOUBLE[]', '-inf', 'nan', '[]'],
    ['DOUBLE', 'DOUBLE', 'DOUBLE[]', 'nan', null, null]
  ]

  it('is read back by DuckDB as a number from JSON, as from CSV', async () => {
    expect(await readBack(await saved('json', 'out.json'))).toEqual(expected)
    expect(await readBack(await saved('ndjson', 'out.jsonl'))).toEqual(expected)
    // CSV lists are text, so only the plain columns are compared.
    const csv = (await readBack(await saved('csv', 'out.csv'))).map((row) => [row[0], row[1], row[3], row[4]])
    expect(csv).toEqual(expected.map((row) => [row[0], row[1], row[3], row[4]]))
  })

  it('is written bare where a number belongs, as DuckDB writes it, and quoted elsewhere', async () => {
    const number: ColumnInfo = { name: 'd', type: 'DOUBLE', align: 'right', numbers: 'number' }
    const text: ColumnInfo = { name: 't', type: 'VARCHAR', align: 'left' }
    expect(exportRows('ndjson', [number, text], [['Infinity', 'NaN'], ['-Infinity', 'Infinity'], ['NaN', null]], 0, 3)).toBe(
      '{"d":Infinity,"t":"NaN"}\n{"d":-Infinity,"t":"Infinity"}\n{"d":NaN,"t":null}\n'
    )
    const list: ColumnInfo = { name: 'l', type: 'DOUBLE[]', align: 'left', numbers: { list: 'number' } }
    expect(exportRows('ndjson', [list], [[['Infinity', 'NaN', '1.5']], [[Infinity, -Infinity, NaN]]], 0, 2)).toBe(
      '{"l":[Infinity,NaN,1.5]}\n{"l":[Infinity,-Infinity,NaN]}\n'
    )
    // Text that only looks close stays a string.
    expect(exportRows('ndjson', [list], [[['inf', 'nan', 'Infinity ']]], 0, 1)).toBe('{"l":["inf","nan","Infinity "]}\n')
  })

  it('stays in quotes in the grid and on the clipboard, so what is copied is strict JSON', () => {
    expect(cellText(['Infinity', 'NaN', '1.5'], { list: 'number' })).toBe('["Infinity","NaN",1.5]')
    expect(cellText(['NaN'])).toBe('["NaN"]')
    // A JavaScript number that is not finite is quoted too, not made the null JSON.stringify gives.
    expect(cellText([Infinity, -Infinity, NaN], { list: 'number' })).toBe('["Infinity","-Infinity","NaN"]')
    expect(indentedJson(['NaN', '2'], { list: 'number' })).toBe('[\n  "NaN",\n  2\n]')
    expect(() => JSON.parse(cellText(['Infinity', '1'], { list: 'number' }))).not.toThrow()
  })
})
