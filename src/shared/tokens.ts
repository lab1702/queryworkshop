/**
 * A small SQL scanner, used to check that reformatting changed nothing but
 * layout. It is not a parser: it only needs to split text into the same
 * tokens DuckDB would, well enough to notice two tokens being fused, one being
 * split, or anything being lost.
 */

export interface Scan {
  /**
   * Tokens in order, without whitespace and comments. Words and numbers are lower-cased.
   * Between two strings in single quotes there is a `CONTINUED` wherever a line ends.
   */
  tokens: string[]
  /** True when the text ends inside a string, quoted identifier or block comment. */
  open: boolean
}

/**
 * What DuckDB takes for blanks, words, dollar tags and the end of a line
 * comment. Every scanner of SQL in this directory goes by these definitions,
 * so they cannot come to disagree.
 *
 * The Unicode spaces DuckDB reads as a space, as the inside of a character
 * class. Text pasted from a web page often holds a non-breaking space.
 */
export const UNICODE_SPACES = '\\u00a0\\u2000-\\u200b\\u202f\\u205f\\u2060\\u3000\\ufeff'
/** The blanks that do not end a line, as the inside of a character class. */
export const LINE_BLANKS = ` \\t\\v\\f${UNICODE_SPACES}`
const BLANKS = `${LINE_BLANKS}\\r\\n`

const BLANK = new RegExp(`[${BLANKS}]`)
/** A letter outside ASCII counts as a letter of a name, unless it is one of the spaces. */
const LETTER = `[^\\u0000-\\u007f${UNICODE_SPACES}]`
const WORD = new RegExp(`(?:[A-Za-z_]|${LETTER})(?:[A-Za-z0-9_$]|${LETTER})*`, 'y')
const NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y
const DOLLAR_TAG = new RegExp(`\\$(?:(?:[A-Za-z_]|${LETTER})(?:[A-Za-z0-9_]|${LETTER})*)?\\$`, 'y')
const WORD_CHAR = new RegExp(`[A-Za-z0-9_$]|${LETTER}`)
const LINE_END = /[\r\n]/g

function matchAt(pattern: RegExp, text: string, index: number): string | null {
  pattern.lastIndex = index
  return pattern.exec(text)?.[0] ?? null
}

/** True for a character DuckDB skips between tokens. */
export function isBlank(ch: string): boolean {
  return BLANK.test(ch)
}

/**
 * `text` without the blanks DuckDB skips at its start. JavaScript's own
 * trimStart() keeps U+200B and U+2060, which DuckDB skips, and drops U+2028,
 * U+2029 and U+1680, which DuckDB does not.
 */
export function trimBlanksStart(text: string): string {
  let start = 0
  while (start < text.length && isBlank(text[start])) start++
  return text.slice(start)
}

/** `text` without the blanks DuckDB skips at either end, as trimBlanksStart has them. */
export function trimBlanks(text: string): string {
  const rest = trimBlanksStart(text)
  let end = rest.length
  while (end > 0 && isBlank(rest[end - 1])) end--
  return rest.slice(0, end)
}

const ALL_BLANKS = new RegExp(`[${BLANKS}]+`, 'g')

/** `text` with every blank DuckDB skips taken out, wherever it is. */
export function withoutBlanks(text: string): string {
  return text.replace(ALL_BLANKS, '')
}

/** True for a character that can go on a name: a letter, digit, `_` or `$`. */
export function isWordChar(ch: string): boolean {
  return WORD_CHAR.test(ch)
}

/** The name or keyword that starts at `index`, if one does. */
export function wordAt(sql: string, index: number): string | null {
  return matchAt(WORD, sql, index)
}

/** Where the line comment that starts at `index` ends: at either kind of line break, or where the text does. */
export function lineCommentEnd(sql: string, index: number): number {
  LINE_END.lastIndex = index
  return LINE_END.exec(sql)?.index ?? sql.length
}

/**
 * The tag that opens a dollar-quoted string at `index`, `$$` or `$tag$`, if
 * one does. A tag only starts a string where a word could not continue:
 * `a$b$` is a name.
 */
export function dollarTagAt(sql: string, index: number): string | null {
  if (sql[index] !== '$' || isWordChar(sql[index - 1] ?? '')) return null
  return matchAt(DOLLAR_TAG, sql, index)
}

/**
 * Stands between two strings in single quotes that a line break parts. DuckDB
 * reads those as one string, and the same two on one line as a syntax error,
 * so there the line break is no layout. No token is a blank otherwise.
 */
export const CONTINUED = '\n'

/**
 * Whether the string in single quotes that ends before `index` goes on in
 * another on a later line: only blanks and line comments lie between them, and
 * a line ends there. A block comment between them makes them two.
 */
function continuedAt(sql: string, index: number): boolean {
  let lineEnded = false
  for (let i = index; i < sql.length; ) {
    const ch = sql[i]
    if (ch === '\r' || ch === '\n') {
      lineEnded = true
      i++
    } else if (isBlank(ch)) {
      i++
    } else if (ch === '-' && sql[i + 1] === '-') {
      i = lineCommentEnd(sql, i)
    } else {
      return lineEnded && ch === "'"
    }
  }
  return false
}

/** Splits a text into its tokens. Where in it each begins is put in `starts`, when that is given. */
export function scanSql(sql: string, starts?: number[]): Scan {
  const tokens: string[] = []
  const length = sql.length
  let i = 0

  while (i < length) {
    const ch = sql[i]
    const next = sql[i + 1]

    if (isBlank(ch)) {
      i++
    } else if (ch === '-' && next === '-') {
      i = lineCommentEnd(sql, i)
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
      starts?.push(i)
      if (ch === "'" && continuedAt(sql, j)) {
        tokens.push(CONTINUED)
        starts?.push(j)
      }
      i = j
    } else if (dollarTagAt(sql, i) !== null) {
      const tag = dollarTagAt(sql, i)!
      const end = sql.indexOf(tag, i + tag.length)
      if (end === -1) return { tokens, open: true }
      tokens.push(sql.slice(i, end + tag.length))
      starts?.push(i)
      i = end + tag.length
    } else {
      starts?.push(i)
      const token = wordAt(sql, i) ?? matchAt(NUMBER, sql, i)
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
