/** Which statement of a script the cursor is in, for running that one alone. */
import { splitScript } from './batches'
import { codeStart, statementPieces } from './plans'

/** Where a statement is in a script: from its first word on, without the comments above it or its semicolon. */
export interface StatementSpan {
  start: number
  end: number
}

/** The statements of a script, split as the engine splits it: on `GO` lines, and then on semicolons. */
export function scriptStatements(script: string): StatementSpan[] {
  const spans: StatementSpan[] = []
  let batchStart = 0
  for (const part of splitScript(script)) {
    if (part.kind === 'batch') {
      for (const { text, start } of statementPieces(part.sql)) {
        const from = batchStart + start
        spans.push({ start: from + codeStart(text), end: from + text.length })
      }
    }
    batchStart += (part.kind === 'batch' ? part.sql : part.text).length + part.end.length
  }
  return spans
}

/**
 * The statement a cursor at character `cursor` is in. Between two statements it is the one that ends on the cursor's
 * line, as when the cursor is still behind the semicolon just typed or in a comment there, or else the next, as from
 * the comment above it; after the last statement it is that one. Null for a script without any.
 */
export function statementAt(script: string, cursor: number): StatementSpan | null {
  const spans = scriptStatements(script)
  const within = spans.findLast(({ start, end }) => start <= cursor && cursor <= end)
  if (within) return within
  const lineStart = Math.max(script.lastIndexOf('\n', cursor - 1), script.lastIndexOf('\r', cursor - 1)) + 1
  const before = spans.findLast(({ end }) => end < cursor)
  if (before && before.end >= (cursor === 0 ? 0 : lineStart)) return before
  return spans.find(({ start }) => start > cursor) ?? before ?? null
}
