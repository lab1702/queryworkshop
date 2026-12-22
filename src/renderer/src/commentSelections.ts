/** What F5 runs of what is selected once lines, or a part of the script, have been made a comment. */

/** A selection, with its start before its end. */
export interface SelectedRange {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}

/** Monaco's commands that make a comment of what is selected, or take one away. */
const COMMENT_COMMANDS = new Set([
  'editor.action.commentLine',
  'editor.action.addCommentLine',
  'editor.action.removeCommentLine',
  'editor.action.blockComment'
])

/** Whether a selection was left by a comment command, and not made by the user. */
export function leftByComment(source: string | null | undefined): boolean {
  return source !== null && source !== undefined && COMMENT_COMMANDS.has(source)
}

/**
 * A selection that a comment command left, or Undo or Redo of one, with the mark of its comment in it. Monaco
 * leaves the mark out, and what is selected is what F5 runs: the first line would be run though it is shown as a
 * comment. Only what is run is widened, and not the selection: taking the comment away again must leave selected
 * what was. Not for a selection the user makes: selecting the text of a comment is a way to run it.
 */
export function withCommentMarks<Range extends SelectedRange>(range: Range, lineText: (line: number) => string): Range | SelectedRange {
  const { startLineNumber, startColumn, endLineNumber, endColumn } = range
  if (startLineNumber === endLineNumber && startColumn === endColumn) return range
  const first = lineText(startLineNumber)
  // Also for a selection from further on in the line, all of which is a comment.
  const mark = first.search(/\S/)
  if (first.startsWith('--', mark) && startColumn > mark + 1) return { startLineNumber, startColumn: mark + 1, endLineNumber, endColumn }
  const open = /\/\*\s?$/.exec(first.slice(0, startColumn - 1))
  const close = /^\s?\*\//.exec(lineText(endLineNumber).slice(endColumn - 1))
  if (!open || !close) return range
  return { startLineNumber, startColumn: open.index + 1, endLineNumber, endColumn: endColumn + close[0].length }
}
