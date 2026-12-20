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

  it('keeps Windows line endings inside a batch as they were typed', () => {
    expect(splitBatches('select 1,\r\n  2\r\nGO\r\n\r\nselect 3\r\n')).toEqual([
      { sql: 'select 1,\r\n  2', startLine: 1 },
      { sql: '\r\nselect 3\r\n', startLine: 4 }
    ])
  })

  it('keeps a Windows line ending inside a string, a dollar-quoted string and a quoted identifier', () => {
    expect(sqlOf("select 'a\r\nb'")).toEqual(["select 'a\r\nb'"])
    expect(sqlOf('select $$a\r\nb$$\r\nGO\r\nselect $tag$x\r\nGO\r\n$tag$')).toEqual([
      'select $$a\r\nb$$',
      'select $tag$x\r\nGO\r\n$tag$'
    ])
    expect(sqlOf('select 1 as "x\r\nGO\r\ny"\r\nGO\r\nselect 2')).toEqual(['select 1 as "x\r\nGO\r\ny"', 'select 2'])
  })

  it('keeps each line ending where a script mixes them', () => {
    expect(splitBatches("select 'a\nb\r\nc'\nGO\r\nselect 2\r\n-- end\n")).toEqual([
      { sql: "select 'a\nb\r\nc'", startLine: 1 },
      { sql: 'select 2\r\n-- end\n', startLine: 5 }
    ])
  })

  it('does not take a carriage return alone for a line ending', () => {
    expect(splitBatches('select 1\rGO\rselect 2')).toEqual([{ sql: 'select 1\rGO\rselect 2', startLine: 1 }])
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

  it('reads dollar tags as DuckDB does: any letters, and not after a name', () => {
    expect(sqlOf('select $é$\nGO\n$é$ as x')).toEqual(['select $é$\nGO\n$é$ as x'])
    expect(sqlOf('select 1 as é$$\nGO\nselect 2')).toHaveLength(2)
  })

  it('accepts the spaces of pasted text around GO', () => {
    expect(sqlOf('select 1\n\u00a0GO\u00a0\nselect 2\nGO\u3000-- next\nselect 3')).toEqual(['select 1', 'select 2', 'select 3'])
    expect(splitBatches('\u00a0\u200b\nGO\nselect 1')).toEqual([{ sql: 'select 1', startLine: 3 }])
  })

  it('ends a line comment at a carriage return alone, as DuckDB does', () => {
    expect(splitBatches('-- header\rselect 42')).toEqual([{ sql: '-- header\rselect 42', startLine: 1 }])
    expect(splitBatches("-- it's\rselect 1\nGO\nselect 2")).toHaveLength(2)
    expect(splitBatches('-- header\r-- more')).toEqual([])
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

  it('puts a script back together with the line endings it had', () => {
    const scripts = [
      'select 1\r\nGO\r\nselect 2\r\n',
      'select 1\r\nGO\r\nselect 2',
      "select 'a\r\nGO\r\nb'\r\ngo -- next\r\n\r\nselect $$x\r\ny$$\r\nGO",
      'select 1\nGO\r\nselect 2\r\n\nGO\n\r\n',
      'GO\r\nGO\n-- only a comment\r\n',
      'select 1\rGO\rselect 2\r',
      '\r\n',
      '\n\n'
    ]
    for (const script of scripts) expect(joinScript(splitScript(script))).toBe(script)
  })

  it('keeps the line ending after each part, which a reformatted batch is joined with', () => {
    const parts = splitScript('select  1\r\nGO\r\nselect 2')
    expect(parts).toEqual([
      { kind: 'batch', sql: 'select  1', startLine: 1, hasCode: true, end: '\r\n' },
      { kind: 'separator', text: 'GO', end: '\r\n' },
      { kind: 'batch', sql: 'select 2', startLine: 3, hasCode: true, end: '' }
    ])
    if (parts[0].kind === 'batch') parts[0].sql = 'SELECT 1'
    expect(joinScript(parts)).toBe('SELECT 1\r\nGO\r\nselect 2')
  })

  it('marks which batches have a statement', () => {
    expect(splitScript('-- header\nGO\nselect 1')).toEqual([
      { kind: 'batch', sql: '-- header', startLine: 1, hasCode: false, end: '\n' },
      { kind: 'separator', text: 'GO', end: '\n' },
      { kind: 'batch', sql: 'select 1', startLine: 3, hasCode: true, end: '' }
    ])
  })
})

describe('escape strings', () => {
  it('takes a letter outside ASCII before the E for part of a name, as DuckDB does', () => {
    // äe'a\' is the name äe and the plain string 'a\', so the GO after it separates.
    expect(splitBatches("SELECT äe'a\\'\nGO\nSELECT 2").map((batch) => batch.sql)).toEqual(["SELECT äe'a\\'", 'SELECT 2'])
    // A lone E starts an escape string, in which \' does not close it.
    expect(splitBatches("SELECT e'a\\'\nGO\nSELECT 2")).toHaveLength(1)
  })
})
