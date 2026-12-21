// What Save Results As writes as CSV and tab-separated text, read back by DuckDB as a file dropped
// on the window is; and a copied block with a NUL character in it.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { CellValue, ColumnInfo, RunEvent } from '../src/shared/protocol'
import { clipboardText, exportEnd, exportRows, exportStart, pasteText } from '../src/shared/results'

const BOM = '\uFEFF'
const FORMATS = ['csv', 'tsv'] as const

let session: EngineSession
let runCounter = 0
let dir: string

/** Runs `sql` and gives its columns and rows; it must not fail. */
async function run(sql: string): Promise<{ columns: ColumnInfo[]; rows: CellValue[][] }> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId: 'tab', runId: `run-${++runCounter}`, sql }, (event) => events.push(event))
  expect(events.filter((event) => event.type === 'message' && event.severity === 'error')).toEqual([])
  const start = events.find((event) => event.type === 'resultStart')
  return {
    columns: start && start.type === 'resultStart' ? start.columns : [],
    rows: events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
  }
}

/** The names and the values, as text, of the result of `sql`: a number may come back from a file as another type. */
async function shown(sql: string): Promise<{ names: string[]; rows: (string | null)[][] }> {
  const { columns, rows } = await run(sql)
  return {
    names: columns.map((column) => column.name),
    rows: rows.map((row) => row.map((value) => (value === null ? null : String(value))))
  }
}

/** The result of `sql` saved in `format` and read back with the query a dropped file gets. */
async function readBack(sql: string, format: 'csv' | 'tsv'): Promise<{ names: string[]; rows: (string | null)[][] }> {
  const { columns, rows } = await run(sql)
  const path = join(dir, `saved.${format}`)
  writeFileSync(path, exportStart(format, columns) + exportRows(format, columns, rows, 0, rows.length) + exportEnd(format))
  return shown(`SELECT * FROM system.main.read_csv('${path.replaceAll("'", "''")}') LIMIT 1000`)
}

const column = (name: string): ColumnInfo => ({ name, type: 'VARCHAR', align: 'left' })

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
})

afterAll(() => session.close())

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review13-'))
})

afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

describe('a saved file read back by DuckDB', () => {
  it.each([
    // The first column's name needs quotes, as that of any call with two arguments does.
    'select round(x / 3.0, 2), x from range(5) t(x)',
    "select concat(x, 'a'), 'é' as é from range(3) t(x)",
    'select x as "say ""hi""", x + 1 as b from range(3) t(x)',
    // It does not, and a later one does.
    'select x, round(x / 3.0, 2) from range(5) t(x)',
    // Values that start with #, which DuckDB can take for the start of a comment.
    "select * from (values ('red', '#ff0000'), ('green', '#00ff00'), ('# none', '#')) t(name, colour)",
    "select * from (values ('Ann', '#12'), ('Bob', '#13'), ('#3', '#14')) t(who, ticket)",
    "select * from (values ('#general', 'talk'), ('#random', 'see #general'), ('ops', '#1')) t(channel, topic)",
    // Names that do, first and later, and both kinds of trouble at once.
    `select * from (values ('red', '#ff0000'), ('# none', '#')) t("#", "#colour")`,
    `select * from (values ('red', '#ff0000'), ('# none', '#')) t("name", "#colour")`,
    `select * from (values ('red, or so', '#ff0000'), ('# none', '#')) t("#a, b", "c# ""d""")`,
    `select * from (values ('#1', 'x'), ('b', '#2'), ('#3', '#4')) t("round(a, 2)", "n")`
  ])('has the names and values of %s', async (sql) => {
    const saved = await shown(sql)
    for (const format of FORMATS) expect(await readBack(sql, format), format).toEqual(saved)
  })

  it('has the names and values of a CSV whose first name and values have a comma in them', async () => {
    const sql = `select 'a,b' as "x,y", 'c' as z from range(3)`
    expect(await readBack(sql, 'csv')).toEqual(await shown(sql))
  })
})

describe('the text of a saved file', () => {
  it('starts with the mark for Excel only when the first name is not in quotes', () => {
    expect(exportStart('csv', [column('é'), column('a,b')])).toBe(BOM + 'é,"a,b"\n')
    expect(exportStart('csv', [column('a,b'), column('é')])).toBe('"a,b",é\n')
    expect(exportStart('csv', [column('#'), column('é')])).toBe('"#",é\n')
    expect(exportStart('csv', [column('')])).toBe('""\n')
    expect(exportStart('tsv', [column('a\tb')])).toBe('"a\tb"\n')
  })

  it('has every name and value with a # in quotes, and no other for it', () => {
    const columns = [column('a'), column('b#')]
    for (const [format, delimiter] of [['csv', ','], ['tsv', '\t']] as const) {
      expect(exportStart(format, columns).replace(BOM, '')).toBe(`a${delimiter}"b#"\n`)
      expect(exportRows(format, columns, [['C#', 'plain'], [null, '#']], 0, 2)).toBe(
        `"C#"${delimiter}plain\n${delimiter}"#"\n`
      )
    }
  })
})

describe('a copied value with a NUL character in it', () => {
  // Windows ends the clipboard's text at the first NUL, so none may be in what is copied.
  const columns = [column('n\0me'), column('b')]
  const rows: CellValue[][] = [['a\0b', 'c'], ['d\0\0', 'e']]

  it('is copied whole, with a visible mark where the character was, and all that follows it', () => {
    const all = { top: 0, bottom: 1, left: 0, right: 1 }
    expect(clipboardText(columns, rows, all, false, '\r\n')).toBe('a␀b\tc\r\nd␀␀\te')
    expect(clipboardText(columns, rows, all, true, '\r\n')).toBe('n␀me\tb\r\na␀b\tc\r\nd␀␀\te')
    expect(clipboardText(columns, [], null, true, '\n')).toBe('n␀me\tb')
  })

  it('is so when it is the only cell copied', () => {
    expect(clipboardText(columns, rows, { top: 0, bottom: 0, left: 0, right: 0 }, false, '\n')).toBe('a␀b')
  })

  it('is so in text taken from elsewhere', () => {
    expect(pasteText('a\0b\0')).toBe('a␀b␀')
    expect(pasteText('nothing to mark')).toBe('nothing to mark')
  })
})
