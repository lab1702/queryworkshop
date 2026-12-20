import { describe, expect, it } from 'vitest'
import { isWordChar, sameTokens, scanSql } from '../src/shared/tokens'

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

describe('a string continued on the next line', () => {
  it('is not the same as two strings on one line, which DuckDB refuses', () => {
    // 'a'<line break>'b' is the one string 'ab'; 'a' 'b' is a syntax error.
    expect(sameTokens("select 'a'\n  'b' as s", "SELECT 'a' 'b' AS s")).toBe(false)
    expect(sameTokens("select 'a'\r'b'", "select 'a' 'b'")).toBe(false)
    expect(sameTokens("select 'a'\n'b'\n'c'", "select 'a'\n'b' 'c'")).toBe(false)
    expect(sameTokens("select 'a' -- why\n'b'", "select 'a' 'b'")).toBe(false)
  })

  it('is the same wherever the line break stays between the two', () => {
    expect(sameTokens("select 'a'\n  'b' as s", "SELECT 'a'\n\n\t'b' AS s")).toBe(true)
    expect(sameTokens("select 'a' -- why\n'b'", "SELECT 'a' -- why\n    'b'")).toBe(true)
    expect(sameTokens("select 'a' -- why\n'b'", "SELECT 'a'\n'b'")).toBe(true)
  })

  it('is no matter between any other two tokens', () => {
    expect(sameTokens("select 'a',\n'b'", "select 'a', 'b'")).toBe(true)
    expect(sameTokens("select 'a'\nas x, \"n\"\n'b'", "select 'a' as x, \"n\" 'b'")).toBe(true)
    expect(scanSql("select 'a'\n,'b'").tokens).toEqual(['select', "'a'", ',', "'b'"])
  })
})

describe('scanSql and DuckDB', () => {
  it('takes the Unicode spaces DuckDB takes for a space, and no others', () => {
    expect(scanSql('select\u00a0a\u3000b\u200bc\ufeff').tokens).toEqual(['select', 'a', 'b', 'c'])
    // A line separator is a letter of a name to DuckDB.
    expect(scanSql('a\u2028b').tokens).toEqual(['a\u2028b'])
    expect(scanSql('é\u00a0$$x$$').tokens).toEqual(['é', '$$x$$'])
  })

  it('accepts letters outside ASCII in a dollar tag', () => {
    expect(scanSql("select $é$ it's $é$, $$ b $$").tokens).toEqual(['select', "$é$ it's $é$", ',', '$$ b $$'])
    expect(scanSql('select é$$, 1').tokens).toEqual(['select', 'é$$', ',', '1'])
  })

  it('ends a line comment at either kind of line break', () => {
    expect(scanSql('select 1 -- c\r+ 41').tokens).toEqual(['select', '1', '+', '41'])
    expect(scanSql('select 1 -- c\r\n+ 41').tokens).toEqual(['select', '1', '+', '41'])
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

describe('isWordChar', () => {
  it('takes letters outside ASCII for letters, but not the spaces DuckDB skips', () => {
    expect(isWordChar('ä')).toBe(true)
    expect(isWordChar('$')).toBe(true)
    expect(isWordChar('7')).toBe(true)
    expect(isWordChar('\u00a0')).toBe(false)
    expect(isWordChar("'")).toBe(false)
  })
})
