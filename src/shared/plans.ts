/**
 * Query plans: reading what DuckDB reports about a plan, and working out
 * where each operator goes in the picture of it.
 */
import type { PlanNode, QueryPlan } from './protocol'

/**
 * Splits a batch into its statements, at the semicolons that are not inside a
 * string, quoted name or comment. Pieces with nothing in them but comments are
 * dropped. It follows DuckDB's rules closely, but whoever uses a piece must
 * still check that DuckDB sees one statement in it.
 */
export function splitStatements(sql: string): string[] {
  const statements: string[] = []
  const length = sql.length
  let start = 0
  let hasToken = false
  let i = 0
  const flush = (end: number): void => {
    if (hasToken) statements.push(sql.slice(start, end).trim())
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
      // A line ends at either kind of line break.
      const rest = sql.slice(i).search(/[\r\n]/)
      i = rest === -1 ? length : i + rest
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
    } else if (ch === "'" || ch === '"') {
      // In E'...' a backslash takes the next character with it.
      const escapes = ch === "'" && /[eE]/.test(sql[i - 1] ?? '') && !/[A-Za-z0-9_$]/.test(sql[i - 2] ?? '')
      hasToken = true
      i++
      while (i < length) {
        if (escapes && sql[i] === '\\') i += 2
        else if (sql[i] === ch && sql[i + 1] === ch) i += 2
        else if (sql[i] === ch) break
        else i++
      }
      i++
    } else if (ch === '$') {
      const tag = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(sql.slice(i, i + 80))?.[0]
      // A tag only starts a string where a word could not continue: `a$b$` is a name.
      if (tag && !/[A-Za-z0-9_$\u0080-\uffff]/.test(sql[i - 1] ?? '')) {
        const end = sql.indexOf(tag, i + tag.length)
        i = end === -1 ? length : end + tag.length
      } else i++
      hasToken = true
    } else {
      if (!/\s/.test(ch)) hasToken = true
      i++
    }
  }
  flush(length)
  return statements
}

/** The statement without the comments and blanks in front of it. */
function body(statement: string): string {
  let rest = statement
  for (;;) {
    const trimmed = rest.trimStart()
    if (trimmed.startsWith('--')) {
      const end = trimmed.search(/[\r\n]/)
      rest = end === -1 ? '' : trimmed.slice(end)
    } else if (trimmed.startsWith('/*')) {
      let depth = 1
      let i = 2
      while (i < trimmed.length && depth > 0) {
        if (trimmed.startsWith('/*', i)) (depth++, (i += 2))
        else if (trimmed.startsWith('*/', i)) (depth--, (i += 2))
        else i++
      }
      rest = trimmed.slice(i)
    } else return trimmed
  }
}

/** The word a statement starts with, in lower case. */
export function firstWord(statement: string): string {
  return /^[A-Za-z_]+/.exec(body(statement))?.[0].toLowerCase() ?? ''
}

/** Statements DuckDB cannot explain. */
const NOT_ESTIMATED = new Set(['attach', 'detach', 'export', 'import', 'pragma', 'load', 'install', 'checkpoint'])

/** What asking for the estimated plan of a statement comes to. */
export type Estimate =
  | { kind: 'plan'; sql: string }
  /** A statement that has no plan. `word` is what it starts with. */
  | { kind: 'skip'; word: string }
  /** `USE`: what follows would be planned in another database than it will run in. */
  | { kind: 'use' }

export function estimateOf(statement: string): Estimate {
  let sql = body(statement)
  // The plan of an EXPLAIN is the plan of what it explains.
  const explain = /^explain\b\s*(?:analyze\b\s*)?/i.exec(sql)
  if (explain) {
    sql = sql.slice(explain[0].length)
    // Options, as in `EXPLAIN (ANALYZE, FORMAT JSON)`; a bracket may also open the query itself.
    const options = /^\(\s*(?!(?:select|from|values|with|table)\b)[a-z_]+(?:\s+[a-z_]+)?(?:\s*,\s*[a-z_]+(?:\s+[a-z_]+)?)*\s*\)/i.exec(sql)
    if (options) sql = sql.slice(options[0].length)
    sql = body(sql)
  }
  const word = /^[A-Za-z_]+/.exec(sql)?.[0].toLowerCase() ?? ''
  if (word === 'use') return { kind: 'use' }
  if (NOT_ESTIMATED.has(word)) return { kind: 'skip', word: word.toUpperCase() }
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
  const sql = typeof facts.sql === 'string' ? facts.sql.trim().replace(/;$/, '').trimEnd() : ''
  return {
    actual: true,
    sql: sql !== '' ? sql : fallbackSql,
    seconds: typeof facts.total_time === 'number' ? facts.total_time : null,
    root: single(profile.operator ?? profile.children, true)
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
  if (seconds >= 60) return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`
  if (seconds >= 1) return `${seconds.toFixed(2)} s`
  if (seconds >= 0.001) return `${(seconds * 1000).toFixed(seconds >= 0.1 ? 0 : 1)} ms`
  if (seconds > 0) return `${Math.max(1, Math.round(seconds * 1_000_000))} µs`
  return '0 ms'
}

/** The time spent in all operators of a plan together, which the shares are of. */
export function operatorSeconds(root: PlanNode): number {
  return (root.seconds ?? 0) + root.children.reduce((sum, child) => sum + operatorSeconds(child), 0)
}
