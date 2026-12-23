import { LINE_BLANKS, dollarTagAt, isBlank, isWordChar } from './tokens'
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

/** A line holding only `GO`, optionally followed by `;` or a line comment. */
const GO_LINE = new RegExp(`^[${LINE_BLANKS}]*GO[${LINE_BLANKS}]*;?[${LINE_BLANKS}]*(--.*)?$`, 'i')

/** `escaped` is an `E'...'` string, where a backslash escapes the next character. */
type ScanState = 'normal' | 'single' | 'escaped' | 'double' | 'backtick' | 'block' | 'dollar'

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
  // The capture keeps the line endings: lines at the even places, each followed by its own ending.
  const pieces = script.split(/(\r?\n)/)
  const lineCount = (pieces.length + 1) / 2

  let state: ScanState = 'normal'
  let blockDepth = 0
  let dollarTag = ''
  // The lines of the batch so far, each but the last with its ending.
  let current: string | null = null
  // The ending of the line before this one.
  let lastEnd = ''
  let currentStart = 1
  let hasCode = false

  const flush = (nextStart: number): void => {
    if (current !== null) {
      parts.push({ kind: 'batch', sql: current, startLine: currentStart, hasCode, end: lastEnd })
    }
    current = null
    currentStart = nextStart
    hasCode = false
  }

  for (let index = 0; index < lineCount; index++) {
    const line = pieces[index * 2]
    const end = pieces[index * 2 + 1] ?? ''
    if (state === 'normal' && GO_LINE.test(line)) {
      flush(index + 2)
      parts.push({ kind: 'separator', text: line, end })
      continue
    }
    current = current === null ? line : current + lastEnd + line
    lastEnd = end

    let i = 0
    while (i < line.length) {
      const ch = line[i]
      const next = line[i + 1]
      if (state === 'normal') {
        if (ch === '-' && next === '-') {
          // The comment runs to the end of the line. A carriage return on its own ends it too,
          // as it does for DuckDB, though it does not start a new line here.
          const end = line.indexOf('\r', i)
          if (end === -1) break
          i = end
          continue
        }
        if (ch === '/' && next === '*') {
          state = 'block'
          blockDepth = 1
          i += 2
          continue
        }
        if (ch !== ';' && !isBlank(ch)) hasCode = true
        if (ch === "'") {
          // E'...' only when the E is a word of its own: after `äe` the quote starts a plain string,
          // as it does for DuckDB and for the other scanners, which take a letter outside ASCII for a letter.
          const prefix = line[i - 1]
          const isEscapeString = (prefix === 'e' || prefix === 'E') && (i < 2 || !isWordChar(line[i - 2]))
          state = isEscapeString ? 'escaped' : 'single'
        } else if (ch === '"') {
          state = 'double'
        } else if (ch === '`') {
          state = 'backtick'
        } else if (ch === '$') {
          const tag = dollarTagAt(line, i)
          if (tag !== null) {
            state = 'dollar'
            dollarTag = tag
            i += dollarTag.length
            continue
          }
        }
        i++
      } else if (state === 'single' || state === 'double' || state === 'backtick' || state === 'escaped') {
        const quote = state === 'double' ? '"' : state === 'backtick' ? '`' : "'"
        if (state === 'escaped' && ch === '\\') {
          i += 2
          continue
        }
        if (ch === quote) {
          if (next === quote) {
            i += 2
            continue
          }
          state = 'normal'
        }
        i++
      } else if (state === 'block') {
        if (ch === '/' && next === '*') {
          blockDepth++
          i += 2
        } else if (ch === '*' && next === '/') {
          blockDepth--
          i += 2
          if (blockDepth === 0) state = 'normal'
        } else {
          i++
        }
      } else if (line.startsWith(dollarTag, i)) {
        state = 'normal'
        i += dollarTag.length
      } else {
        i++
      }
    }
  }

  flush(lineCount + 1)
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
