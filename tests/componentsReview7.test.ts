// How a drag finds the rows in view when a grid is partly out of the results pane, and how the
// value viewer tells text apart from numbers and true or false.
/// <reference path="../src/renderer/src/env.d.ts" />
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { CellValue, ColumnInfo } from '../src/shared/protocol'
import { rowsInView } from '../src/renderer/src/components/Grid'
import { ValueViewer, parseJsonTree } from '../src/renderer/src/components/ValueViewer'

describe('the rows a drag can point at', () => {
  it('are the grid’s own when nothing around it hides any', () => {
    expect(rowsInView({ top: 100, bottom: 300 }, [{ top: 0, bottom: 600 }])).toEqual({ top: 100, bottom: 300, topBy: -1, bottomBy: -1 })
  })

  it('stop at the bottom of the results pane when the grid runs on below it', () => {
    // The second of two stacked grids: its top 100 pixels in view, the rest below the pane.
    const band = rowsInView({ top: 520, bottom: 780 }, [{ top: 300, bottom: 620 }])
    expect(band).toEqual({ top: 520, bottom: 620, topBy: -1, bottomBy: 0 })
  })

  it('stop at the top of the results pane when the grid is scrolled up out of it', () => {
    expect(rowsInView({ top: 200, bottom: 460 }, [{ top: 300, bottom: 620 }])).toEqual({ top: 300, bottom: 460, topBy: 0, bottomBy: -1 })
  })

  it('stop at the edge of whichever scroller hides the rows, innermost first', () => {
    const band = rowsInView({ top: 0, bottom: 1000 }, [
      { top: 50, bottom: 700 },
      { top: 100, bottom: 800 }
    ])
    expect(band).toEqual({ top: 100, bottom: 700, topBy: 1, bottomBy: 0 })
  })

  it('keep a line to point at when the grid is wholly out of view', () => {
    const band = rowsInView({ top: 700, bottom: 900 }, [{ top: 300, bottom: 620 }])
    expect(band.bottom).toBeGreaterThan(band.top)
    expect(band.bottomBy).toBe(0)
  })
})

describe('the value viewer, for text', () => {
  const view = (value: CellValue, type: string, numbers?: ColumnInfo['numbers']): string =>
    renderToStaticMarkup(
      createElement(ValueViewer, { viewed: { column: { name: 'v', type, align: 'left', numbers }, row: 0, value }, onClose: () => {} })
    )
  const spans = (html: string, kind: string): string[] =>
    [...html.matchAll(new RegExp(`<span class="${kind}">([^<]*)</span>`, 'g'))].map((match) => match[1].replaceAll('&quot;', '"'))

  it('shows text in a JSON column in quotes, apart from numbers and true or false, and empty text as ""', () => {
    const html = view('{"id":"42","n":42,"flag":"true","ok":true,"e":""}', 'JSON')
    expect(spans(html, 'value-string')).toEqual(['"42"', '"true"', '""'])
    expect(spans(html, 'value-scalar')).toEqual(['42', 'true'])
  })

  it('shows text in a list, struct or map in quotes too', () => {
    expect(spans(view(['42', ''], 'VARCHAR[]'), 'value-string')).toEqual(['"42"', '""'])
    expect(spans(view({ s: 'true', b: true }, 'STRUCT(s VARCHAR, b BOOLEAN)'), 'value-string')).toEqual(['"true"'])
    const map = view([{ key: 'k', value: '' }], 'MAP(VARCHAR, VARCHAR)')
    expect(spans(map, 'value-string')).toEqual(['"k"', '""'])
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
    // One that holds an object or a list opens as a tree instead (componentsReview9).
    expect(spans(view({ j: '"a"' }, 'STRUCT(j JSON)', { struct: { j: 'json' } }), 'value-scalar')).toEqual(['"a"'])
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
