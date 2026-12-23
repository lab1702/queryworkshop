/**
 * The hint for two statements with no semicolon between them, as SQL Server takes them. DuckDB stops at the second,
 * where nothing is wrong, or one word later where it could take its first word for an alias.
 */
import type { DuckDBConnection } from '@duckdb/node-api'
import { statementPieces } from '../shared/plans'
import { isBlank, isWordChar, scanSql, wordAt } from '../shared/tokens'
import { isName } from './hintTokens'
import { scanPlaced } from './placedTokens'
import { setsForSqlServer } from './sqlServerStatements'

const words = (list: string): Set<string> => new Set(list.split(' '))
const TRANSACTION = words('transaction tran work')

/**
 * The words that begin a statement, each with what tells from the tokens after it that it does so here: the same word can
 * be a name, or belong to the statement before it, as WITH does in `FROM orders` and then `WITH (NOLOCK)`.
 */
const STARTS: Record<string, (after: string[]) => boolean> = {
  select: ([next]) => next !== undefined && next !== ')' && next !== ',',
  insert: ([next]) => next === 'into' || next === 'or',
  // The table may have a schema, a database and another name in front of its SET.
  update: (after) => after[0] !== 'set' && after.slice(1, 8).includes('set'),
  delete: ([next]) => next === 'from',
  merge: ([next]) => next === 'into',
  truncate: ([next]) => next === 'table',
  create: ([next]) => CREATED.has(next),
  drop: ([next]) => DROPPED.has(next),
  alter: ([next]) => DROPPED.has(next),
  with: ([next, following]) => next === 'recursive' || (next !== '(' && (following === 'as' || following === '(')),
  use: (after) => endsAfter(after, after[1] === '.' ? 3 : 1),
  begin: (after) => endsAfter(after, TRANSACTION.has(after[0]) ? 1 : 0),
  commit: (after) => endsAfter(after, TRANSACTION.has(after[0]) ? 1 : 0),
  rollback: (after) => endsAfter(after, TRANSACTION.has(after[0]) ? 1 : 0),
  set: (after) => ['variable', '@'].includes(after[0]) || setsForSqlServer(after) || (isName(after[0]) && ['=', 'to'].includes(after[1])),
  show: (after) => endsAfter(after, after[0] === 'all' ? 2 : pastName(after)),
  describe: (after) => QUERIES.has(after[0]) || endsAfter(after, pastName(after)),
  summarize: (after) => QUERIES.has(after[0]) || endsAfter(after, pastName(after)),
  explain: ([next]) => next === 'analyze' || QUERIES.has(next) || CHANGES.has(next),
  copy: (after) => (after[0] === '(' || isName(after[0])) && (after.includes('to') || after.includes('from')),
  attach: ([next]) => next === 'database' || next === 'if' || next === 'or' || next?.startsWith("'"),
  detach: (after) => after[0] === 'database' || after[0] === 'if' || endsAfter(after, 1),
  pragma: ([next]) => isName(next),
  call: ([next, following]) => isName(next) && (following === '(' || following === '.'),
  // Not DuckDB's own: that it does not have them is said once the statement before them has ended.
  declare: ([next]) => next === '@',
  exec: ([next]) => isName(next),
  execute: ([next]) => isName(next),
  if: ([next]) => next === 'exists' || next === 'not' || next === '@' || isName(next),
  print: ([next]) => next === '@' || next?.startsWith("'") || isName(next)
}
const QUERIES = words('select with from values (')
const CHANGES = words('insert update delete merge create')
const DROPPED = words('table view schema index macro function sequence type database')
const CREATED = new Set([...DROPPED, ...words('or temp temporary unique')])

/** How many tokens the name takes that they begin with, with that of its schema and database. */
function pastName(tokens: string[]): number {
  let count = 1
  while (tokens[count] === '.' && tokens[count + 1] !== undefined) count += 2
  return count
}

/** Whether a statement is over after `count` of its tokens: nothing comes after them, or what begins another. */
function endsAfter(tokens: string[], count: number): boolean {
  const next = tokens[count]
  return tokens.length >= count && (next === undefined || next === ';' || Object.hasOwn(STARTS, next))
}

/** Where the word begins that ends right before `at`, but for blanks; -1 where that is no word. */
function wordBefore(sql: string, at: number): number {
  let end = at
  while (end > 0 && isBlank(sql[end - 1])) end--
  let start = end
  while (start > 0 && isWordChar(sql[start - 1])) start--
  return start === end || end === at ? -1 : start
}

/** Whether a character is the first of its line that is no blank, with a line before it. */
function beginsLine(sql: string, at: number): boolean {
  let index = at
  while (index > 0 && isBlank(sql[index - 1])) {
    if (/[\r\n]/.test(sql[--index])) return true
  }
  return false
}

/**
 * The hint for an error at character `at` of `sql`, or null when no semicolon is missing there: that is only so where a
 * statement begins on a line of its own, and DuckDB itself takes what is in front of it for a whole one.
 */
export async function semicolonHint(connection: DuckDBConnection, error: string, sql: string, at: number): Promise<string | null> {
  if (!error.startsWith('Parser Error: syntax error at or near "')) return null
  for (const start of [at, wordBefore(sql, at)]) {
    const word = start === -1 ? undefined : wordAt(sql, start)?.toLowerCase()
    if (word === undefined || !Object.hasOwn(STARTS, word) || !beginsLine(sql, start)) continue
    if (!STARTS[word](scanSql(sql.slice(start + word.length)).tokens)) continue
    const before = scanSql(sql.slice(0, start))
    const last = before.tokens.at(-1)
    // DuckDB takes a list that ends in a comma, but whoever wrote it had more to come. An EXISTS with no bracket after
    // it is a name to DuckDB, and to its writer hardly ever.
    if (before.open || last === undefined || last === ';' || last === ',' || last === 'exists') continue
    const statement = statementPieces(sql.slice(0, start)).at(-1)?.text
    if (statement === undefined) continue
    // DuckDB also takes the FROM of a query before its SELECT.
    if (word === 'select' && scanSql(statement).tokens[0] === 'from') continue
    const read = await connection.extractStatements(statement).catch(() => null)
    if (read?.count === 1) {
      return `DuckDB needs a semicolon between statements: if ${word.toUpperCase()} begins a new one here, put ; at the end of the one before it.`
    }
  }
  return null
}

/**
 * The COMMIT, ROLLBACK or BEGIN on a last line of its own that DuckDB took for another name of what is before it, in a
 * statement that ran for want of a semicolon: the word, and where it is in the statement. Null where there is none.
 */
export async function swallowedWord(connection: DuckDBConnection, text: string): Promise<{ word: string; at: number } | null> {
  // Most statements have none, and are not looked at any further.
  if (!/\b(?:commit|rollback|begin)\b/i.test(text)) return null
  const { tokens, starts } = scanPlaced(text)
  const word = tokens.at(-1) ?? ''
  const at = starts.at(-1) ?? 0
  if (!['commit', 'rollback', 'begin'].includes(word) || !beginsLine(text, at)) return null
  if (tokens.length < 2 || [',', '.', 'as'].includes(tokens.at(-2)!)) return null
  const read = await connection.extractStatements(text.slice(0, at)).catch(() => null)
  return read?.count === 1 ? { word: word.toUpperCase(), at } : null
}
