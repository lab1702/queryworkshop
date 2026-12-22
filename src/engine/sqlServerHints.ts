/**
 * Hints for the T-SQL that people coming from SQL Server type from habit and DuckDB does not know. Its own error then
 * says little, or names another function. The list is short on purpose, and a hint is only given where both the error
 * and the script at the error's place are what that habit makes: a wrong hint is worse than none.
 */
import { scanSql } from '../shared/tokens'

/** The words of a SELECT that TOP comes after. */
const BEFORE_TOP = new Set(['select', 'distinct', 'all'])
/** What text is compared with or put in, by the last character of the operator, or the word. */
const BEFORE_VALUE = new Set(['=', '<', '>', '|', 'like', 'ilike', 'then', 'else'])
const NUMBER = /^\d+$/
/** A name as SQL Server has it in brackets: words, and not a list or an index. */
const BRACKETED = /^[\p{L}_#@][\p{L}\p{N}_$#@.-]*(?: +[\p{L}\p{N}_$#@.-]+)*$/u

/** What a list or a query in brackets has in it, and a name hardly ever. */
const NO_NAME = /^(?:select|distinct|not) |^case when | (?:for|as|from|where|and|or|is|in|like) | (?:asc|desc)$/i

/** An error at a character of the script, with the tokens on both sides of that place. */
interface At {
  error: string
  sql: string
  at: number
  before: string[]
  after: string[]
}

/** The LIMIT for a TOP whose number is at `index` of the tokens; null for WITH TIES, for which there is none. */
function limit(tokens: string[], index: number): string | null {
  const [next, following] = tokens.slice(index + (tokens[index + 1] === ')' ? 2 : 1))
  if (next === 'with' && following === 'ties') return null
  return `DuckDB has no TOP: put LIMIT ${tokens[index]}${next === 'percent' ? '%' : ''} at the end of the query.`
}

function top({ error, before, after }: At): string | null {
  const unknown = /^Catalog Error: Scalar Function with name top does not exist!/i.test(error)
  if (!unknown && !error.startsWith('Parser Error: ')) return null
  const tokens = [...before, ...after]
  // DuckDB is at the number, or takes TOP (10) for a function: it is then at that, or at what comes next but one.
  const from = before.length
  for (let index = from; index >= Math.max(1, from - 5); index--) {
    if (tokens[index] !== 'top' || !BEFORE_TOP.has(tokens[index - 1])) continue
    const number = tokens[index + 1] === '(' ? index + 2 : index + 1
    if (!NUMBER.test(tokens[number] ?? '')) return null
    // With no brackets it is the number itself that DuckDB does not take.
    if (number === index + 1 ? from !== number : tokens[number + 1] !== ')') return null
    return limit(tokens, number)
  }
  return null
}

function brackets({ error, sql, at }: At): string | null {
  if (!error.startsWith('Parser Error: syntax error')) return null
  const line = sql.slice(0, at + 1).split(/[\r\n]/).at(-1)!
  const found = line.lastIndexOf('[')
  if (found === -1 || line.includes(']', found)) return null
  const open = at + 1 - line.length + found
  const name = /^[^\]\r\n]*(?=\])/.exec(sql.slice(open + 1))?.[0]
  if (name === undefined || !BRACKETED.test(name) || scanSql(sql.slice(0, open)).open) return null
  if (NO_NAME.test(name)) return null
  if (open === at) return `DuckDB has names in double quotes and not in brackets: "${name}".`
  // Inside the brackets DuckDB was reading a list, which two words in a row end: a name, or a comma was left out.
  if (!name.includes(' ')) return null
  return `DuckDB takes [${name}] for a list, which has commas. If it is a name, write it in double quotes: "${name}".`
}

function getDate({ error, after }: At): string | null {
  if (!/^Catalog Error: Scalar Function with name getdate does not exist!/i.test(error)) return null
  return after[0] === 'getdate' && after[1] === '(' ? 'DuckDB has no GETDATE: use now(), or current_date for the date alone.' : null
}

function isNull({ error, after }: At): string | null {
  if (!/^Catalog Error: Scalar Function with name isnull does not exist!/i.test(error)) return null
  if (after[0] !== 'isnull' || after[1] !== '(') return null
  // With one argument, as other databases have it, it is a test and gives no other value.
  let depth = 0
  for (const token of after.slice(1)) {
    if (token === '(' || token === '[' || token === '{') depth++
    else if (token === ')' || token === ']' || token === '}') depth--
    else if (token === ',' && depth === 1) return 'DuckDB has no ISNULL: use coalesce(value, replacement).'
    if (depth === 0) return null
  }
  return null
}

function plus({ error, after }: At): string | null {
  const types = /^Binder Error: (?:No function matches the given name and argument types '|Could not choose a best candidate function for the function call ")\+\((\w+), (\w+)\)/.exec(error)
  const text = new Set(['VARCHAR', 'STRING_LITERAL'])
  // Of text and a number, it may be the number that is meant to be added.
  if (!types || after[0] !== '+' || !text.has(types[1]) || !text.has(types[2])) return null
  return 'DuckDB joins text with || and not with +.'
}

function declare({ error, sql, at }: At): string | null {
  if (!/^Parser Error: syntax error at or near "declare"/i.test(error)) return null
  const [, name, type] = /^declare\s+@(\w+)\s+(?:as\s+)?(\w+)/i.exec(sql.slice(at)) ?? []
  if (name === undefined || type.toLowerCase() === 'table') return null
  return `DuckDB has no DECLARE: write SET VARIABLE ${name} = ..., and getvariable('${name}') where its value is used.`
}

function tran({ error, before }: At): string | null {
  if (!/^Parser Error: syntax error at or near "tran"/i.test(error)) return null
  const word = before.at(-1)?.toUpperCase()
  if (word !== 'BEGIN' && word !== 'COMMIT' && word !== 'ROLLBACK') return null
  return `DuckDB has no TRAN: write ${word} TRANSACTION, or just ${word}.`
}

function doubleQuotes({ error, sql, at, before }: At): string | null {
  const unknown = /^Binder Error: Referenced column "[^\n]*" (not found in FROM clause|was not found because the FROM clause is missing)/.exec(error)
  const name = /^"((?:[^"\r\n]|"")+)"/.exec(sql.slice(at))?.[1]
  if (!unknown || name === undefined) return null
  // In a list of values, what is in front of the list says what it is.
  let index = before.length - 1
  while (before[index] === ',' || /^["']/.test(before[index] ?? '')) index--
  const inList = before[index] === '(' && before[index - 1] === 'in'
  if (!unknown[1].startsWith('was') && !inList && !BEFORE_VALUE.has(before.at(-1) ?? '')) return null
  const text = name.replaceAll('""', '"').replaceAll("'", "''")
  return `DuckDB takes "${name}" for the name of a column. If it is text, write it in single quotes: '${text}'.`
}

const HINTS = [top, brackets, getDate, isNull, plus, declare, tran, doubleQuotes]

/** The hint for an error DuckDB gives at character `at` of `sql`, or null when it is not surely one of these. */
export function sqlServerHint(error: string, sql: string, at: number): string | null {
  const before = scanSql(sql.slice(0, at))
  if (before.open) return null
  // How the engine came by an error of the parser is in front of it.
  const place = { error: error.replace(/^Failed to extract statements: /, ''), sql, at, before: before.tokens, after: scanSql(sql.slice(at)).tokens }
  for (const hint of HINTS) {
    const found = hint(place)
    if (found !== null) return found
  }
  return null
}

/**
 * An error with a hint of the app's own, which begins with "Hint:" as nothing of DuckDB's does. It comes last, but
 * before a list of candidate functions, which can be longer than the pane and would leave it out of sight.
 */
export function withHint(error: string, hint: string | null): string {
  if (hint === null) return error
  const candidates = error.indexOf('\n\tCandidate functions:')
  if (candidates === -1) return `${error}\n\nHint: ${hint}`
  return `${error.slice(0, candidates)}\nHint: ${hint}${error.slice(candidates)}`
}
