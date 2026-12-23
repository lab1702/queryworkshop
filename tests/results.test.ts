import { describe, expect, it } from 'vitest'
import type { CellValue, ColumnInfo } from '../src/shared/protocol'
import {
  cellText,
  clipboardText,
  exportEnd,
  exportRows,
  exportStart,
  formatOf,
  indentedJson,
  isNested,
  parquetNotice,
  pasteText,
  savedNotice,
  uniqueNames
} from '../src/shared/results'
import type { TextFormat } from '../src/shared/results'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'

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

describe('negative zero', () => {
  // As DuckDB writes it, and reads it back: `-0` alone it would take for the whole number 0.
  it('keeps its sign as text, also inside a list or struct', () => {
    expect(cellText(-0)).toBe('-0.0')
    expect(cellText(0)).toBe('0')
    expect(cellText([-0, 0, { z: -0, t: '-0' }])).toBe('[-0.0,0,{"z":-0.0,"t":"-0"}]')
    expect(JSON.parse(cellText([-0, { z: [-0] }]))).toEqual([-0, { z: [-0] }])
    // Anything without one is written as before.
    const plain: CellValue = { a: [1, null, 'x"y', true], '1': { b: 1e21 } }
    expect(cellText(plain)).toBe(JSON.stringify(plain))
  })

  it('keeps its sign on the clipboard', () => {
    const cols = [column('z', true), column('l')]
    const data: CellValue[][] = [[-0, [-0]]]
    expect(clipboardText(cols, data, { top: 0, bottom: 0, left: 0, right: 0 }, false, '\n')).toBe('-0.0')
    expect(clipboardText(cols, data, { top: 0, bottom: 0, left: 0, right: 1 }, false, '\n')).toBe('-0.0\t[-0.0]')
  })

  it('keeps its sign in every file format', () => {
    const cols: ColumnInfo[] = [
      column('z', true),
      { name: 'l', type: 'DOUBLE[]', align: 'left', numbers: { list: 'number' } },
      { name: 's', type: 'STRUCT', align: 'left', numbers: { struct: { n: 'number' } } },
      { name: 'm', type: 'MAP', align: 'left', numbers: { map: { value: 'number' } } },
      { name: 'u', type: 'UNION', align: 'left', numbers: { union: { n: 'number' } } },
      column('v')
    ]
    const data: CellValue[][] = [[-0, [-0, 0], { n: -0, o: [-0] }, [{ key: 'k', value: -0 }, -0], { tag: 'n', value: -0 }, { deep: [-0] }]]
    expect(exportRows('csv', cols, data, 0, 1)).toBe(
      '-0.0,"[-0.0,0]","{""n"":-0.0,""o"":[-0.0]}","[{""key"":""k"",""value"":-0.0},-0.0]","{""tag"":""n"",""value"":-0.0}","{""deep"":[-0.0]}"\n'
    )
    expect(exportRows('tsv', cols.slice(0, 2), data, 0, 1)).toBe('-0.0\t[-0.0,0]\n')
    const json = exportRows('ndjson', cols, data, 0, 1)
    expect(json).toBe(
      '{"z":-0.0,"l":[-0.0,0],"s":{"n":-0.0,"o":[-0.0]},"m":[{"key":"k","value":-0.0},-0.0],"u":{"tag":"n","value":-0.0},"v":{"deep":[-0.0]}}\n'
    )
    expect(Object.is(JSON.parse(json).z, -0)).toBe(true)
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

describe('export', () => {
  it('picks the format from the file name', () => {
    expect(formatOf('C:\\out\\a.CSV')).toBe('csv')
    expect(formatOf('/tmp/a.json')).toBe('json')
    expect(formatOf('a.tsv')).toBe('tsv')
    expect(formatOf('a.txt')).toBe('tsv')
    expect(formatOf('a.tab')).toBe('tsv')
    expect(formatOf('C:\\out\\a.Parquet')).toBe('parquet')
    expect(formatOf('/some.dir/noextension')).toBe('csv')
    expect(formatOf('a.dat')).toBe('csv')
    expect(formatOf('a.jsonl')).toBe('ndjson')
    expect(formatOf('C:\\out\\a.NDJSON')).toBe('ndjson')
  })

  it('writes CSV with NULL as nothing and an empty string in quotes', () => {
    const data: CellValue[][] = [
      [1, 'ann', null],
      [2, '', 'a,b'],
      [3, 'say "hi"', 'two\nlines']
    ]
    expect(file('csv', columns, data)).toBe(BOM + 'id,name,tags\n1,ann,\n2,"","a,b"\n3,"say ""hi""","two\nlines"\n')
  })

  it('writes nested values as JSON text in CSV', () => {
    expect(file('csv', columns, rows.slice(0, 1))).toBe(BOM + 'id,name,tags\n1,ann,"[""a"",""b""]"\n')
  })

  it('quotes column names that need it', () => {
    // Without the mark, as DuckDB does not read a name in quotes that comes right after it.
    expect(exportStart('csv', [column('a,b'), column('')])).toBe('"a,b",""\n')
    expect(exportStart('csv', [column('a'), column('a,b'), column('')])).toBe(BOM + 'a,"a,b",""\n')
  })

  it('writes tab-separated text', () => {
    expect(file('tsv', columns, rows)).toBe(BOM + 'id\tname\ttags\n1\tann\t"[""a"",""b""]"\n2\t\t"{""k"":1}"\n3\t"tab\there"\t[]\n')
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

  it('writes newline-delimited JSON as one object per line and nothing else', () => {
    expect(file('ndjson', columns, rows.slice(0, 2))).toBe('{"id":1,"name":"ann","tags":["a","b"]}\n{"id":2,"name":null,"tags":{"k":1}}\n')
    const pieces = exportStart('ndjson', columns) + exportRows('ndjson', columns, rows, 0, 2) + exportRows('ndjson', columns, rows, 2, 3) + exportEnd('ndjson')
    expect(pieces).toBe(file('ndjson', columns, rows))
    expect(pieces.trimEnd().split('\n').map((line) => JSON.parse(line) as unknown)).toHaveLength(3)
    expect(file('ndjson', columns, [])).toBe('')
  })

  it('writes an empty result as an empty array', () => {
    expect(JSON.parse(file('json', columns, []))).toEqual([])
    expect(file('csv', columns, [])).toBe(BOM + 'id,name,tags\n')
  })

  it('writes big numbers that arrive as text as JSON numbers, in number columns only', () => {
    const cols = [column('big', true), column('text'), column('odd', true)]
    const data: CellValue[][] = [['12345678901234567890', '42', 'none'], ['-1.50', '007', '1e5']]
    expect(file('json', cols, data)).toBe(
      '[\n{"big":12345678901234567890,"text":"42","odd":"none"},\n{"big":-1.50,"text":"007","odd":1e5}\n]\n'
    )
  })

  it('starts CSV and tab-separated text, and nothing else, with the mark that tells Excel it is UTF-8', () => {
    expect(exportStart('csv', columns).startsWith(BOM)).toBe(true)
    expect(exportStart('tsv', columns).startsWith(BOM)).toBe(true)
    expect(exportStart('json', columns)).toBe('[')
    expect(exportStart('ndjson', columns)).toBe('')
  })

  it('writes the number a union holds as a number, going by which member it is', () => {
    const cols: ColumnInfo[] = [
      { name: 'u', type: 'UNION', align: 'left', numbers: { union: { n: 'number', l: { list: 'number' } } } }
    ]
    const data: CellValue[][] = [
      [{ tag: 'n', value: '12345678901234567890' }],
      [{ tag: 't', value: '7' }],
      [{ tag: 'l', value: ['1.5', null] }],
      [{ tag: 'n', value: null }],
      [null]
    ]
    expect(file('ndjson', cols, data)).toBe(
      '{"u":{"tag":"n","value":12345678901234567890}}\n{"u":{"tag":"t","value":"7"}}\n' +
        '{"u":{"tag":"l","value":[1.5,null]}}\n{"u":{"tag":"n","value":null}}\n{"u":null}\n'
    )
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

  it('writes the numbers of an unnamed struct as numbers, going by their place in it', () => {
    // A row(...) arrives as a list of its fields, which have no names to go by.
    const cols: ColumnInfo[] = [
      { name: 'tup', type: 'TUPLE', align: 'left', numbers: { struct: { 0: 'number', 2: { list: 'number' } } } },
      { name: 'lt', type: 'TUPLE[]', align: 'left', numbers: { list: { struct: { 0: 'number' } } } }
    ]
    const data: CellValue[][] = [[['1', '2', ['12345678901234567890'], '4'], [['1.50'], null]], [null, null]]
    expect(file('ndjson', cols, data)).toBe(
      '{"tup":[1,"2",[12345678901234567890],"4"],"lt":[[1.50],null]}\n{"tup":null,"lt":null}\n'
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

  it('takes the line breaks out of a JSON column value without touching its numbers', () => {
    const cols: ColumnInfo[] = [{ name: 'doc', type: 'JSON', align: 'left' }]
    const doc = (value: string): string => file('json', cols, [[value]])
    expect(doc('{\n  "id": 12345678901234567890,\n  "x": 1.10\n}')).toBe('[\n{"doc":{"id": 12345678901234567890,"x": 1.10}}\n]\n')
    expect(doc('{\r\n\t"id": 12345678901234567890,\r\n\t"x": 1.10\r\n}\r\n')).toBe(
      '[\n{"doc":{"id": 12345678901234567890,"x": 1.10}}\n]\n'
    )
    expect(doc('{"a": 1e999, "b":\n2}')).toBe('[\n{"doc":{"a": 1e999, "b":2}}\n]\n')
  })

  it('leaves the strings of a multi-line JSON column value as they are', () => {
    const cols: ColumnInfo[] = [{ name: 'doc', type: 'JSON', align: 'left' }]
    const value = '{\n  "say \\"hi\\"": "two\\nlines,  \\\\",\n  "next": "a\\r\\n  b"\n}'
    const text = file('json', cols, [[value]])
    expect(text).toBe('[\n{"doc":{"say \\"hi\\"": "two\\nlines,  \\\\","next": "a\\r\\n  b"}}\n]\n')
    expect(JSON.parse(text)).toEqual([{ doc: JSON.parse(value) }])
  })

  it('writes a JSON column value with a very long string in it as the JSON it holds', () => {
    const cols: ColumnInfo[] = [{ name: 'doc', type: 'JSON', align: 'left' }]
    // Longer than a pattern can match as one string.
    const long = 'a\\"'.repeat(5_000_000)
    expect(file('json', cols, [[`{"s":"${long}"}`]])).toBe(`[\n{"doc":{"s":"${long}"}}\n]\n`)
    expect(file('json', cols, [[`{\r\n  "s": "${long}",\n  "n": 1.10\n}\n`]])).toBe(`[\n{"doc":{"s": "${long}","n": 1.10}}\n]\n`)
  })

  it('writes a JSON column value that is not JSON as a string, line breaks and all', () => {
    const cols: ColumnInfo[] = [{ name: 'doc', type: 'JSON', align: 'left' }]
    expect(file('json', cols, [['{"a": 1,\r\n oops}']])).toBe('[\n{"doc":"{\\"a\\": 1,\\r\\n oops}"}\n]\n')
  })

  it('gives columns with the same name different keys', () => {
    expect(uniqueNames([column('a'), column('a'), column('a_1'), column('a')])).toEqual(['a', 'a_2', 'a_1', 'a_3'])
    const cols = [column('a'), column('a')]
    expect(JSON.parse(file('json', cols, [['x', 'y']]))).toEqual([{ a: 'x', a_1: 'y' }])
  })
})

describe('savedNotice', () => {
  it('says how many rows went where', () => {
    expect(savedNotice(1, 'out.csv')).toBe('Saved 1 row to out.csv.')
    expect(savedNotice(12345, 'out.csv')).toBe('Saved 12,345 rows to out.csv.')
  })

  it('says so when the result was cut off at the row limit', () => {
    expect(savedNotice(200000, 'out.csv', 'truncated')).toBe(
      'Saved the first 200,000 rows to out.csv. The result was cut off there, so the file is not all of it.'
    )
  })

  it('says so when the query was stopped while its rows were arriving', () => {
    expect(savedNotice(2048, 'out.csv', 'partial')).toBe(
      'Saved the 2,048 rows that had arrived to out.csv. The query was stopped before the rest came, so the file is not all of its result.'
    )
  })
})

describe('the notice of one result of several', () => {
  it('names it, with whatever else there is to say', () => {
    const which = 'result 2 of 3'
    expect(savedNotice(7, 'out.csv', undefined, which)).toBe('Saved result 2 of 3 (7 rows) to out.csv.')
    expect(savedNotice(7, 'out.csv', 'truncated', which)).toMatch(/^Saved the first 7 rows of result 2 of 3 to out\.csv\. /)
    expect(savedNotice(7, 'out.csv', 'partial', which)).toMatch(/^Saved the 7 rows of result 2 of 3 that had arrived to out\.csv\. /)
    expect(parquetNotice({ rows: 7, cancelled: false }, 'out.parquet', which)).toBe('Ran the query again and saved result 2 of 3 (7 rows) to out.parquet.')
    expect(parquetNotice({ rows: 0, cancelled: true }, 'out.parquet', which)).toBe('Saving result 2 of 3 was cancelled.')
  })
})

describe('parquetNotice', () => {
  it('says how many rows went where, or that it was cancelled', () => {
    expect(parquetNotice({ rows: 1, cancelled: false }, 'out.parquet')).toBe('Ran the query again and saved 1 row to out.parquet.')
    expect(parquetNotice({ rows: 0, cancelled: true }, 'out.parquet')).toBe('Saving the results was cancelled.')
  })

  it('says which columns the file holds as another type than the result had', () => {
    const retyped = [
      { column: 's', from: 'HUGEINT', to: 'DECIMAL(38,0)' },
      { column: 'e', from: "ENUM('a', 'b')", to: 'VARCHAR' }
    ]
    expect(parquetNotice({ rows: 1234, cancelled: false, retyped }, 'out.parquet')).toBe(
      "Ran the query again and saved 1,234 rows to out.parquet. Saved as another type, which Parquet lacks: s HUGEINT as DECIMAL(38,0), e ENUM('a', 'b') as VARCHAR."
    )
    expect(parquetNotice({ rows: 2, cancelled: false, retyped: [] }, 'out.parquet')).toBe('Ran the query again and saved 2 rows to out.parquet.')
  })
})

describe('indentedJson', () => {
  it('writes what JSON.stringify does with two spaces, but keeps the sign of a negative zero', () => {
    const plain: CellValue = { a: [1, 'two', null], b: { c: true }, d: [], e: {} }
    expect(indentedJson(plain)).toBe(JSON.stringify(plain, null, 2))
    const signed: CellValue = { a: [1, -0, { z: -0, list: [0, 'x\ny'] }], b: -0, d: [], e: {} }
    expect(indentedJson(signed)).toBe(
      JSON.stringify({ a: [1, 'Z', { z: 'Z', list: [0, 'x\ny'] }], b: 'Z', d: [], e: {} }, null, 2).replaceAll('"Z"', '-0.0')
    )
  })
})

describe('numbers and JSON inside nested values', () => {
  const bigList: ColumnInfo = { name: 'a', type: 'BIGINT[]', align: 'left', numbers: { list: 'number' } }
  const textList: ColumnInfo = { name: 'c', type: 'VARCHAR[]', align: 'left' }
  const decimals: ColumnInfo = { name: 'd', type: 'STRUCT(p DECIMAL(5,2))', align: 'left', numbers: { struct: { p: 'number' } } }
  const data: CellValue[][] = [[['1', '2'], ['1', '2'], { p: '1.50' }]]

  it('shows them as numbers, so a BIGINT list does not look like a VARCHAR list', () => {
    expect(cellText(['1', '2'], bigList.numbers)).toBe('[1,2]')
    expect(cellText(['1', '2'])).toBe('["1","2"]')
    expect(cellText({ p: '1.50' }, decimals.numbers)).toBe('{"p":1.50}')
    expect(cellText([{ key: '1', value: 'x' }], { map: { key: 'number' } })).toBe('[{"key":1,"value":"x"}]')
    expect(cellText({ tag: 'n', value: '7' }, { union: { n: 'number' } })).toBe('{"tag":"n","value":7}')
    // Only what is a number: text that is not one stays a string.
    expect(cellText(['none', '3'], { list: 'number' })).toBe('["none",3]')
    // A value at the top is shown as itself.
    expect(cellText('12345678901234567890', 'number')).toBe('12345678901234567890')
  })

  it('copies them as numbers', () => {
    const cols = [bigList, textList, decimals]
    expect(clipboardText(cols, data, { top: 0, bottom: 0, left: 0, right: 2 }, false, '\n')).toBe('[1,2]\t["1","2"]\t{"p":1.50}')
    expect(clipboardText(cols, data, { top: 0, bottom: 0, left: 0, right: 0 }, false, '\n')).toBe('[1,2]')
  })

  it('writes them as numbers in CSV and TSV, as in JSON', () => {
    const cols = [bigList, textList, decimals]
    expect(exportRows('csv', cols, data, 0, 1)).toBe('"[1,2]","[""1"",""2""]","{""p"":1.50}"\n')
    expect(exportRows('tsv', cols, data, 0, 1)).toBe('[1,2]\t"[""1"",""2""]"\t"{""p"":1.50}"\n')
    expect(exportRows('ndjson', cols, data, 0, 1)).toBe('{"a":[1,2],"c":["1","2"],"d":{"p":1.50}}\n')
  })

  it('writes them as numbers over several lines too', () => {
    const value: CellValue = { p: '1.50', l: ['1', -0], e: [] }
    const shape = { struct: { p: 'number', l: { list: 'number' } } } as const
    expect(indentedJson(value, shape)).toBe('{\n  "p": 1.50,\n  "l": [\n    1,\n    -0.0\n  ],\n  "e": []\n}')
    expect(indentedJson({ p: '1.50' })).toBe(JSON.stringify({ p: '1.50' }, null, 2))
  })

  it('writes JSON inside a list or struct as the JSON it holds, as for a JSON column', () => {
    const cols: ColumnInfo[] = [
      { name: 'j', type: 'JSON', align: 'left', numbers: 'json' },
      { name: 'l', type: 'VARCHAR[]', align: 'left', numbers: { list: 'json' } },
      { name: 's', type: 'STRUCT(doc VARCHAR)', align: 'left', numbers: { struct: { doc: 'json' } } }
    ]
    const row: CellValue[] = ['{"a":1}', ['{"a":\n1}', 'not json', null], { doc: '[1.10]' }]
    expect(exportRows('ndjson', cols, [row], 0, 1)).toBe('{"j":{"a":1},"l":[{"a":1},"not json",null],"s":{"doc":[1.10]}}\n')
    expect(cellText(row[1], cols[1].numbers)).toBe('[{"a":1},"not json",null]')
    expect(cellText(row[0], cols[0].numbers)).toBe('{"a":1}')
  })
})

describe('formatOf and compressed or other names', () => {
  it('refuses the name of an Excel workbook, and says what to save as for Excel', () => {
    for (const name of ['out.xlsx', 'out.xls', 'C:\\out\\a.XLSX']) {
      expect(() => formatOf(name)).toThrow(/does not write Excel workbooks\. .*\.csv, which Excel opens/)
    }
    expect(formatOf('/old.xlsx/out.csv')).toBe('csv')
  })

  it('saves a .parq file as Parquet, as one dropped on the window is read', () => {
    expect(formatOf('/out/a.parq')).toBe('parquet')
    expect(formatOf('C:\\out\\a.PARQ')).toBe('parquet')
  })

  it('refuses a compressed name, which DuckDB could not read back as plain text', () => {
    for (const name of ['out.csv.gz', 'out.json.gz', 'out.tsv.zst', 'C:\\out\\a.CSV.GZ', 'out.gz']) {
      expect(() => formatOf(name)).toThrow(/compressed/)
    }
    // A folder whose name ends so is not the file's name.
    expect(formatOf('/data.gz/out.csv')).toBe('csv')
  })
})

describe('nested numbers and JSON from DuckDB', () => {
  it('writes what the engine sends as DuckDB writes it', async () => {
    const session = await EngineSession.open(':memory:')
    try {
      const events: RunEvent[] = []
      const sql = `select [1::bigint, 2] as a, {'p': 1.50::decimal(5,2)} as d, ['{"a":1}'::json] as l, {'doc': '{"a":1}'::json} as s`
      await session.run({ type: 'run', tabId: 'tab', runId: crypto.randomUUID(), sql }, (event) => events.push(event))
      const start = events.find((event) => event.type === 'resultStart')
      const data = events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
      if (start?.type !== 'resultStart') throw new Error('No result.')
      expect(start.columns.map((column) => column.numbers)).toEqual([
        { list: 'number' },
        { struct: { p: 'number' } },
        { list: 'json' },
        { struct: { doc: 'json' } }
      ])
      expect(exportRows('csv', start.columns, data, 0, 1)).toBe('"[1,2]","{""p"":1.50}","[{""a"":1}]","{""doc"":{""a"":1}}"\n')
      expect(exportRows('ndjson', start.columns, data, 0, 1)).toBe('{"a":[1,2],"d":{"p":1.50},"l":[{"a":1}],"s":{"doc":{"a":1}}}\n')
    } finally {
      session.close()
    }
  })
})
