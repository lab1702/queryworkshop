import { describe, expect, it } from 'vitest'
import type { CellValue, ColumnInfo } from '../src/shared/protocol'
import {
  cellText,
  clipboardText,
  exportEnd,
  exportRows,
  exportStart,
  formatOf,
  isNested,
  uniqueNames
} from '../src/shared/results'
import type { TextFormat } from '../src/shared/results'

const column = (name: string, numeric = false): ColumnInfo => ({
  name,
  type: numeric ? 'BIGINT' : 'VARCHAR',
  align: numeric ? 'right' : 'left',
  numbers: numeric ? 'number' : undefined
})

const BOM = '\uFEFF'

const columns = [column('id', true), column('name'), column('tags')]
const rows: CellValue[][] = [
  [1, 'ann', ['a', 'b']],
  [2, null, { k: 1 }],
  [3, 'tab\there', []]
]

const file = (format: TextFormat, cols: ColumnInfo[], data: CellValue[][]): string =>
  exportStart(format, cols) + exportRows(format, cols, data, 0, data.length) + exportEnd(format)

describe('cellText', () => {
  it('writes each kind of value in full', () => {
    expect(cellText(null)).toBe('NULL')
    expect(cellText('x')).toBe('x')
    expect(cellText(1.5)).toBe('1.5')
    expect(cellText(true)).toBe('true')
    expect(cellText({ a: [1, null] })).toBe('{"a":[1,null]}')
    expect(isNested([])).toBe(true)
    expect(isNested(null)).toBe(false)
    expect(isNested('{}')).toBe(false)
  })
})

describe('clipboardText', () => {
  it('copies one cell exactly as it is', () => {
    expect(clipboardText(columns, rows, { top: 2, bottom: 2, left: 1, right: 1 }, false, '\n')).toBe('tab\there')
    expect(clipboardText(columns, rows, { top: 1, bottom: 1, left: 1, right: 1 }, false, '\n')).toBe('NULL')
  })

  it('copies a block as tab-separated lines', () => {
    expect(clipboardText(columns, rows, { top: 0, bottom: 1, left: 0, right: 2 }, false, '\r\n')).toBe(
      '1\tann\t["a","b"]\r\n2\tNULL\t{"k":1}'
    )
  })

  it('puts the column names first when asked', () => {
    expect(clipboardText(columns, rows, { top: 0, bottom: 0, left: 1, right: 2 }, true, '\n')).toBe(
      'name\ttags\nann\t["a","b"]'
    )
    expect(clipboardText(columns, rows, { top: 0, bottom: 0, left: 1, right: 1 }, true, '\n')).toBe('name\nann')
  })

  it('quotes a value that would break the layout, in a block only', () => {
    const data: CellValue[][] = [['a\tb', 'line1\nline2', '"quoted"', 'say "hi"']]
    const cols = [column('a'), column('b'), column('c'), column('d')]
    expect(clipboardText(cols, data, { top: 0, bottom: 0, left: 0, right: 3 }, false, '\n')).toBe(
      '"a\tb"\t"line1\nline2"\t"""quoted"""\tsay "hi"'
    )
  })

  it('copies only the column names of a result with no rows', () => {
    expect(clipboardText(columns, [], null, true, '\n')).toBe('id\tname\ttags')
  })

  it('stops at the last row there is', () => {
    expect(clipboardText(columns, rows, { top: 2, bottom: 99, left: 0, right: 0 }, false, '\n')).toBe('3')
    expect(clipboardText(columns, rows, { top: 1, bottom: 99, left: 0, right: 0 }, false, '\n')).toBe('2\n3')
  })
})

describe('export', () => {
  it('picks the format from the file name', () => {
    expect(formatOf('C:\\out\\a.CSV')).toBe('csv')
    expect(formatOf('/tmp/a.json')).toBe('json')
    expect(formatOf('a.tsv')).toBe('tsv')
    expect(formatOf('a.txt')).toBe('tsv')
    expect(formatOf('C:\\out\\a.Parquet')).toBe('parquet')
    expect(formatOf('/some.dir/noextension')).toBe('csv')
    expect(formatOf('a.xlsx')).toBe('csv')
  })

  it('writes CSV with NULL as nothing and an empty string in quotes', () => {
    const data: CellValue[][] = [
      [1, 'ann', null],
      [2, '', 'a,b'],
      [3, 'say "hi"', 'two\nlines']
    ]
    expect(file('csv', columns, data)).toBe(BOM + 'id,name,tags\n1,ann,\n2,"",\"a,b\"\n3,"say ""hi""","two\nlines"\n')
  })

  it('writes nested values as JSON text in CSV', () => {
    expect(file('csv', columns, rows.slice(0, 1))).toBe(BOM + 'id,name,tags\n1,ann,"[""a"",""b""]"\n')
  })

  it('quotes column names that need it', () => {
    expect(exportStart('csv', [column('a,b'), column('')])).toBe(BOM + '"a,b",""\n')
  })

  it('writes tab-separated text', () => {
    expect(file('tsv', columns, rows)).toBe('id\tname\ttags\n1\tann\t"[""a"",""b""]"\n2\t\t"{""k"":1}"\n3\t"tab\there"\t[]\n')
  })

  it('writes JSON as an array of objects, one row per line', () => {
    expect(file('json', columns, rows.slice(0, 2))).toBe(
      '[\n{"id":1,"name":"ann","tags":["a","b"]},\n{"id":2,"name":null,"tags":{"k":1}}\n]\n'
    )
    expect(JSON.parse(file('json', columns, rows))).toHaveLength(3)
  })

  it('writes the same JSON whether rows are written at once or in pieces', () => {
    const pieces = exportStart('json', columns) + exportRows('json', columns, rows, 0, 2) + exportRows('json', columns, rows, 2, 3) + exportEnd('json')
    expect(pieces).toBe(file('json', columns, rows))
  })

  it('writes an empty result as an empty array', () => {
    expect(JSON.parse(file('json', columns, []))).toEqual([])
    expect(file('csv', columns, [])).toBe(BOM + 'id,name,tags\n')
  })

  it('writes big numbers that arrive as text as JSON numbers, in number columns only', () => {
    const cols = [column('big', true), column('text'), column('odd', true)]
    const data: CellValue[][] = [['12345678901234567890', '42', 'NaN'], ['-1.50', '007', '1e5']]
    expect(file('json', cols, data)).toBe(
      '[\n{"big":12345678901234567890,"text":"42","odd":"NaN"},\n{"big":-1.50,"text":"007","odd":1e5}\n]\n'
    )
  })

  it('starts CSV, and only CSV, with the mark that tells Excel it is UTF-8', () => {
    expect(exportStart('csv', columns).startsWith(BOM)).toBe(true)
    expect(exportStart('tsv', columns).startsWith(BOM)).toBe(false)
    expect(exportStart('json', columns)).toBe('[')
  })

  it('writes numbers inside lists, structs and maps as numbers too', () => {
    const cols: ColumnInfo[] = [
      { name: 'l', type: 'BIGINT[]', align: 'left', numbers: { list: 'number' } },
      { name: 's', type: 'STRUCT', align: 'left', numbers: { struct: { n: 'number', deep: { list: { struct: { d: 'number' } } } } } },
      { name: 'm', type: 'MAP', align: 'left', numbers: { map: { key: 'number', value: 'number' } } },
      { name: 'plain', type: 'VARCHAR[]', align: 'left' }
    ]
    const data: CellValue[][] = [
      [
        ['1', null, '12345678901234567890'],
        { n: '7', text: '8', deep: [{ d: '1.50' }, null] },
        [{ key: '1', value: '2.50' }],
        ['1', '2']
      ],
      [null, null, null, null]
    ]
    expect(file('json', cols, data)).toBe(
      '[\n{"l":[1,null,12345678901234567890],"s":{"n":7,"text":"8","deep":[{"d":1.50},null]},"m":[{"key":1,"value":2.50}],"plain":["1","2"]},\n' +
        '{"l":null,"s":null,"m":null,"plain":null}\n]\n'
    )
  })

  it('writes a JSON column as the JSON it holds', () => {
    const cols: ColumnInfo[] = [{ name: 'doc', type: 'JSON', align: 'left' }, column('text')]
    const data: CellValue[][] = [
      ['{"a": 12345678901234567890}', '{"a": 1}'],
      ['[1,\n2]', 'x'],
      ['not json', 'y'],
      [null, null]
    ]
    const text = file('json', cols, data)
    expect(text).toBe(
      '[\n{"doc":{"a": 12345678901234567890},"text":"{\\"a\\": 1}"},\n{"doc":[1,2],"text":"x"},\n{"doc":"not json","text":"y"},\n{"doc":null,"text":null}\n]\n'
    )
    expect(text.split('\n')).toHaveLength(7)
  })

  it('gives columns with the same name different keys', () => {
    expect(uniqueNames([column('a'), column('a'), column('a_1'), column('a')])).toEqual(['a', 'a_2', 'a_1', 'a_3'])
    const cols = [column('a'), column('a')]
    expect(JSON.parse(file('json', cols, [['x', 'y']]))).toEqual([{ a: 'x', a_1: 'y' }])
  })
})
