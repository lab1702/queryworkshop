/** Which statement of a script the cursor is in, for running that one alone. */
import { splitScript } from './batches'
import { codeStart, statementPieces } from './plans'

/** Where a statement is in a script: from its first word on, without the comments above it or its semicolon. */
export interface StatementSpan {
  start: number
  end: number
  /**
   * Where the statement is over for a cursor: behind its semicolon, where it has one. A semicolon that begins the line
   * of the next statement, as in `;WITH`, belongs to that one for whoever reads the script, with the lines above it.
   * The statement is then over where its last word ends.
   */
  stop: number
}

const LINE_BREAK = /[\r\n]/

/** The statements of a script, split as the engine splits it: on `GO` lines, and then on semicolons. */
export function scriptStatements(script: string): StatementSpan[] {
  const spans: StatementSpan[] = []
  let batchStart = 0
  for (const part of splitScript(script)) {
    if (part.kind === 'batch') {
      const pieces = statementPieces(part.sql).map((piece) => ({ ...piece, code: piece.start + codeStart(piece.text) }))
      for (const [index, { text, start, stop, codeEnd, code }] of pieces.entries()) {
        const next = pieces[index + 1]
        const leadsNext =
          next !== undefined && LINE_BREAK.test(part.sql.slice(codeEnd, stop)) && !LINE_BREAK.test(part.sql.slice(stop, next.code))
        spans.push({
          start: batchStart + code,
          end: batchStart + start + text.length,
          stop: batchStart + (leadsNext ? codeEnd : stop)
        })
      }
    }
    batchStart += (part.kind === 'batch' ? part.sql : part.text).length + part.end.length
  }
  return spans
}

/**
 * The statement a cursor at character `cursor` is in, up to its semicolon, also one on a line of its own: were that
 * between two statements, the one after it would be run there, which may change data. Between two statements it is the
 * one that ends on the cursor's line, as when the cursor is still behind the semicolon just typed or in a comment
 * there, or else the next, as from the comment above it; after the last statement it is that one. Null for a script
 * without any.
 */
export function statementAt(script: string, cursor: number): StatementSpan | null {
  const spans = scriptStatements(script)
  const within = spans.findLast(({ start, stop }) => start <= cursor && cursor <= stop)
  if (within) return within
  const lineStart = Math.max(script.lastIndexOf('\n', cursor - 1), script.lastIndexOf('\r', cursor - 1)) + 1
  const before = spans.findLast(({ stop }) => stop < cursor)
  if (before && before.stop >= (cursor === 0 ? 0 : lineStart)) return before
  return spans.find(({ start }) => start > cursor) ?? before ?? null
}
