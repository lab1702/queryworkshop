import { LINE_BLANKS, blockCommentEnd, dollarTagAt, isBlank, isQuote, lineCommentEnd, quotedEnd } from './tokens'
import type { PieceLine, ScriptPlace } from './protocol'

export interface Batch {
  sql: string
  /** 1-based line of the script where this batch starts. */
  startLine: number
}

/**
 * A piece of a script: a batch, or the `GO` line between two batches. `end`
 * is the line ending after the part's last line, as it was typed: empty where
 * the script ends.
 */
export type ScriptPart =
  | { kind: 'batch'; sql: string; startLine: number; hasCode: boolean; end: string }
  | { kind: 'separator'; text: string; end: string }

/** A line holding only `GO`, optionally followed by `;` or a line comment, and the ending of that line. */
const GO_LINE = new RegExp(`([${LINE_BLANKS}]*GO[${LINE_BLANKS}]*;?[${LINE_BLANKS}]*(?:--.*)?)(\\r?\\n|$)`, 'iy')

/**
 * Splits a script on `GO` lines, the SSMS batch separator. DuckDB itself has
 * no such keyword; statements inside a batch are separated by DuckDB's own
 * parser. A `GO` inside a string, quoted identifier or block comment is text,
 * not a separator. Batches with no statement in them (blank, or only comments
 * and semicolons) are dropped, because DuckDB rejects them.
 */
export function splitBatches(script: string): Batch[] {
  const batches: Batch[] = []
  for (const part of splitScript(script)) {
    if (part.kind === 'batch' && part.hasCode) batches.push({ sql: part.sql, startLine: part.startLine })
  }
  return batches
}

/**
 * Like `splitBatches`, but keeps everything: the `GO` lines and the batches
 * without a statement. Every line keeps the ending it came with, so a line
 * break inside a string reaches DuckDB as it was typed, and `joinScript` gives
 * the script back exactly, which is what reformatting needs.
 */
export function splitScript(script: string): ScriptPart[] {
  const parts: ScriptPart[] = []
  const length = script.length
  // Where the batch at hand begins, and on which line.
  let start = 0
  let startLine = 1
  let hasCode = false
  let i = 0

  while (i < length) {
    // Strings, names in quotes and block comments are stepped over whole, so a line that begins in one is not looked at.
    // A carriage return on its own ends a line comment, as it does for DuckDB, but does not start a new line here.
    if (i === 0 || script[i - 1] === '\n') {
      GO_LINE.lastIndex = i
      const go = GO_LINE.exec(script)
      if (go) {
        const batch = script.slice(start, i)
        if (batch !== '') {
          const end = batch.endsWith('\r\n') ? '\r\n' : '\n'
          parts.push({ kind: 'batch', sql: batch.slice(0, -end.length), startLine, hasCode, end })
        }
        parts.push({ kind: 'separator', text: go[1], end: go[2] })
        i = start = GO_LINE.lastIndex
        startLine += batch.split('\n').length
        hasCode = false
        continue
      }
    }
    const ch = script[i]
    if (script.startsWith('--', i)) {
      i = lineCommentEnd(script, i)
    } else if (script.startsWith('/*', i)) {
      const end = blockCommentEnd(script, i)
      i = end === -1 ? length : end
    } else {
      if (ch !== ';' && !isBlank(ch)) hasCode = true
      const tag = dollarTagAt(script, i)
      if (isQuote(ch)) {
        const end = quotedEnd(script, i)
        i = end === -1 ? length : end
      } else if (tag !== null) {
        const end = script.indexOf(tag, i + tag.length)
        i = end === -1 ? length : end + tag.length
      } else {
        i++
      }
    }
  }

  // Behind a `GO` line that has an ending there is one more line, which is empty where the script ends.
  if (parts.at(-1)?.end !== '') parts.push({ kind: 'batch', sql: script.slice(start), startLine, hasCode, end: '' })
  return parts
}

/** Puts the parts back together, each followed by the line ending it had. */
export function joinScript(parts: ScriptPart[]): string {
  return parts.map((part) => (part.kind === 'batch' ? part.sql : part.text) + part.end).join('')
}

/** The place in the script of one in the text run or formatted, given where its pieces begin: see `PieceLine`. */
export function scriptPlace({ line, column }: ScriptPlace, pieces: PieceLine[] | undefined): ScriptPlace {
  const piece = pieces?.findLast((candidate) => candidate.line <= line)
  if (!piece) return { line, column }
  // Only the first line of a piece can lack its beginning.
  return { line: piece.script + line - piece.line, column: line === piece.line ? column + (piece.column ?? 1) - 1 : column }
}

/** The line of the script that a line of the text run or formatted is. */
export function scriptLine(line: number, pieces: PieceLine[] | undefined): number {
  return scriptPlace({ line, column: 1 }, pieces).line
}

/** What is said in front of an error that names no line: which statement of the script it is of. */
export const statementAtLine = (line: number): string => `Statement starting at line ${line}:`
