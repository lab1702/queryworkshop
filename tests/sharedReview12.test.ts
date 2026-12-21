// JSON with a number that is not finite spelled in one of the other ways DuckDB reads: nan, inf,
// Inf, -inf, -NaN, infinity. Each is saved, shown and copied as the NaN, Infinity or -Infinity
// that DuckDB's own spelling of it would be, and not as a string.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { CellValue, ColumnInfo, RunEvent } from '../src/shared/protocol'
import { cellText, exportRows, indentedJson, strictJson } from '../src/shared/results'

let session: EngineSession
let runCounter = 0
let dir: string

async function run(sql: string): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId: 'tab', runId: `run-${++runCounter}`, sql }, (event) => events.push(event))
  return events
}

const rows = (events: RunEvent[]): CellValue[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
const columns = (events: RunEvent[]): ColumnInfo[] => {
  const start = events.find((event) => event.type === 'resultStart')
  return start && start.type === 'resultStart' ? start.columns : []
}

/** The result of `sql`, saved as line-delimited JSON. */
async function saved(sql: string): Promise<string> {
  const events = await run(sql)
  const result = rows(events)
  expect(result.length).toBeGreaterThan(0)
  return exportRows('ndjson', columns(events), result, 0, result.length)
}

const quoted = (path: string): string => `'${path.replaceAll("'", "''")}'`

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
})

afterAll(() => session.close())

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review12-'))
})

afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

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
