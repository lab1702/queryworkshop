// Which statement Execute Statement runs, by where the cursor is.
import { describe, expect, it } from 'vitest'
import { scriptStatements, statementAt } from '../src/shared/statementAt'

/** The text of the statement at the | in a script, which is not part of it. */
const at = (marked: string): string | null => {
  const cursor = marked.indexOf('|')
  const script = marked.slice(0, cursor) + marked.slice(cursor + 1)
  const span = statementAt(script, cursor)
  return span && script.slice(span.start, span.end)
}

describe('the statement the cursor is in', () => {
  it('is the one around it, at its start, in its middle and at its end', () => {
    for (const marked of ['select 1;\n|select\n 2;\nselect 3', 'select 1;\nselect\n| 2;\nselect 3', 'select 1;\nselect\n 2|;\nselect 3']) {
      expect(at(marked)).toBe('select\n 2')
    }
  })

  it('is on a line of several the one the cursor touches, the one it stands before rather than after', () => {
    expect(at('select 1;|select 2')).toBe('select 2')
    expect(at('sel|ect 1; select 2')).toBe('select 1')
    expect(at('select 1; | select 2')).toBe('select 1')
  })

  it('is between two the one that ends on the line, or else the next', () => {
    expect(at('select 1;|\nselect 2')).toBe('select 1')
    expect(at('select 1; -- fir|st\nselect 2')).toBe('select 1')
    expect(at('select 1;\n|\nselect 2')).toBe('select 2')
    expect(at('select 1;\n-- wh|y; and how\nselect 2')).toBe('select 2')
    expect(at('|\n\n/* one; */\nselect 1; select 2')).toBe('select 1')
  })

  it('is the one a semicolon on a later line ends, up to and behind that semicolon', () => {
    for (const marked of [
      'select 1\n;|\nselect 2\n;',
      'select 1\n|;\nselect 2\n;',
      'select 1\n|\n;\nselect 2',
      'select 1\r\n;|\r\nselect 2',
      'select 0;\nselect 1\n; -- do|ne\nselect 2',
      'select 0\nGO\nselect 1\n;|\nselect 2'
    ]) {
      expect(at(marked), marked).toBe('select 1')
    }
    expect(at('select 1\n-- why; not|\n;\nselect 2')).toBe('select 1\n-- why; not')
    expect(at('select 1\n;|select 2')).toBe('select 2')
    expect(at('select 1\n;\n|select 2')).toBe('select 2')
    expect(at('select 1\n;\n|\nselect 2')).toBe('select 2')
  })

  it('is the next one where the semicolon begins the line of that, as in ;WITH, and on the lines above it', () => {
    const next = 'with x as (select 1) select * from x'
    for (const marked of [
      `delete from t\n|;${next}`,
      `delete from t\n;|${next}`,
      `delete from t\n  | ; ${next}`,
      `delete from t\n|\n;${next}`,
      `delete from t\r\n|\r\n;${next};\r\nselect 2`,
      `delete from t -- all\n|\n;${next}`,
      `delete from t\n\n-- the re|port; now\n;${next}`,
      `delete from t\n|/* a */ ; /* b */ ${next}`,
      `select 0\nGO\ndelete from t\n|;${next}`
    ]) {
      expect(at(marked), marked).toBe(next)
    }
    for (const marked of [`delete from t|\n;${next}`, `delete from t  |\n\n;${next}`, `delete| from t\n;${next}`]) {
      expect(at(marked), marked).toBe('delete from t')
    }
    expect(at(`delete from t -- a|ll\n;${next}`)).toBe('delete from t -- all')
    expect(at(`delete from t where a = 'x\n|;' ;${next}`)).toBe("delete from t where a = 'x\n;'")
    // Not where it only has a comment after it, or ends a line of the one above.
    expect(at(`delete from t\n|; -- done\n${next}`)).toBe('delete from t')
    expect(at(`delete from t\n|; /* done\n*/ ${next}`)).toBe('delete from t')
    expect(at(`delete from t\nwhere a = $$x$$|;${next}`)).toBe('delete from t\nwhere a = $$x$$')
  })

  it('is the last one after all of them, and none in a script without any', () => {
    expect(at('select 1;\nselect 2;\n\n\n|')).toBe('select 2')
    expect(at('-- only; this\n|')).toBeNull()
    expect(at('|')).toBeNull()
  })

  it('goes by GO lines, and not by what is in a string, a name or a comment', () => {
    expect(at("select 'a;\nGO\n|b';\nselect 2")).toBe("select 'a;\nGO\nb'")
    expect(at('select 1\nGO\nselect| 2\nGO\nselect 3')).toBe('select 2')
    expect(at('select 1\n|GO\nselect 2')).toBe('select 2')
    expect(at('select 1 /* ; */ as "a;b", $$;$$ |as c; select 2')).toBe('select 1 /* ; */ as "a;b", $$;$$ as c')
  })

  it('is found where lines end in CRLF', () => {
    const script = 'select 1;\r\nGO\r\n\r\n-- two\r\nselect\r\n  2;\r\nselect 3'
    expect(scriptStatements(script).map(({ start, end }) => script.slice(start, end))).toEqual(['select 1', 'select\r\n  2', 'select 3'])
    expect(at('select 1;\r\n|\r\nselect 2')).toBe('select 2')
  })
})
