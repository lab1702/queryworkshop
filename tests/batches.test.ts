import { describe, expect, it } from 'vitest'
import { joinScript, splitBatches, splitScript } from '../src/shared/batches'

const sqlOf = (script: string): string[] => splitBatches(script).map((batch) => batch.sql)

describe('splitBatches', () => {
  it('returns one batch when there is no GO', () => {
    expect(splitBatches('select 1;\nselect 2;')).toEqual([{ sql: 'select 1;\nselect 2;', startLine: 1 }])
  })

  it('splits on GO lines in any case and reports where each batch starts', () => {
    expect(splitBatches('select 1\nGO\nselect 2\n  go  \n\nselect 3')).toEqual([
      { sql: 'select 1', startLine: 1 },
      { sql: 'select 2', startLine: 3 },
      { sql: '\nselect 3', startLine: 5 }
    ])
  })

  it('accepts a semicolon or a comment after GO, and Windows line endings', () => {
    expect(sqlOf('select 1\r\nGO;\r\nselect 2\r\ngo -- next\r\nselect 3')).toEqual(['select 1', 'select 2', 'select 3'])
  })

  it('drops blank batches', () => {
    expect(sqlOf('GO\n\nGO\nselect 1\nGO\n  \n')).toEqual(['select 1'])
    expect(splitBatches('')).toEqual([])
  })

  it('drops batches that hold only comments or semicolons', () => {
    expect(splitBatches('-- header\n/* notes\n more */\nGO\nselect 2\nGO\n ; ;\nGO\n-- the end')).toEqual([
      { sql: 'select 2', startLine: 5 }
    ])
    expect(splitBatches('-- nothing to run')).toEqual([])
  })

  it('keeps the comments of a batch that has a statement', () => {
    expect(sqlOf('-- header\nselect 1 -- why')).toEqual(['-- header\nselect 1 -- why'])
  })

  it('understands backslash escapes in E-strings only', () => {
    expect(sqlOf("select E'it\\'s' as x\nGO\nselect 2")).toEqual(["select E'it\\'s' as x", 'select 2'])
    expect(sqlOf("select 'C:\\' as x\nGO\nselect 2")).toHaveLength(2)
    expect(sqlOf("select name'x\\' as x\nGO\nselect 2")).toHaveLength(2)
  })

  it('does not treat GO inside a longer word or statement as a separator', () => {
    expect(sqlOf('select 1 as go\nselect gopher from t\nGO 5')).toHaveLength(1)
  })

  it('ignores GO inside a multi-line string', () => {
    expect(sqlOf("select 'a\nGO\nb'\nGO\nselect 2")).toEqual(["select 'a\nGO\nb'", 'select 2'])
  })

  it('handles doubled quotes inside strings', () => {
    expect(sqlOf("select 'it''s\nGO\n'\nGO\nselect 2")).toHaveLength(2)
  })

  it('ignores GO inside a quoted identifier', () => {
    expect(sqlOf('select 1 as "x\nGO\ny"')).toHaveLength(1)
  })

  it('ignores GO inside block comments, including nested ones', () => {
    expect(sqlOf('/* a\nGO\n/* b */\nGO\n*/\nselect 1\nGO\nselect 2')).toEqual([
      '/* a\nGO\n/* b */\nGO\n*/\nselect 1',
      'select 2'
    ])
  })

  it('does not let a quote in a line comment open a string', () => {
    expect(sqlOf("select 1 -- don't\nGO\nselect 2")).toEqual(["select 1 -- don't", 'select 2'])
  })

  it('ignores GO inside dollar-quoted strings', () => {
    expect(sqlOf('select $$a\nGO\nb$$\nGO\nselect $tag$x\nGO\n$tag$')).toEqual([
      'select $$a\nGO\nb$$',
      'select $tag$x\nGO\n$tag$'
    ])
  })

  it('does not mistake positional parameters for dollar quotes', () => {
    expect(sqlOf('select $1, $2\nGO\nselect 2')).toHaveLength(2)
  })
})

describe('splitScript', () => {
  it('keeps GO lines and statement-less batches, so the script can be put back together', () => {
    const scripts = [
      'select 1',
      '-- header\nGO\nselect 1\n  go -- next\n\nselect 2\nGO\n',
      'GO\nGO\n-- only a comment',
      "select 'a\nGO\nb'\nGO",
      ''
    ]
    for (const script of scripts) expect(joinScript(splitScript(script))).toBe(script)
  })

  it('marks which batches have a statement', () => {
    expect(splitScript('-- header\nGO\nselect 1')).toEqual([
      { kind: 'batch', sql: '-- header', startLine: 1, hasCode: false },
      { kind: 'separator', text: 'GO' },
      { kind: 'batch', sql: 'select 1', startLine: 3, hasCode: true }
    ])
  })
})
