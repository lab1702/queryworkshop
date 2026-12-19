/**
 * A small SQL scanner, used to check that reformatting changed nothing but
 * layout. It is not a parser: it only needs to split text into the same
 * tokens DuckDB would, well enough to notice two tokens being fused, one being
 * split, or anything being lost.
 */

export interface Scan {
  /** Tokens in order, without whitespace and comments. Words and numbers are lower-cased. */
  tokens: string[]
  /** True when the text ends inside a string, quoted identifier or block comment. */
  open: boolean
}

const WORD = /[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*/y
const NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y
const DOLLAR_TAG = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y
const WORD_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/

function matchAt(pattern: RegExp, text: string, index: number): string | null {
  pattern.lastIndex = index
  return pattern.exec(text)?.[0] ?? null
}

export function scanSql(sql: string): Scan {
  const tokens: string[] = []
  const length = sql.length
  let i = 0

  while (i < length) {
    const ch = sql[i]
    const next = sql[i + 1]

    if (/\s/.test(ch)) {
      i++
    } else if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i)
      i = end === -1 ? length : end
    } else if (ch === '/' && next === '*') {
      let depth = 1
      i += 2
      while (i < length && depth > 0) {
        if (sql.startsWith('/*', i)) {
          depth++
          i += 2
        } else if (sql.startsWith('*/', i)) {
          depth--
          i += 2
        } else {
          i++
        }
      }
      if (depth > 0) return { tokens, open: true }
    } else if (ch === "'" || ch === '"') {
      // E'...' strings escape with a backslash; the E was scanned as the previous word.
      const escapes = ch === "'" && /[eE]/.test(sql[i - 1] ?? '') && tokens.at(-1) === 'e'
      let j = i + 1
      let closed = false
      while (j < length) {
        if (escapes && sql[j] === '\\') {
          j += 2
        } else if (sql[j] !== ch) {
          j++
        } else if (sql[j + 1] === ch) {
          j += 2
        } else {
          j++
          closed = true
          break
        }
      }
      if (!closed) return { tokens, open: true }
      tokens.push(sql.slice(i, j))
      i = j
    } else if (ch === '$' && !WORD_CHAR.test(sql[i - 1] ?? '') && matchAt(DOLLAR_TAG, sql, i)) {
      const tag = matchAt(DOLLAR_TAG, sql, i)!
      const end = sql.indexOf(tag, i + tag.length)
      if (end === -1) return { tokens, open: true }
      tokens.push(sql.slice(i, end + tag.length))
      i = end + tag.length
    } else {
      const token = matchAt(WORD, sql, i) ?? matchAt(NUMBER, sql, i)
      if (token) {
        tokens.push(token.toLowerCase())
        i += token.length
      } else {
        tokens.push(ch)
        i++
      }
    }
  }
  return { tokens, open: false }
}

/** True when two pieces of SQL differ only in whitespace, comments and letter case outside quotes. */
export function sameTokens(a: string, b: string): boolean {
  const left = scanSql(a)
  const right = scanSql(b)
  return (
    left.open === right.open &&
    left.tokens.length === right.tokens.length &&
    left.tokens.every((token, index) => token === right.tokens[index])
  )
}
