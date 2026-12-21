import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { complete } from '../src/shared/completion'
import type { CompletionContext, CompletionItem } from '../src/shared/completion'
import type { CellValue, ColumnInfo, RunEvent } from '../src/shared/protocol'
import { cellText, clipboardText, exportRows, indentedJson } from '../src/shared/results'

let session: EngineSession
let context: CompletionContext
let runCounter = 0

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

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
  await run('create table orders(id integer, total integer); create table customers(cid integer, name varchar)')
  context = {
    catalog: await session.catalog(),
    database: 'memory',
    vocabulary: await session.vocabulary()
  }
})

afterAll(() => session.close())

/** Completes at the `|` in `sql`. */
function at(sql: string): CompletionItem[] {
  const offset = sql.indexOf('|')
  return complete(sql.replace('|', ''), offset, context).items
}

const labels = (sql: string, kind?: CompletionItem['kind']): string[] =>
  at(sql)
    .filter((item) => kind === undefined || item.kind === kind)
    .map((item) => item.label)

describe('the UPDATE of ON CONFLICT DO UPDATE and of MERGE', () => {
  const conflict = 'insert into orders values (1, 2) on conflict do update '
  const merge = 'merge into orders o using customers c on o.id = c.cid when matched then update '

  it('offers SET right after it, not a list of tables to update', () => {
    for (const start of [conflict, merge]) {
      expect(labels(start + '|', 'keyword')).toContain('SET')
      expect(labels(start + '|', 'column')).toContain('total')
    }
  })

  it('takes neither SET for a table nor the column being set for its alias', () => {
    for (const start of [conflict, merge]) {
      expect(labels(start + 'set total = |', 'alias')).not.toContain('total')
    }
    // The aliases the MERGE does name are still known.
    expect(labels(merge + 'set total = c.|', 'column')).toEqual(['cid', 'name'])
  })

  it('still reads the table of an UPDATE statement', () => {
    expect(labels('update |', 'table')).toContain('orders')
    expect(labels('update orders o set total = o.|', 'column')).toEqual(['id', 'total'])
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
    const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review9-'))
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
