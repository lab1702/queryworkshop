/**
 * NaN and the infinities in what is saved, shown and copied: in FLOAT and DOUBLE columns, and in JSON, where
 * DuckDB reads them in several spellings (nan, inf, Inf, -inf, -NaN, infinity), as it does commas that end a list.
 * Each is saved as the NaN, Infinity or -Infinity that DuckDB's own spelling of it would be, and not as a string.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { CellValue, ColumnInfo, RunEvent } from '../src/shared/protocol'
import { cellText, clipboardText, exportEnd, exportRows, exportStart, indentedJson, strictJson } from '../src/shared/results'
import type { TextFormat } from '../src/shared/results'
import { columns, rows, runIn } from './helpers/runEvents'

let session: EngineSession
let dir: string

const run = (sql: string, tabId?: string): Promise<RunEvent[]> => runIn(session, sql, tabId)
const quoted = (path: string): string => `'${path.replaceAll("'", "''")}'`

/** The result of `sql`, saved as line-delimited JSON. */
async function saved(sql: string): Promise<string> {
  const events = await run(sql)
  const result = rows(events)
  expect(result.length).toBeGreaterThan(0)
  return exportRows('ndjson', columns(events), result, 0, result.length)
}

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
})

afterAll(() => session.close())

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-notfinite-'))
})

afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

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
        `select typeof(d), typeof(f), typeof(l), d::varchar, f::varchar, l::varchar from ${quoted(path)}`,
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

describe('JSON that goes beyond strict JSON', () => {
  it('saves a JSON value with NaN or Infinity in it as JSON, with the numbers bare', async () => {
    const text = await saved(
      "select [json_object('k', 'nan'::double), to_json([1.5::float, 'inf'::double, '-inf'::double])] a"
    )
    expect(text).toBe('{"a":[{"k":NaN},[1.5,Infinity,-Infinity]]}\n')
  })

  it('saves a JSON value that ends a list with a comma as JSON, without the comma', async () => {
    const text = await saved(`select ['[1,2,]'::json, '{"a": [1 ,\n  2 , ] ,\n}'::json] a`)
    expect(text).toBe('{"a":[[1,2],{"a": [1 ,2  ] }]}\n')
  })

  it('saves what DuckDB reads back as the same JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-notfinite-'))
    try {
      const path = join(dir, 'saved.jsonl')
      writeFileSync(path, await saved(`select 1 id, json_object('k', 'nan'::double) j union all select 2, '{"k":0.5}'`))
      const back = await run(`select j->>'k' k, json_type(j) t from read_json('${path.replaceAll("'", "''")}') order by id`)
      expect(rows(back)).toEqual([
        ['NaN', 'OBJECT'],
        ['0.5', 'OBJECT']
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    }
  })

  it('shows and copies such a value as strict JSON, with the numbers in quotes', async () => {
    const events = await run("select [json_object('k', 'nan'::double), '[1,2,]'::json] a")
    const [column] = columns(events)
    const value = rows(events)[0][0]
    expect(cellText(value, column.numbers)).toBe('[{"k":"NaN"},[1,2]]')
    expect(clipboardText([column], [[value]], { top: 0, bottom: 0, left: 0, right: 0 }, false, '\n')).toBe(
      '[{"k":"NaN"},[1,2]]'
    )
    expect(JSON.parse(indentedJson(value, column.numbers))).toEqual([{ k: 'NaN' }, [1, 2]])
  })

  it('leaves NaN and commas inside a string as they are', () => {
    expect(cellText(['{"s":"NaN, ]"}'], { list: 'json' })).toBe('[{"s":"NaN, ]"}]')
    expect(cellText(['{"s":"NaN,]",\n"n":NaN}'], { list: 'json' })).toBe('[{"s":"NaN,]","n":"NaN"}]')
  })

  it('still writes text that is not JSON as a string', () => {
    const column: ColumnInfo = { name: 'a', type: 'JSON', align: 'left', numbers: 'json' }
    for (const text of ['NaNa', '[1,,]', '{"a":1', 'Infinity x', '-']) {
      expect(cellText([text], { list: 'json' })).toBe(JSON.stringify([text]))
      expect(exportRows('ndjson', [column], [[text]], 0, 1)).toBe(`{"a":${JSON.stringify(text)}}\n`)
    }
  })
})

describe('JSON with nan, inf or -NaN in it', () => {
  it('saves such a value as JSON, with the numbers spelled NaN, Infinity or -Infinity', async () => {
    const text = await saved("select '[nan,NAN,-NaN,inf,Inf,-inf,infinity,-Infinity,INFINITY]'::json a")
    expect(text).toBe('{"a":[NaN,NaN,NaN,Infinity,Infinity,-Infinity,Infinity,-Infinity,Infinity]}\n')
  })

  it('saves a JSON column read from a file the same way, whichever spelling each row has', async () => {
    const path = join(dir, 'nan.json')
    writeFileSync(path, '{"a": {"x": nan, "y": [1, inf]}}\n{"a": {"x": -NaN}}\n{"a": {"x": NaN}}\n')
    const text = await saved(`select a from read_json(${quoted(path)}, columns={a:'JSON'})`)
    expect(text).toBe('{"a":{"x":NaN,"y":[1,Infinity]}}\n{"a":{"x":NaN}}\n{"a":{"x":NaN}}\n')
  })

  it('saves what DuckDB reads back as JSON in every row, and not as strings', async () => {
    const path = join(dir, 'saved.jsonl')
    writeFileSync(
      path,
      await saved(`select 1 id, '{"x":nan}'::json j union all select 2, '{"x":-inf}' union all select 3, '{"x":0.5}'`)
    )
    const back = await run(`select j->>'x' x, json_type(j) t from read_json(${quoted(path)}) order by id`)
    expect(rows(back)).toEqual([
      ['NaN', 'OBJECT'],
      ['-Infinity', 'OBJECT'],
      ['0.5', 'OBJECT']
    ])
  })

  it('saves what json_extract and -> take out of such JSON', async () => {
    const text = await saved(`select json_extract('{"a":-NaN}', '$.a') a, '{"x":inf}'::json->'x' b`)
    expect(text).toBe('{"a":NaN,"b":Infinity}\n')
  })

  it('shows and copies such a value as strict JSON, with the numbers in quotes', async () => {
    const events = await run(`select ['{"x":nan,"y":[1,inf]}'::json, '{"x":-NaN}'::json] a`)
    const [column] = columns(events)
    const value = rows(events)[0][0]
    expect(cellText(value, column.numbers)).toBe('[{"x":"NaN","y":[1,"Infinity"]},{"x":"NaN"}]')
    expect(JSON.parse(indentedJson(value, column.numbers))).toEqual([{ x: 'NaN', y: [1, 'Infinity'] }, { x: 'NaN' }])
  })

  it('makes strict JSON of a -NaN, which the value viewer reads as a tree', () => {
    expect(strictJson('{"x":-NaN}')).toBe('{"x":"NaN"}')
    expect(strictJson('[inf,-Inf,infinity]')).toBe('["Infinity","-Infinity","Infinity"]')
    expect(() => JSON.parse(strictJson('{"x":nan,"y":[1,inf]}'))).not.toThrow()
  })

  it('leaves null, negative numbers and such words in strings as they are', () => {
    expect(strictJson('[null,-1,-0.5,"nan","-inf",true]')).toBe('[null,-1,-0.5,"nan","-inf",true]')
    expect(cellText(['{"s":"inf", "n":null}'], { list: 'json' })).toBe('[{"s":"inf", "n":null}]')
  })

  it('still writes text that is not JSON as a string', () => {
    const column: ColumnInfo = { name: 'a', type: 'JSON', align: 'left', numbers: 'json' }
    // DuckDB refuses each of these as JSON too.
    for (const text of ['nana', 'infx', 'inf1', 'nan_', '+inf', '- nan', '--nan', 'information', 'infinit']) {
      expect(cellText([text], { list: 'json' })).toBe(JSON.stringify([text]))
      expect(exportRows('ndjson', [column], [[text]], 0, 1)).toBe(`{"a":${JSON.stringify(text)}}\n`)
    }
  })
})
