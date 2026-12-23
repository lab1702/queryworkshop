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

/** Every operator of a plan. */
const operatorsOf = (node: PlanNode): PlanNode[] => [node, ...node.children.flatMap(operatorsOf)]

const detailOf = (node: PlanNode, key: string): string | undefined => node.details.find((detail) => detail.key === key)?.value

/** Gives each scan of a CTE the name of that CTE, of which DuckDB says there only the number it has in the plan. */
function nameScans(root: PlanNode): PlanNode {
  const operators = operatorsOf(root)
  const names = new Map<string, string>()
  for (const node of operators) {
    const [index, name] = [detailOf(node, 'Table Index'), detailOf(node, 'CTE Name')]
    if (index !== undefined && name !== undefined) names.set(index, name)
  }
  for (const node of operators) {
    const name = names.get(detailOf(node, 'CTE Index') ?? '')
    if (name !== undefined && detailOf(node, 'CTE Name') === undefined) node.details.unshift({ key: 'CTE Name', value: name })
  }
  return root
}

/** The operators that write every row they are given. */
const WRITES = new Set(['INSERT', 'BATCH_INSERT', 'CREATE_TABLE_AS', 'BATCH_CREATE_TABLE_AS', 'COPY_TO_FILE', 'BATCH_COPY_TO_FILE'])
/** Those that may be given a row more than once, or one they leave as it is. */
const CHANGES = new Set(['UPDATE', 'DELETE', 'MERGE_INTO'])

/**
 * The rows of an operator that changes data or writes it, which without a RETURNING passes on its count alone, as one
 * row: those it was given, where that is how many it changed, and else none. `changed` is how many rows DuckDB says
 * the statement changed, for the operator that did it.
 */
function changedRows({ name, rows }: PlanNode, given: number | null, changed: number | undefined): number | null {
  if (rows !== 1 || !(WRITES.has(name) || CHANGES.has(name))) return rows
  if (changed !== undefined) return given === changed ? given : null
  // One row it was given is one it passes on or counts, and either way it is 1.
  return WRITES.has(name) || given === 1 ? given : null
}

const sumOfRows = (nodes: PlanNode[]): number | null =>
  nodes.reduce<number | null>((sum, { rows }) => (sum === null || rows === null ? null : sum + rows), 0)

/**
 * A plan with the counts that DuckDB gives as 0 because it does not take them, and not because no row came, put right
 * where the plan tells what they are, and else left out. Any other 0 is what it says. So are those of what changes data:
 * see `changedRows`, which `changed` is for.
 */
function corrected(node: PlanNode, changed?: number): PlanNode {
  // Around a statement that changes data there is no more than its WITH, whose last input it is.
  const within = node.name === 'CTE' ? node.children.length - 1 : -1
  const children = node.children.map((child, index) => corrected(child, index === within ? changed : undefined))
  const rows = changedRows(node, children[0]?.rows ?? null, changed)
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
    return { ...node, rows, children: [input, ...actions.map((action) => (silent(action) ? { ...action, rows: null } : action))] }
  }
  if (rows !== 0 || children.length === 0) return { ...node, rows, children }
  // These give no rows and count none, however many they were given.
  if (node.name === 'CREATE_INDEX' || node.name === 'EXPORT') return { ...node, rows: null, children }
  // What comes out of a UNION is all that goes in, as a HASH_GROUP_BY after it takes out what is there twice.
  // DuckDB has no operator run for it, so there is no time either.
  if (node.name === 'UNION') return { ...node, rows: sumOfRows(children), seconds: node.seconds === 0 ? null : node.seconds, children }
  // The first input of a CTE is what it keeps, and the last the query that uses it, whose rows are what comes out.
  if (node.name === 'CTE') return { ...node, rows: children[children.length - 1].rows, children }
  return { ...node, rows, children }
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
  return { actual: false, sql, seconds: null, root: nameScans(single(JSON.parse(json) as Json, false)) }
}

/**
 * The plan in a profile DuckDB wrote after running a query, with what each operator really did. `written` is the
 * statement as the script has it, where that is known: DuckDB's own text of a PIVOT is one that nobody wrote. `changed`
 * is how many rows it changed, of a statement that gives no more than that.
 */
export function planFromProfile(json: string, written: string | undefined, changed?: number): QueryPlan {
  const profile = JSON.parse(json) as { [key: string]: Json }
  const query = profile.query
  const facts = query !== null && typeof query === 'object' && !Array.isArray(query) ? query : {}
  // DuckDB gives the statement with the semicolon that ended it.
  const given = typeof facts.sql === 'string' ? trimBlanks(trimBlanks(facts.sql).replace(/;$/, '')) : ''
  return {
    actual: true,
    sql: written ?? given,
    seconds: typeof facts.total_time === 'number' ? facts.total_time : null,
    root: corrected(nameScans(single(profile.operator ?? profile.children, true)), changed)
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

/** `HASH_JOIN` as "Hash Join". A scan that went by an index is told from one of all rows, which DuckDB calls `SEQ_SCAN` alike. */
export function operatorTitle(node: Pick<PlanNode, 'name' | 'details'>): string {
  const byIndex = node.name === 'SEQ_SCAN' && node.details.some(({ key, value }) => key === 'Type' && value === 'Index Scan')
  return inWords(byIndex ? 'INDEX_SCAN' : node.name)
}

function inWords(name: string): string {
  return name
    .split(/[_\s]+/)
    .filter((word) => word !== '')
    .map((word) => word[0].toUpperCase() + word.slice(1).toLowerCase())
    .join(' ')
}

/**
 * The quote that is still open at the end of a text which begins inside `open`, or outside quotes. Doubled ones close
 * and open again. One right after a letter or a digit opens nothing: DuckDB gives the names of columns without quotes,
 * and it is a sign in one, such as `don't`.
 */
function openQuote(text: string, open: string): string {
  let quote = open
  let before = ''
  for (const sign of text) {
    if (quote === '') quote = (sign === "'" || sign === '"') && !/[\p{L}\p{N}_]/u.test(before) ? sign : ''
    else if (sign === quote) quote = ''
    before = sign
  }
  return quote
}

/**
 * The entries of a value. DuckDB breaks it at every line break, those between the entries of a list and those inside
 * a quoted text alike: a quote that is open where a line ends and closed on a later one tells the two apart.
 */
export function entriesOf(value: string): string[][] {
  const lines = value.split(/\r?\n/)
  const entries: string[][] = []
  for (let at = 0; at < lines.length; at++) {
    let last = at
    let quote = openQuote(lines[at], '')
    while (quote !== '' && last < lines.length - 1) quote = openQuote(lines[++last], quote)
    // One that is never closed is no quote, but a sign in a name.
    if (quote !== '') last = at
    entries.push(lines.slice(at, last + 1))
    at = last
  }
  return entries
}

/** What DuckDB puts for a column of an operator's input, as in `#0`, but not in a quoted text. A `#[1.0]` is a column of something else. */
const COLUMN_NUMBER = /'(?:[^']|'')*'|"(?:[^"]|"")*"|(?<![\p{L}\p{N}_$])#(\d+|\[)/gu
/** A column as it is passed on, or made smaller or large again on its way, which is DuckDB's own doing. */
const PASSED_ON = /^(?:#(\d+)|(?:__internal_(?:de)?compress_\w+|CAST)\(#(\d+)(?:, -?\d+| AS [\w ]+)?\))$/

/** The column that `index` stands for in an operator fed by `input`, by name, or null where the plan does not tell. */
function columnOf(input: PlanNode | undefined, index: number): string | null {
  if (input?.name !== 'PROJECTION') return null
  const entry = detailEntries(input, 'Projections')[index]
  if (entry === undefined) return null
  const passed = PASSED_ON.exec(entry)
  return passed ? columnOf(input.children[0], Number(passed[1] ?? passed[2])) : withNames(entry, input.children[0])
}

/** An expression with the names of the columns that it has by number, or '' where one of them is not known. */
function withNames(expression: string, input: PlanNode | undefined): string {
  let known = true
  const said = expression.replace(COLUMN_NUMBER, (found: string, number: string | undefined) => {
    if (number === undefined) return found
    const name = number === '[' ? null : columnOf(input, Number(number))
    known &&= name !== null && name !== ''
    return name ?? found
  })
  return known ? said : ''
}

/** What a condition of a join compares with, and what is passed over to find it outside quotes and brackets. */
const COMPARISON = /'(?:[^']|'')*'|"(?:[^"]|"")*"|[()]| (?:=|<>|!=|<=?|>=?|IS (?:NOT )?DISTINCT FROM) /g

/**
 * A condition of a join with the names of the columns that it has by number: those before the comparison are of the
 * first input, and those after it of the second. '' where one of them is not known.
 */
function conditionWithNames(condition: string, [first, second]: PlanNode[]): string {
  let depth = 0
  const comparisons = [...condition.matchAll(COMPARISON)].filter(([sign]) => {
    if (sign === '(') depth++
    else if (sign === ')') depth--
    return depth === 0 && sign.startsWith(' ')
  })
  // Names are given without quotes, so one may look like a comparison. Without a number in it, it is said as it is.
  if (comparisons.length !== 1) return withNames(condition, undefined)
  const [{ 0: sign, index }] = comparisons
  const [before, after] = [withNames(condition.slice(0, index), first), withNames(condition.slice(index + sign.length), second)]
  return before === '' || after === '' ? '' : before + sign + after
}

const detailEntries = (node: PlanNode, key: string): string[] => {
  const value = detailOf(node, key) ?? ''
  return value.trim() === '' ? [] : entriesOf(value).map((lines) => lines.join('\n').trim())
}

/** The last part of the path or address of a file, without what an address may have after a `?`. */
const fileName = (path: string): string => {
  const plain = /^https?:/i.test(path) ? path.replace(/\?.*$/s, '') : path
  return plain.split(/[\\/]/).findLast((part) => part !== '') ?? path
}

/**
 * What an operator works on, when the plan says: a table, the files read, a CTE, a kind of join and its conditions, or
 * what it filters, groups, sorts or adds up. One entry each; '' for one that cannot be put in words.
 */
export function subjectEntries(node: PlanNode): string[] {
  const table = detailOf(node, 'Table')
  if (table !== undefined && table.trim() !== '') return [table]
  const files = detailOf(node, 'Filename(s)')
  // Of one file a comma is in its name.
  if (files !== undefined && files.trim() !== '') return (detailOf(node, 'Total Files Read') === '1' ? [files] : files.split(', ')).map(fileName)
  const called = detailOf(node, 'Function')
  // That of `read_csv` is what the operator itself is called.
  if (called !== undefined && called.trim() !== '' && called !== node.name) return [called]
  const cte = detailOf(node, 'CTE Name')
  if (cte !== undefined) return [cte]
  const join = detailOf(node, 'Join Type')
  if (join !== undefined && join.trim() !== '') {
    const conditions = [
      ...detailEntries(node, 'Conditions').map((condition) => conditionWithNames(condition, node.children)),
      // A join that looks at every pair has all of it as one condition, whose numbers do not say of which input they are.
      ...detailEntries(node, 'Condition').map((condition) => withNames(condition, undefined))
    ]
    const at = conditions.findIndex((condition) => condition !== '')
    return at === -1 ? [join] : [`${join} on ${conditions[at]}`, ...conditions.toSpliced(at, 1)]
  }
  for (const key of ['Expression', 'Groups', 'Order By', 'Aggregates', 'Action', 'Text', ...(node.name.endsWith('WINDOW') ? ['Projections'] : [])]) {
    const entries = detailEntries(node, key)
    // In the filter of an aggregate the numbers are of other columns.
    if (entries.length > 0) return entries.map((entry) => (entry.includes(' FILTER (WHERE #') ? '' : withNames(entry, node.children[0])))
  }
  return []
}

/** What an operator works on, as its box has it: the first of several, with a sign that there are more. */
export function operatorSubject(node: PlanNode): string {
  const entries = subjectEntries(node)
  const first = entries.find((entry) => entry !== '')
  return first === undefined ? '' : first + (entries.length > 1 ? ', …' : '')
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
