// What F5 runs after lines, or a part of one, were made a comment: what stays selected.
import { describe, expect, it } from 'vitest'
import { leftByComment, withCommentMarks } from '../src/renderer/src/commentSelections'

/** What is run where a comment command left `[` to `]` of `script` selected. */
function selected(script: string): string {
  const place = (index: number, text: string) => {
    const before = text.slice(0, index).split('\n')
    return { line: before.length, column: before.at(-1)!.length + 1 }
  }
  const text = script.replace(/[[\]]/g, '')
  const start = place(script.indexOf('['), text)
  const end = place(script.indexOf(']') - 1, text)
  const lines = text.split('\n')
  const range = withCommentMarks(
    { startLineNumber: start.line, startColumn: start.column, endLineNumber: end.line, endColumn: end.column },
    (line) => lines[line - 1]
  )
  const offset = (line: number, column: number): number => lines.slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0) + column - 1
  return text.slice(offset(range.startLineNumber, range.startColumn), offset(range.endLineNumber, range.endColumn))
}

describe('what is run of what a comment command left selected', () => {
  it('has the mark of its first line in it', () => {
    expect(selected('-- [delete from t;\n-- select 1]')).toBe('-- delete from t;\n-- select 1')
    expect(selected('  -- [delete from t]')).toBe('-- delete from t')
  })

  it('has it also where only a later part of the line was selected, all of which is a comment now', () => {
    expect(selected('-- select 1; [delete from t]')).toBe('-- select 1; delete from t')
  })

  it('has the marks of a block comment in it', () => {
    expect(selected('select 1; /* [delete from t] */')).toBe('/* delete from t */')
  })

  it('is what is selected where that is no comment, has its mark already, or is nothing', () => {
    expect(selected('delete from t; [select 1]')).toBe('select 1')
    expect(selected('[-- delete from t]')).toBe('-- delete from t')
    expect(selected('-- []delete from t')).toBe('')
  })

  it('is told by the command that left it from what the user selects, which is a way to run a comment', () => {
    expect(leftByComment('editor.action.commentLine')).toBe(true)
    expect(leftByComment('editor.action.blockComment')).toBe(true)
    for (const source of ['mouse', 'keyboard', null, undefined]) expect(leftByComment(source)).toBe(false)
  })
})
