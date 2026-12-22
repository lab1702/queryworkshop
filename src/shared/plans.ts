/**
 * Query plans: reading what DuckDB reports about a plan, and working out
 * where each operator goes in the picture of it.
 */
import type { PlanNode, QueryPlan } from './protocol'
import { dollarTagAt, isBlank, isWordChar, lineCommentEnd, trimBlanks, trimBlanksStart } from './tokens'

/** One statement of a batch, and where in the batch its text begins. */
export interface StatementPiece {
  text: string
  start: number
  /** Where in the batch it is over: behind its semicolon, which may be lines below its text, or else where its text ends. */
  stop: number
  /** Where in the batch its last word or sign ends, before the comments that follow it in its text. */
  codeEnd: number
}

/** The text of each statement of a batch: see `statementPieces`. */
export function splitStatements(sql: string): string[] {
  return statementPieces(sql).map((piece) => piece.text)
}

/**
 * Splits a batch into its statements, at the semicolons that are not inside a
 * string, quoted name or comment. Pieces with nothing in them but comments are
 * dropped. It follows DuckDB's rules closely, but whoever uses a piece must
 * still check that DuckDB sees one statement in it.
 */
export function statementPieces(sql: string): StatementPiece[] {
  const statements: StatementPiece[] = []
  const length = sql.length
  let start = 0
  let hasToken = false
  let codeEnd = 0
  let i = 0
  const flush = (end: number): void => {
    if (hasToken) {
      const piece = sql.slice(start, end)
      const text = trimBlanks(piece)
      const from = start + piece.length - trimBlanksStart(piece).length
      statements.push({ text, start: from, stop: end < length ? end + 1 : from + text.length, codeEnd })
    }
    start = end + 1
    hasToken = false
  }
  while (i < length) {
    const ch = sql[i]
    const next = sql[i + 1]
    if (ch === ';') {
      flush(i)
      i++
    } else if (ch === '-' && next === '-') {
      i = lineCommentEnd(sql, i)
    } else if (ch === '/' && next === '*') {
      // Block comments nest.
      let depth = 1
      i += 2
      while (i < length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++
          i += 2
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--
          i += 2
        } else i++
      }
    } else if (ch === "'" || ch === '"' || ch === '`') {
      // DuckDB takes a name in backticks too.
      // In E'...' a backslash takes the next character with it. Only when the E is a word of its own:
      // after `äe` the quote starts a plain string, as it does for DuckDB, which takes a letter outside
      // ASCII for a letter of the name.
      const escapes = ch === "'" && /[eE]/.test(sql[i - 1] ?? '') && !isWordChar(sql[i - 2] ?? '')
      hasToken = true
      i++
      while (i < length) {
        if (escapes && sql[i] === '\\') i += 2
        else if (sql[i] === ch && sql[i + 1] === ch) i += 2
        else if (sql[i] === ch) break
        else i++
      }
      i = codeEnd = Math.min(i + 1, length)
    } else if (ch === '$') {
      const tag = dollarTagAt(sql, i)
      if (tag !== null) {
        const end = sql.indexOf(tag, i + tag.length)
        i = end === -1 ? length : end + tag.length
      } else i++
      hasToken = true
      codeEnd = i
    } else {
      i++
      if (!isBlank(ch)) {
        hasToken = true
        codeEnd = i
      }
    }
  }
  flush(length)
  return statements
}

/** The statement without the comments and the blanks DuckDB skips in front of it. */
function body(statement: string): string {
  let rest = statement
  for (;;) {
    const trimmed = trimBlanksStart(rest)
    if (trimmed.startsWith('--')) {
      rest = trimmed.slice(lineCommentEnd(trimmed, 0))
    } else if (trimmed.startsWith('/*')) {
      let depth = 1
      let i = 2
      while (i < trimmed.length && depth > 0) {
        if (trimmed.startsWith('/*', i)) {
          depth++
          i += 2
        } else if (trimmed.startsWith('*/', i)) {
          depth--
          i += 2
        } else i++
      }
      rest = trimmed.slice(i)
    } else return trimmed
  }
}

/** Where in a statement its first word is, after the comments and blanks in front of it. */
export function codeStart(statement: string): number {
  return statement.length - body(statement).length
}

/** The word a statement starts with, in lower case. */
export function firstWord(statement: string): string {
  return /^[A-Za-z_]+/.exec(body(statement))?.[0].toLowerCase() ?? ''
}

/**
 * The words a statement starts with, in lower case, up to `count` of them; with the comments
 * and blanks between them skipped. They end at the first thing that is not a word.
 */
export function leadingWords(statement: string, count: number): string[] {
  const words: string[] = []
  let rest = body(statement)
  while (words.length < count) {
    const word = /^[A-Za-z_]+/.exec(rest)?.[0]
    if (word === undefined) break
    words.push(word.toLowerCase())
    rest = body(rest.slice(word.length))
  }
  return words
}

/** Statements DuckDB cannot explain. */
const NOT_ESTIMATED = new Set(['attach', 'detach', 'export', 'import', 'pragma', 'load', 'install', 'checkpoint', 'comment'])

/** What asking for the estimated plan of a statement comes to. */
export type Estimate =
  | { kind: 'plan'; sql: string }
  /** A statement that has no plan. `word` is what it starts with, in as many words as it takes to tell. */
  | { kind: 'skip'; word: string }
  /**
   * `USE`, or a `SET` of the schema or the search path: what follows would be
   * planned in another database or schema than it will run in.
   */
  | { kind: 'use' }

/**
 * The options DuckDB takes in the brackets of an EXPLAIN. It refuses any other, so a bracket
 * that opens with another word opens the statement, as in `EXPLAIN (DESCRIBE t)`.
 */
const EXPLAIN_OPTIONS = new Set(['analyze', 'analyse', 'format'])

/**
 * What follows the options of an EXPLAIN, as in `EXPLAIN (ANALYZE, FORMAT 'json')`,
 * or null when `sql` does not start with any: a bracket may also open the query itself.
 */
function afterOptions(sql: string): string | null {
  if (!sql.startsWith('(')) return null
  let rest = body(sql.slice(1))
  for (;;) {
    const name = /^[a-z_]+/i.exec(rest)
    if (!name || !EXPLAIN_OPTIONS.has(name[0].toLowerCase())) return null
    rest = body(rest.slice(name[0].length))
    // An option may have a value: a word, a number, a string or a name in double quotes.
    const value = /^(?:[a-z_]+|\d+|'[^']*'|"[^"]*")/i.exec(rest)
    if (value) rest = body(rest.slice(value[0].length))
    if (rest.startsWith(')')) return rest.slice(1)
    if (!rest.startsWith(',')) return null
    rest = body(rest.slice(1))
  }
}

/** True for `SET schema`, `SET search_path` and a `RESET` of either, which do what `USE` does. */
function setsSchema(sql: string): boolean {
  let rest = sql
  const word = (): string => {
    const found = /^[A-Za-z_]+/.exec(rest)?.[0] ?? ''
    rest = body(rest.slice(found.length))
    return found.toLowerCase()
  }
  const first = word()
  if (first !== 'set' && first !== 'reset') return false
  let name = word()
  if (name === 'session' || name === 'local' || name === 'global') name = word()
  return name === 'schema' || name === 'search_path'
}

export function estimateOf(statement: string): Estimate {
  let sql = body(statement)
  // The plan of an EXPLAIN is the plan of what it explains. Comments may stand between its words.
  const explain = /^explain\b/i.exec(sql)
  if (explain) {
    sql = body(sql.slice(explain[0].length))
    // DuckDB takes either spelling.
    const analyze = /^analy[sz]e\b/i.exec(sql)
    if (analyze) sql = body(sql.slice(analyze[0].length))
    sql = body(afterOptions(sql) ?? sql)
  }
  const word = /^[A-Za-z_]+/.exec(sql)?.[0].toLowerCase() ?? ''
  if (word === 'use' || setsSchema(sql)) return { kind: 'use' }
  if (NOT_ESTIMATED.has(word)) return { kind: 'skip', word: word.toUpperCase() }
  // Any other COPY has a plan. DuckDB turns this one into a PRAGMA, and its error for one speaks of that.
  const copied = leadingWords(sql, 3).join(' ')
  if (copied === 'copy from database') return { kind: 'skip', word: copied.toUpperCase() }
  return { kind: 'plan', sql }
}

/** Operators DuckDB puts around every plan, which say nothing about the query. */
const WRAPPERS = new Set(['RESULT_COLLECTOR', 'EXPLAIN_ANALYZE', 'EXECUTE'])
const ESTIMATE = 'Estimated Cardinality'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

function text(value: Json): string {
  if (Array.isArray(value)) return value.map(text).join('\n')
  if (value !== null && typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function count(value: Json | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null
  return Number(value)
}

function readNode(raw: Json, actual: boolean): PlanNode {
  const node = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const extra = node.extra_info
  const info = extra !== null && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}
  const children = Array.isArray(node.children) ? node.children : []
  return {
    name: typeof node.name === 'string' && node.name.trim() !== '' ? node.name.trim() : 'UNKNOWN',
    details: Object.entries(info)
      .filter(([key]) => key !== ESTIMATE)
      .map(([key, value]) => ({ key, value: text(value) })),
    estimatedRows: count(info[ESTIMATE]),
    rows: actual ? count(node.intermediate_rows ?? node.operator_cardinality) : null,
    seconds: actual && typeof (node.timing ?? node.operator_timing) === 'number' ? ((node.timing ?? node.operator_timing) as number) : null,
    children: children.map((child) => readNode(child, actual))
  }
}

const sumOfRows = (nodes: PlanNode[]): number | null =>
  nodes.reduce<number | null>((sum, { rows }) => (sum === null || rows === null ? null : sum + rows), 0)

/**
 * A plan with the counts that DuckDB gives as 0 because it does not take them, and not because no row came, put right
 * where the plan tells what they are, and else left out. Any other 0 is what it says.
 */
function corrected(node: PlanNode): PlanNode {
  const children = node.children.map(corrected)
  const { rows } = node
  if (node.name === 'POSITIONAL_SCAN') {
    // It reads its inputs itself: DuckDB never runs them, and does not estimate them either.
    return { ...node, children: children.map((child) => ({ ...child, estimatedRows: null, rows: null, seconds: null })) }
  }
  if (node.name === 'MERGE_INTO' && children.length > 1) {
    const [input, ...actions] = children
    // With a RETURNING it passes on the rows of its actions, and counts them there only. Without one it gives the
    // number of rows it changed, as one row, and its actions say 0 however many rows they were given.
    if (rows === 0) return { ...node, rows: sumOfRows(actions), children }
    const silent = (action: PlanNode): boolean => action.rows === 0 && action.children.some((given) => given.rows !== 0)
    return { ...node, children: [input, ...actions.map((action) => (silent(action) ? { ...action, rows: null } : action))] }
  }
  if (rows !== 0 || children.length === 0) return { ...node, children }
  // What comes out of a UNION is all that goes in, as a HASH_GROUP_BY after it takes out what is there twice.
  // DuckDB has no operator run for it, so there is no time either.
  if (node.name === 'UNION') return { ...node, rows: sumOfRows(children), seconds: node.seconds === 0 ? null : node.seconds, children }
  // The first input of a CTE is what it keeps, and the last the query that uses it, whose rows are what comes out.
  if (node.name === 'CTE') return { ...node, rows: children[children.length - 1].rows, children }
  return { ...node, children }
}

/** Steps past the operators that wrap every plan, to the first that belongs to the query. */
function unwrap(node: PlanNode): PlanNode {
  let current = node
  while (WRAPPERS.has(current.name) && current.children.length === 1) current = current.children[0]
  return current
}

function single(roots: Json | undefined, actual: boolean): PlanNode {
  if (!Array.isArray(roots) || roots.length === 0) throw new Error('DuckDB returned a plan with nothing in it.')
  // Several roots do not happen in practice; if they do, show them all under one.
  if (roots.length === 1) return unwrap(readNode(roots[0], actual))
  const children = roots.map((root) => unwrap(readNode(root, actual)))
  return { name: 'PLAN', details: [], estimatedRows: null, rows: null, seconds: null, children }
}

/** The plan in the answer to `EXPLAIN (FORMAT JSON)`. */
export function planFromExplain(json: string, sql: string): QueryPlan {
  return { actual: false, sql, seconds: null, root: single(JSON.parse(json) as Json, false) }
}

/** The plan in a profile DuckDB wrote after running a query, with what each operator really did. */
export function planFromProfile(json: string, fallbackSql: string): QueryPlan {
  const profile = JSON.parse(json) as { [key: string]: Json }
  const query = profile.query
  const facts = query !== null && typeof query === 'object' && !Array.isArray(query) ? query : {}
  // DuckDB gives the statement with the semicolon that ended it.
  const sql = typeof facts.sql === 'string' ? trimBlanks(trimBlanks(facts.sql).replace(/;$/, '')) : ''
  return {
    actual: true,
    sql: sql !== '' ? sql : fallbackSql,
    seconds: typeof facts.total_time === 'number' ? facts.total_time : null,
    root: corrected(single(profile.operator ?? profile.children, true))
  }
}

export interface PlacedNode {
  node: PlanNode
  /** Position in the list `layoutPlan` returns. */
  id: number
  /** Distance from the root: the root is in column 0, its inputs in column 1. */
  column: number
  row: number
  /** `id` of the operator this one feeds, or null for the root. */
  parent: number | null
}

export interface PlanLayout {
  nodes: PlacedNode[]
  columns: number
  rows: number
}

/**
 * Places a plan as SSMS draws one: the result on the left, each operator's
 * inputs to its right, the first input on the operator's own row and the
 * others below it.
 */
export function layoutPlan(root: PlanNode): PlanLayout {
  const nodes: PlacedNode[] = []
  let nextRow = 0
  let columns = 0
  const place = (node: PlanNode, column: number, parent: number | null): number => {
    const placed: PlacedNode = { node, id: nodes.length, column, row: 0, parent }
    nodes.push(placed)
    columns = Math.max(columns, column + 1)
    if (node.children.length === 0) placed.row = nextRow++
    else {
      const rows = node.children.map((child) => place(child, column + 1, placed.id))
      placed.row = rows[0]
    }
    return placed.row
  }
  place(root, 0, null)
  return { nodes, columns, rows: nextRow }
}

/** `HASH_JOIN` as "Hash Join". */
export function operatorTitle(name: string): string {
  return name
    .split(/[_\s]+/)
    .filter((word) => word !== '')
    .map((word) => word[0].toUpperCase() + word.slice(1).toLowerCase())
    .join(' ')
}

/** What an operator works on, when the plan says: a table, a function, a kind of join. */
export function operatorSubject(node: PlanNode): string {
  for (const key of ['Table', 'Function', 'CTE Name', 'Join Type', 'Text']) {
    const found = node.details.find((detail) => detail.key === key)
    if (found && found.value.trim() !== '') return found.value.split('\n')[0]
  }
  return ''
}

/** A time in seconds, in the unit that suits its size. */
export function formatSeconds(seconds: number): string {
  // Not a time at all: nothing to show.
  if (Number.isNaN(seconds) || seconds === Infinity) return ''
  if (seconds <= 0) return '0 ms'
  // Each unit is tried on the rounded number, so 999.6 ms is "1.00 s" and not "1000 ms".
  const micros = Math.max(1, Math.round(seconds * 1_000_000))
  if (micros < 1000) return `${micros} µs`
  const tenths = (seconds * 1000).toFixed(1)
  const millis = Number(tenths) < 100 ? tenths : (seconds * 1000).toFixed(0)
  if (Number(millis) < 1000) return `${millis} ms`
  const hundredths = seconds.toFixed(2)
  if (Number(hundredths) < 60) return `${hundredths} s`
  const whole = Math.round(seconds)
  return `${Math.floor(whole / 60)} min ${whole % 60} s`
}

/** The time spent in all operators of a plan together, which the shares are of. */
export function operatorSeconds(root: PlanNode): number {
  return (root.seconds ?? 0) + root.children.reduce((sum, child) => sum + operatorSeconds(child), 0)
}

/** The operator that took the most time, the first of them when several did. Null for a plan without times. */
export function slowestOperator(nodes: PlacedNode[]): PlacedNode | null {
  let slowest: PlacedNode | null = null
  for (const placed of nodes) if ((placed.node.seconds ?? 0) > (slowest?.node.seconds ?? 0)) slowest = placed
  return slowest
}
