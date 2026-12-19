export interface Batch {
  sql: string
  /** 1-based line of the script where this batch starts. */
  startLine: number
}

/** A piece of a script: a batch, or the `GO` line between two batches. */
export type ScriptPart =
  | { kind: 'batch'; sql: string; startLine: number; hasCode: boolean }
  | { kind: 'separator'; text: string }

/** A line holding only `GO`, optionally followed by `;` or a line comment. */
const GO_LINE = /^[ \t]*GO[ \t]*;?[ \t]*(--.*)?$/i
const DOLLAR_QUOTE = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/
const IDENTIFIER_CHAR = /[A-Za-z0-9_$]/
const BLANK_CHAR = /[\s;]/

/** `escaped` is an `E'...'` string, where a backslash escapes the next character. */
type ScanState = 'normal' | 'single' | 'escaped' | 'double' | 'block' | 'dollar'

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
 * without a statement. Joining the parts' text with newlines gives the script
 * back, which is what reformatting needs.
 */
export function splitScript(script: string): ScriptPart[] {
  const parts: ScriptPart[] = []
  const lines = script.split(/\r?\n/)

  let state: ScanState = 'normal'
  let blockDepth = 0
  let dollarTag = ''
  let current: string[] = []
  let currentStart = 1
  let hasCode = false

  const flush = (nextStart: number): void => {
    if (current.length > 0) {
      parts.push({ kind: 'batch', sql: current.join('\n'), startLine: currentStart, hasCode })
    }
    current = []
    currentStart = nextStart
    hasCode = false
  }

  lines.forEach((line, index) => {
    if (state === 'normal' && GO_LINE.test(line)) {
      flush(index + 2)
      parts.push({ kind: 'separator', text: line })
      return
    }
    current.push(line)

    let i = 0
    while (i < line.length) {
      const ch = line[i]
      const next = line[i + 1]
      if (state === 'normal') {
        if (ch === '-' && next === '-') break
        if (ch === '/' && next === '*') {
          state = 'block'
          blockDepth = 1
          i += 2
          continue
        }
        if (!BLANK_CHAR.test(ch)) hasCode = true
        if (ch === "'") {
          const prefix = line[i - 1]
          const isEscapeString =
            (prefix === 'e' || prefix === 'E') && (i < 2 || !IDENTIFIER_CHAR.test(line[i - 2]))
          state = isEscapeString ? 'escaped' : 'single'
        } else if (ch === '"') {
          state = 'double'
        } else if (ch === '$' && (i === 0 || !IDENTIFIER_CHAR.test(line[i - 1]))) {
          const match = DOLLAR_QUOTE.exec(line.slice(i))
          if (match) {
            state = 'dollar'
            dollarTag = match[0]
            i += dollarTag.length
            continue
          }
        }
        i++
      } else if (state === 'single' || state === 'double' || state === 'escaped') {
        const quote = state === 'double' ? '"' : "'"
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
  })

  flush(lines.length + 1)
  return parts
}

export function joinScript(parts: ScriptPart[]): string {
  return parts.map((part) => (part.kind === 'batch' ? part.sql : part.text)).join('\n')
}
