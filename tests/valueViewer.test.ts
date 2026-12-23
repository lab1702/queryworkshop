// The value viewer: how it tells numbers, text and JSON apart in a value and inside one, and the keys that close it.
/// <reference path="../src/renderer/src/env.d.ts" />
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { CellValue, ColumnInfo, NumberShape } from '../src/shared/protocol'
import { ValueViewer, closesViewer, memberShape, parseJsonTree, readJsonMember, sizeText, wayOf } from '../src/renderer/src/components/ValueViewer'

/** The texts in `html` that are shown as that kind of value. */
const spans = (html: string, kind: string): string[] =>
  [...html.matchAll(new RegExp(`<span class="${kind}"[^>]*>([^<]*)</span>`, 'g'))].map((match) => match[1].replaceAll('&quot;', '"'))

describe('the value viewer', () => {
  const scalars = (value: CellValue): string[] => {
    const viewed = { column: { name: 'v', type: 'DOUBLE[]', align: 'left' as const }, row: 0, value }
    const html = renderToStaticMarkup(createElement(ValueViewer, { viewed, onClose: () => {} }))
    return [...html.matchAll(/<span class="value-scalar">([^<]*)<\/span>/g)].map((match) => match[1])
  }

  it('keeps the sign of a negative zero inside a list or struct', () => {
    expect(scalars([-0, 0, 1.5])).toEqual(['-0.0', '0', '1.5'])
    expect(scalars({ z: -0, inner: [-0], ok: true })).toEqual(['-0.0', '-0.0', 'true'])
  })

  const shaped = (value: CellValue, numbers: ColumnInfo['numbers'], type = 'STRUCT'): string =>
    renderToStaticMarkup(
      createElement(ValueViewer, { viewed: { column: { name: 'v', type, align: 'left', numbers }, row: 0, value }, onClose: () => {} })
    )

  it('shows a large integer or decimal inside a struct as a number, and other text as text', () => {
    const html = shaped({ id: '9007199254740993', name: '7', price: '2.50' }, { struct: { id: 'number', price: 'number' } })
    expect(spans(html, 'value-scalar')).toEqual(['9007199254740993', '2.50'])
    expect(spans(html, 'value-string')).toEqual(['"7"'])
  })

  it('follows the shape into lists, maps and unions', () => {
    expect(spans(shaped(['1', '2'], { list: 'number' }, 'BIGINT[]'), 'value-scalar')).toEqual(['1', '2'])
    const map = shaped([{ key: 'a', value: '10' }], { map: { value: 'number' } }, 'MAP(VARCHAR, HUGEINT)')
    expect(spans(map, 'value-scalar')).toEqual(['10'])
    expect(spans(map, 'value-key')).toEqual(['v', '"a"'])
    const union = shaped({ tag: 'n', value: '5' }, { union: { n: 'number' } }, 'UNION(n BIGINT, s VARCHAR)')
    expect(spans(union, 'value-scalar')).toEqual(['5'])
    expect(spans(union, 'value-string')).toEqual(['"n"'])
    // A member the union does not list is text.
    expect(spans(shaped({ tag: 's', value: '5' }, { union: { n: 'number' } }), 'value-string')).toEqual(['"s"', '"5"'])
  })
})

describe('the value viewer, for text', () => {
  const view = (value: CellValue, type: string, numbers?: ColumnInfo['numbers']): string =>
    renderToStaticMarkup(
      createElement(ValueViewer, { viewed: { column: { name: 'v', type, align: 'left', numbers }, row: 0, value }, onClose: () => {} })
    )

  it('shows text in a JSON column in quotes, apart from numbers and true or false, and empty text as ""', () => {
    const html = view('{"id":"42","n":42,"flag":"true","ok":true,"e":""}', 'JSON')
    expect(spans(html, 'value-string')).toEqual(['"42"', '"true"', '""'])
    expect(spans(html, 'value-scalar')).toEqual(['42', 'true'])
  })

  it('shows text in a list, struct or map in quotes too', () => {
    expect(spans(view(['42', ''], 'VARCHAR[]'), 'value-string')).toEqual(['"42"', '""'])
    expect(spans(view({ s: 'true', b: true }, 'STRUCT(s VARCHAR, b BOOLEAN)'), 'value-string')).toEqual(['"true"'])
    const map = view([{ key: 'k', value: '' }], 'MAP(VARCHAR, VARCHAR)')
    expect([spans(map, 'value-key'), spans(map, 'value-string')]).toEqual([['v', '"k"'], ['""']])
  })

  it('writes a quote or a line break in text as JSON does', () => {
    expect(spans(view(['say "hi"\nbye'], 'VARCHAR[]'), 'value-string')).toEqual(['"say \\"hi\\"\\nbye"'])
  })

  it('shows a number too large for JavaScript in a JSON column as a number, not as text', () => {
    const html = view('{"big":12345678901234567890,"list":[0.1000000000000000000001,"7"]}', 'JSON')
    expect(spans(html, 'value-scalar')).toEqual(['12345678901234567890', '0.1000000000000000000001'])
    expect(spans(html, 'value-string')).toEqual(['"7"'])
  })

  it('shows a JSON member of a struct as its JSON, not as text', () => {
    // One that holds an object or a list opens as a tree instead, as below.
    expect(spans(view({ j: '"a"' }, 'STRUCT(j JSON)', { struct: { j: 'json' } }), 'value-scalar')).toEqual(['"a"'])
  })
})

describe('the size of a value, and one that is empty', () => {
  const view = (value: CellValue, type: string): string =>
    renderToStaticMarkup(createElement(ValueViewer, { viewed: { column: { name: 'v', type, align: 'left' }, row: 0, value }, onClose: () => {} }))

  it('counts characters as length() in DuckDB does', () => {
    expect(sizeText('', 'VARCHAR')).toBe('0 characters')
    expect(sizeText(' ', 'VARCHAR')).toBe('1 character')
    expect(sizeText('x'.repeat(1234), 'VARCHAR')).toBe('1,234 characters')
    expect(sizeText('東京👍🏽e\u0301', 'VARCHAR')).toBe('6 characters')
  })

  it('counts the bytes of a BLOB, which arrives with some written as four characters', () => {
    expect(sizeText('ab\\x00\\x5Cc', 'BLOB')).toBe('5 bytes')
    expect(sizeText('a', 'BLOB')).toBe('1 byte')
  })

  it('has none for any other value', () => {
    expect(sizeText('12345678901234567890', 'HUGEINT')).toBeNull()
    expect(sizeText(null, 'VARCHAR')).toBeNull()
    expect(sizeText(['a'], 'VARCHAR[]')).toBeNull()
  })

  it('is beside the type, and empty text is said to be', () => {
    expect(view('', 'VARCHAR')).toContain('>VARCHAR, 0 characters<')
    expect(view('', 'VARCHAR')).toContain('<div class="value-text value-empty">(empty text)</div>')
    expect(view('', 'BLOB')).toContain('>(empty)<')
    expect(view('  ', 'VARCHAR')).toContain('<pre class="value-text">  </pre>')
    expect(view(1, 'INTEGER')).toContain('>INTEGER<')
  })
})

describe('which way a text in the value viewer goes', () => {
  it('is by line where some of it is read from the right, and else from the left', () => {
    expect(wayOf('plain\ntext, 42 é 中 😀')).toBe('ltr')
    expect(wayOf('')).toBe('ltr')
    expect(wayOf('שלום\nplain')).toBe('by line')
    expect(wayOf('plain\nنص')).toBe('by line')
    // Letters that take two places in a JavaScript string: Adlam, and Phoenician.
    expect(wayOf('\u{1e900}')).toBe('by line')
    expect(wayOf('\u{10900}')).toBe('by line')
  })

  it('is one way for a text with a very long line, which would take seconds to draw by line: that of its first letter', () => {
    const long = 'word '.repeat(4000)
    expect(wayOf(long + 'שלום')).toBe('ltr')
    expect(wayOf('42: "שלום" ' + long)).toBe('rtl')
    expect(wayOf('שלום\n' + 'word '.repeat(1000))).toBe('by line')
    expect(wayOf('שלום\nplain\n' + long)).toBe('ltr')
  })

  it('is that of most lines for a text with very many', () => {
    expect(wayOf('plain\n'.repeat(30_000) + 'שלום')).toBe('ltr')
    expect(wayOf('plain\n42\n' + '- שלום\n'.repeat(30_000))).toBe('rtl')
    expect(wayOf('plain\n'.repeat(1000) + 'שלום')).toBe('by line')
  })
})

describe('JSON inside a list, struct or map in the value viewer', () => {
  const view = (value: CellValue, type: string, numbers: NumberShape | undefined): string => {
    const column: ColumnInfo = { name: 's', type, align: 'left', numbers }
    return renderToStaticMarkup(createElement(ValueViewer, { viewed: { column, row: 0, value }, onClose: () => {} }))
  }

  it('is a tree that opens and closes, as a JSON column is', () => {
    const html = view({ payload: '{"items":[1,2,3],"meta":{"k":"v"}}' }, 'STRUCT(payload JSON)', { struct: { payload: 'json' } })
    expect(html).toContain('aria-label="Collapse payload"')
    expect(html).toContain('aria-label="Expand items"')
    expect(html).toContain('aria-label="Expand meta"')
  })

  it('is a tree in a list too', () => {
    const html = view(['{"a":{"b":1}}'], 'JSON[]', { list: 'json' })
    expect(html).toContain('aria-label="Collapse 1"')
    expect(html).toContain('aria-label="Expand a"')
  })

  it('keeps a number too large for JavaScript as it was written', () => {
    const read = readJsonMember('{"n":12345678901234567890}', 'json')
    expect(read.value).toEqual({ n: '12345678901234567890' })
    expect(read.shape).toEqual({ struct: { n: 'number' } })
  })

  it('is a tree also when DuckDB wrote NaN or Infinity in it, or ended a list with a comma', () => {
    // JavaScript's own parser refuses both; DuckDB's to_json writes the one and its JSON type takes the other.
    expect(readJsonMember('{"k":NaN,"l":[1.5,-Infinity,]}', 'json').value).toEqual({ k: 'NaN', l: [1.5, '-Infinity'] })
    const html = view('[1,2,]', 'JSON', undefined)
    expect(html).toContain('aria-label="Collapse')
  })

  it('is shown as it is when it holds no object or array, or is not JSON', () => {
    expect(readJsonMember('42', 'json')).toEqual({ value: '42', shape: 'json' })
    expect(readJsonMember('{not json', 'json')).toEqual({ value: '{not json', shape: 'json' })
    // Text that is not JSON is never read as JSON, whatever it holds.
    expect(readJsonMember('{"a":1}', undefined)).toEqual({ value: '{"a":1}', shape: undefined })
    const html = view({ payload: '42' }, 'STRUCT(payload JSON)', { struct: { payload: 'json' } })
    expect(html).not.toContain('Collapse payload')
    expect(html).toContain('<span class="value-scalar">42</span>')
  })
})

describe('the numbers of the items in the value viewer', () => {
  const labels = (value: CellValue, type: string, numbers?: NumberShape): string[] => {
    const column: ColumnInfo = { name: 'v', type, align: 'left', numbers }
    return spans(renderToStaticMarkup(createElement(ValueViewer, { viewed: { column, row: 0, value }, onClose: () => {} })), 'value-key')
  }

  it('are from 1 in a list and a tuple, as SQL counts them', () => {
    expect(labels(['a', 'b', 'c'], 'VARCHAR[]')).toEqual(['v', '1', '2', '3'])
    expect(labels({ items: ['a', 'b'] }, 'STRUCT(items VARCHAR[])')).toEqual(['v', 'items', '1', '2'])
    // The numbers are still those of their own place.
    const html = renderToStaticMarkup(
      createElement(ValueViewer, {
        viewed: { column: { name: 'v', type: 'TUPLE', align: 'left', numbers: { struct: { 1: 'number' } } }, row: 0, value: ['7', '8'] },
        onClose: () => {}
      })
    )
    expect([spans(html, 'value-key'), spans(html, 'value-string'), spans(html, 'value-scalar')]).toEqual([['v', '1', '2'], ['"7"'], ['8']])
  })

  it('are from 0 in JSON, also in JSON inside a list, whose own items are from 1', () => {
    expect(labels('["a","b"]', 'JSON')).toEqual(['v', '0', '1'])
    expect(labels('{"k":[1,2]}', 'JSON')).toEqual(['v', 'k', '0', '1'])
    expect(labels(['["a","b"]', '["c"]'], 'JSON[]', { list: 'json' })).toEqual(['v', '1', '0', '1', '2', '0'])
  })
})

describe('a map in the value viewer', () => {
  const lines = (value: CellValue, type: string, numbers?: NumberShape): string[] => {
    const column: ColumnInfo = { name: 'v', type, align: 'left', numbers }
    const html = renderToStaticMarkup(createElement(ValueViewer, { viewed: { column, row: 0, value }, onClose: () => {} }))
    return [...html.matchAll(/<div class="value-node[^"]*"[^>]*>(.*?)<\/div>/g)].map(([, line]) =>
      line.replace(/<\/span><span/g, '</span> <span').replace(/<[^>]*>/g, '').replaceAll('&quot;', '"')
    )
  }

  it('has a line for each entry, called by its key', () => {
    const value = [{ key: 'k1', value: { a: [1, 2] } }, { key: 'k2', value: { a: [3] } }]
    expect(lines(value, 'MAP(VARCHAR, STRUCT("a" INTEGER[]))', { map: { value: { struct: { a: { list: 'number' } } } } })).toEqual([
      '▾v { 2 entries }',
      '▾"k1" { 1 field }',
      '▸a [ 2 items ]',
      '▾"k2" { 1 field }',
      '▸a [ 1 item ]'
    ])
    // A key that is a number, or has values inside it.
    expect(lines([{ key: '12345678901234567890', value: 'x' }], 'MAP(HUGEINT, VARCHAR)', { map: { key: 'number' } })).toEqual(['▾v { 1 entry }', '12345678901234567890 "x"'])
    expect(lines([{ key: ['1', '2'], value: null }], 'MAP(BIGINT[], INTEGER)', { map: { key: { list: 'number' }, value: 'number' } })[1]).toBe('[1,2] NULL')
  })

  it('is known by its type inside any other value, and a list of structs with those fields is still a list', () => {
    const entries = [{ key: 'k', value: 'x' }]
    const map = 'MAP(VARCHAR, VARCHAR)'
    expect(lines({ 'a "b", (': entries }, `STRUCT("n" DECIMAL(10,2), "a ""b"", (" ${map})`)[1]).toBe('▾a "b", ( { 1 entry }')
    expect(lines([entries], `${map}[]`)[1]).toBe('▾1 { 1 entry }')
    expect(lines([entries], `${map}[1]`)[1]).toBe('▾1 { 1 entry }')
    expect(lines([5, entries], `TUPLE(ENUM('),', ''''), ${map})`)[2]).toBe('▾2 { 1 entry }')
    expect(lines([{ key: 'o', value: entries }], `MAP(VARCHAR, ${map})`)[1]).toBe('▾"o" { 1 entry }')
    expect(lines({ tag: 'm', value: entries }, `UNION("n" INTEGER, "m" ${map})`)[2]).toBe('▾value { 1 entry }')
    expect(lines(entries, 'STRUCT("key" VARCHAR, "value" VARCHAR)[]')[1]).toBe('▾1 { 2 fields }')
    expect(lines('[{"key":1,"value":2}]', 'JSON')[1]).toBe('▾0 { 2 fields }')
  })
})

describe('memberShape', () => {
  it('reads a member of a list, a struct, an unnamed struct, a map and a union', () => {
    expect(memberShape(['1'], { list: 'number' }, '0')).toBe('number')
    expect(memberShape({ a: '1', b: '2' }, { struct: { a: 'number' } }, 'a')).toBe('number')
    expect(memberShape({ a: '1', b: '2' }, { struct: { a: 'number' } }, 'b')).toBeUndefined()
    expect(memberShape(['x', '1'], { struct: { 1: 'number' } }, '1')).toBe('number')
    expect(memberShape([{ key: 'a', value: '1' }], { map: { value: 'number' } }, '0')).toEqual({ struct: { value: 'number' } })
    expect(memberShape({ tag: 'n', value: '1' }, { union: { n: 'number' } }, 'value')).toBe('number')
    expect(memberShape({ tag: 'n', value: '1' }, { union: { n: 'number' } }, 'tag')).toBeUndefined()
  })

  it('reads nothing from a key an object has of its own', () => {
    expect(memberShape({ toString: '1' }, { struct: {} }, 'toString')).toBeUndefined()
    expect(memberShape({ tag: 'constructor', value: '1' }, { union: {} }, 'value')).toBeUndefined()
  })
})

describe('parseJsonTree', () => {
  it('marks the numbers kept as written, by their place in lists and objects', () => {
    const { tree, shape } = parseJsonTree('{"a":[1,12345678901234567890],"b":{"c":1e400},"d":"x"}')
    expect(tree).toEqual({ a: [1, '12345678901234567890'], b: { c: '1e400' }, d: 'x' })
    expect(shape).toEqual({ struct: { a: { struct: { 1: 'number' } }, b: { struct: { c: 'number' } } } })
  })

  it('has no shape when every number fits', () => {
    expect(parseJsonTree('{"a":[1,2.5],"b":"12345678901234567890"}').shape).toBeUndefined()
  })

  it('treats a member named __proto__ as any other', () => {
    const { shape } = parseJsonTree('{"__proto__":12345678901234567890}')
    expect(shape !== undefined && typeof shape === 'object' && 'struct' in shape && Object.hasOwn(shape.struct, '__proto__')).toBe(true)
  })
})

describe('closesViewer', () => {
  const key = (key: string, more: Partial<{ repeat: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {}) => ({
    key,
    repeat: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...more
  })

  it('closes on Enter wherever the keyboard is, except on a button, which Enter presses', () => {
    expect(closesViewer(key('Enter'), false)).toBe(true)
    expect(closesViewer(key('Enter'), true)).toBe(false)
  })

  it('does not close on the Enter that opened it and is still held down', () => {
    expect(closesViewer(key('Enter', { repeat: true }), false)).toBe(false)
  })

  it('leaves the keys that scroll the value alone', () => {
    for (const name of ['ArrowDown', 'PageDown', ' ', 'Home', 'End']) expect(closesViewer(key(name), false)).toBe(false)
    expect(closesViewer(key('Enter', { ctrlKey: true }), false)).toBe(false)
  })
})
