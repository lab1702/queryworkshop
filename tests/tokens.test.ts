import { describe, expect, it } from 'vitest'
import { sameTokens, scanSql } from '../src/shared/tokens'

describe('scanSql', () => {
  it('drops whitespace and comments and lower-cases words', () => {
    expect(scanSql('SELECT a, /* x /* nested */ y */ B -- trailing\nFROM t;').tokens).toEqual([
      'select', 'a', ',', 'b', 'from', 't', ';'
    ])
  })

  it('keeps strings, quoted identifiers and dollar-quoted text exactly', () => {
    expect(scanSql(`select 'It''s -- not a comment', "My Col", $tag$ /* raw */ $tag$, E'a\\'b'`).tokens).toEqual([
      'select', `'It''s -- not a comment'`, ',', '"My Col"', ',', '$tag$ /* raw */ $tag$', ',', 'e', `'a\\'b'`
    ])
  })

  it('reads numbers the way DuckDB does, so fused tokens show up', () => {
    expect(scanSql('1. e3').tokens).toEqual(['1.', 'e3'])
    expect(scanSql('1.e3').tokens).toEqual(['1.e3'])
    expect(scanSql('t1.col, 1.5E-3, .5, $1').tokens).toEqual(['t1', '.', 'col', ',', '1.5e-3', ',', '.5', ',', '$', '1'])
  })

  it('reports text that ends inside a string or block comment', () => {
    expect(scanSql("select 'abc").open).toBe(true)
    expect(scanSql('select /* abc').open).toBe(true)
    expect(scanSql('select $$abc').open).toBe(true)
    expect(scanSql('select "abc').open).toBe(true)
    expect(scanSql("select 'abc' -- it's fine").open).toBe(false)
  })
})

describe('sameTokens', () => {
  it('accepts changes of layout, comments and keyword case', () => {
    expect(sameTokens('select a,b from t -- note', 'SELECT a, b\nFROM t')).toBe(true)
  })

  it('rejects changed strings, fused tokens and lost text', () => {
    expect(sameTokens("select 'a b'", "select 'a  b'")).toBe(false)
    expect(sameTokens('select "A"', 'select "a"')).toBe(false)
    expect(sameTokens('select 1. e3', 'select 1.e3')).toBe(false)
    expect(sameTokens('select a, b', 'select a')).toBe(false)
    expect(sameTokens('select a -- c\n, b', 'select a -- c , b')).toBe(false)
  })
})
