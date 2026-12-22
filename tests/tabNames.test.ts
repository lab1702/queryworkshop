// What query windows are called: the folder that tells two of one name apart, the line of SQL the list of them shows,
// the name Save As suggests, and where a tab that is dragged goes.
import { describe, expect, it } from 'vitest'
import { gapAt, movedTo } from '../src/renderer/src/tabDrag'
import { firstSqlLine, tellingFolders } from '../src/renderer/src/tabNames'
import { fileKind, nameWithoutKind, otherWayToRead, previewName, previewScript, scriptFileName, whyNotRead } from '../src/shared/files'

const on = (id: string, path: string) => ({ id, title: path.replace(/^.*[\\/]/, ''), file: { path, encoding: 'utf8' as const } })
const folders = (...tabs: Parameters<typeof tellingFolders>[0]): Record<string, string> => Object.fromEntries(tellingFolders(tabs))

describe('the folder after the name of a query window', () => {
  it('is there only where two have the same name', () => {
    expect(folders(on('a', 'C:\\x\\report.sql'), on('b', 'C:\\y\\report.sql'), on('c', 'C:\\y\\other.sql'))).toEqual({ a: 'x', b: 'y' })
  })

  it('goes as far up as it takes to tell them apart', () => {
    expect(folders(on('a', '/work/north/sql/report.sql'), on('b', '/work/south/sql/report.sql'), on('c', '/old/report.sql'))).toEqual({
      a: 'north/sql',
      b: 'south/sql',
      c: 'old'
    })
    // One folder can be the end of the other, and there can be none.
    expect(folders(on('a', '/a/b/r.sql'), on('b', '/b/r.sql'), on('c', '/r.sql'))).toEqual({ a: 'a/b', b: 'b', c: '/' })
    expect(folders(on('a', 'C:\\r.sql'), on('b', 'D:\\r.sql'))).toEqual({ a: 'C:', b: 'D:' })
  })

  it('goes by the data file a window shows, and is not there for one that has no file at all', () => {
    const preview = (id: string, previewOf?: string) => ({ id, title: 'orders.csv', file: null, previewOf })
    expect(folders(preview('a', '/x/orders.csv'), preview('b', '/y/orders.csv'), preview('c'))).toEqual({ a: 'x', b: 'y' })
    // The same file twice: no folder tells those apart, and that they have numbers does.
    expect(folders(preview('a', '/x/orders.csv'), preview('b', '/x/orders.csv'))).toEqual({ a: 'x', b: 'x' })
  })
})

describe('the line of SQL the list of queries shows', () => {
  it('is the first that is not blank and no comment', () => {
    expect(firstSqlLine('\n  -- orders\r\n/* a /* b */ c\n*/ select 1\nfrom t')).toBe('select 1')
    expect(firstSqlLine('  select 2 -- two')).toBe('select 2 -- two')
  })

  it('is the first comment when there is nothing else, and nothing for an empty window', () => {
    expect(firstSqlLine('\n-- to do\n-- later')).toBe('-- to do')
    expect(firstSqlLine('/* never\nclosed')).toBe('/* never')
    expect(firstSqlLine(' \n\t')).toBe('')
  })

  it('is no longer than a list has use for', () => {
    expect(firstSqlLine(`select ${'x'.repeat(100_000)}`).length).toBe(200)
  })
})

describe('the name Save As suggests', () => {
  it('is always that of a script, also for a window named after a data file', () => {
    expect(scriptFileName('SQLQuery1.sql')).toBe('SQLQuery1.sql')
    expect(scriptFileName('orders.csv')).toBe('orders.sql')
    expect(scriptFileName('orders.csv.gz')).toBe('orders.sql')
    // What tells it from another stays, and is no part of the extension.
    expect(scriptFileName('orders.csv (2)')).toBe('orders (2).sql')
    expect(scriptFileName('orders.csv.gz (12)')).toBe('orders (12).sql')
    expect(scriptFileName('orders.csv and 2 more (3)')).toBe('orders and 2 more (3).sql')
    expect(scriptFileName('version 1.2 (2)')).toBe('version 1.2 (2).sql')
    expect(scriptFileName('monthly load')).toBe('monthly load.sql')
    for (const title of ['shop.duckdb', 'a.parquet', 'x']) expect(fileKind(scriptFileName(title))).toBe('sql')
  })

  it('leads to no other folder', () => {
    expect(scriptFileName('C:\\Windows\\a/b?')).toBe('C__Windows_a_b_.sql')
  })
})

describe('the preview of data files', () => {
  it('is called after the first of them, and is known for its file when that is the only one', () => {
    expect(previewName(['/x/orders.csv'])).toEqual({ title: 'orders.csv', previewOf: '/x/orders.csv' })
    expect(previewName(['/x/a.sql', '/x/orders.csv', '/x/b.json', '/x/c.txt'])).toEqual({ title: 'orders.csv and 2 more' })
  })

  it('quotes the name of the table only where SQL needs it', () => {
    const table = (path: string): string | undefined => /CREATE TABLE (.*) AS/.exec(previewScript([path], new Set(['order'])))?.[1]
    expect(table('/x/orders.csv.gz')).toBe('orders')
    expect(table('/x/Order.json')).toBe('"Order"')
    expect(table('/x/sales 2026.parquet')).toBe('"sales 2026"')
    expect(nameWithoutKind('/x/a.b.tsv')).toBe('a.b')
  })
})

it('a file of another kind gets a statement to try, by its name', () => {
  expect(otherWayToRead("/x/it's.log")).toBe("SELECT * FROM read_csv('/x/it''s.log');")
  expect(otherWayToRead('C:\\x\\Book.XLSX')).toBe("SELECT * FROM read_xlsx('C:\\x\\Book.XLSX');")
  expect(otherWayToRead('/x/shop.sqlite')).toBe("ATTACH '/x/shop.sqlite' (TYPE sqlite);")
})

it('a workbook that DuckDB cannot read gets no statement, but what to save it as', () => {
  expect([otherWayToRead('/x/old.xls'), whyNotRead('/x/old.xls')]).toEqual([null, 'Excel 97-2003 workbooks cannot be read. Save it as .xlsx or .csv.'])
  expect([otherWayToRead('/x/Sheet.ODS'), whyNotRead('/x/Sheet.ODS')]).toEqual([null, 'Workbooks of this kind cannot be read. Save it as .xlsx or .csv.'])
  expect(whyNotRead('/x/book.xlsx')).toBeNull()
})

describe('a tab that is dragged', () => {
  const boxes = [0, 100, 200].map((left) => ({ left, right: left + 100 }))

  it('goes before the first tab whose middle the pointer has not passed', () => {
    expect([-5, 49, 51, 149, 260, 900].map((x) => gapAt(boxes, x))).toEqual([0, 0, 1, 1, 3, 3])
  })

  it('has the place it is let go at, and is not moved to either side of itself', () => {
    expect([0, 1, 2, 3].map((gap) => movedTo(1, gap))).toEqual([0, null, null, 2])
  })
})
