/**
 * What to suggest at a place in a SQL script, given the attached databases.
 *
 * This reads the text the way a person skims it, not the way DuckDB parses it:
 * it finds the statement around the cursor, the tables that statement names
 * and their aliases, and what kind of thing is expected at the cursor. Half
 * written SQL is the normal case, so nothing here may fail on it.
 */
import { foldName, sameName } from './names'
import type { CatalogColumn, CatalogDatabase, CatalogMacro, CatalogObject, Vocabulary } from './protocol'
import { LINE_BLANKS, dollarTagAt, isBlank, lineCommentEnd, wordAt } from './tokens'

export type CompletionKind = 'column' | 'table' | 'view' | 'schema' | 'database' | 'function' | 'keyword' | 'alias'

export interface CompletionItem {
  label: string
  kind: CompletionKind
  /** The text to put in the script: the name, quoted if it needs quotes. */
  insertText: string
  /** True when insertText is a snippet in which `$0` marks where the cursor goes. */
  snippet?: boolean
  detail?: string
  /** Lower comes first. */
  rank: number
}

export interface Completion {
  /** The range of the script the chosen item replaces: the word being typed. */
  from: number
  to: number
  items: CompletionItem[]
}

export interface CompletionContext {
  catalog: CatalogDatabase[]
  /** The query window's current database. */
  database: string
  vocabulary: Vocabulary
}

interface Token {
  kind: 'word' | 'quoted' | 'string' | 'number' | 'punct'
  /** A name as DuckDB sees it: a quoted identifier without its quotes. */
  value: string
  /** Lower-cased text of a word; empty for everything else, so quoted names never read as keywords. */
  word: string
  start: number
  end: number
}

const NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y
/**
 * What can follow a number, with nothing between, while the number is still
 * being typed: digit separators as in `1_000`, and an exponent with no digits
 * yet as in `1e`. NUMBER stops before these, so they lex as a word.
 */
const NUMBER_TAIL = /^(?:_[\d_]*)?(?:[eE][\d_]*)?$/
/** A line with nothing on it before GO, and nothing after it but a semicolon and a line comment. */
const BEFORE_GO = new RegExp(`^[${LINE_BLANKS}]*$`)
const AFTER_GO = new RegExp(`^[${LINE_BLANKS}]*;?[${LINE_BLANKS}]*(--.*)?\\r?$`)

function matchAt(pattern: RegExp, text: string, index: number): string | null {
  pattern.lastIndex = index
  return pattern.exec(text)?.[0] ?? null
}

/** True when sql[start..end) is all its line holds, apart from a semicolon and a line comment after it. */
function aloneOnLine(sql: string, start: number, end: number): boolean {
  const lineStart = sql.lastIndexOf('\n', start - 1) + 1
  let lineEnd = sql.indexOf('\n', end)
  if (lineEnd === -1) lineEnd = sql.length
  return BEFORE_GO.test(sql.slice(lineStart, start)) && AFTER_GO.test(sql.slice(end, lineEnd))
}

/**
 * Splits a script into tokens. `blocked` is true when `offset` is somewhere
 * names are not wanted: inside a comment, a string, a quoted name or a number.
 */
function lex(sql: string, offset: number): { tokens: Token[]; blocked: boolean } {
  const tokens: Token[] = []
  const length = sql.length
  let blocked = false
  let i = 0
  /** Inside start..end, or at the end of something that was never closed. */
  const covers = (start: number, end: number, closed: boolean): boolean =>
    offset > start && (closed ? offset < end : offset <= end)

  while (i < length) {
    const ch = sql[i]
    const next = sql[i + 1]
    if (isBlank(ch)) {
      i++
    } else if (ch === '-' && next === '-') {
      const end = lineCommentEnd(sql, i)
      // A line comment has no closing mark: its end is still inside it.
      if (covers(i + 1, end, false)) blocked = true
      i = end
    } else if (ch === '/' && next === '*') {
      let depth = 1
      let j = i + 2
      while (j < length && depth > 0) {
        if (sql.startsWith('/*', j)) {
          depth++
          j += 2
        } else if (sql.startsWith('*/', j)) {
          depth--
          j += 2
        } else {
          j++
        }
      }
      if (covers(i, j, depth === 0)) blocked = true
      i = j
    } else if (ch === "'" || ch === '"') {
      const previous = tokens.at(-1)
      const escapes = ch === "'" && previous?.word === 'e' && previous.end === i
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
      j = Math.min(j, length)
      if (covers(i, j, closed)) blocked = true
      const body = sql.slice(i + 1, closed ? j - 1 : j)
      tokens.push(
        ch === '"'
          ? { kind: 'quoted', value: body.replaceAll('""', '"'), word: '', start: i, end: j }
          : { kind: 'string', value: body, word: '', start: i, end: j }
      )
      i = j
    } else if (dollarTagAt(sql, i) !== null) {
      const tag = dollarTagAt(sql, i)!
      const close = sql.indexOf(tag, i + tag.length)
      const end = close === -1 ? length : close + tag.length
      if (covers(i, end, close !== -1)) blocked = true
      tokens.push({ kind: 'string', value: '', word: '', start: i, end })
      i = end
    } else {
      const word = wordAt(sql, i)
      const number = word ? null : matchAt(NUMBER, sql, i)
      if (word) {
        const end = i + word.length
        // "1e" and "1_00" are a number still being typed, not a number followed by a name.
        const previous = tokens.at(-1)
        if (previous?.kind === 'number' && previous.end === i && NUMBER_TAIL.test(word) && offset > i && offset <= end) {
          blocked = true
        }
        // GO alone on its line separates batches, as a semicolon separates statements.
        // Not while it is being typed: it may be the start of a longer name.
        if (word.length === 2 && /^go$/i.test(word) && !(offset > i && offset <= end) && aloneOnLine(sql, i, end)) {
          tokens.push({ kind: 'punct', value: ';', word: '', start: i, end })
        } else {
          tokens.push({ kind: 'word', value: word, word: word.toLowerCase(), start: i, end })
        }
        i = end
      } else if (number) {
        // "1." is a number still being typed, not a name followed by a dot.
        if (offset > i && offset <= i + number.length) blocked = true
        tokens.push({ kind: 'number', value: number, word: '', start: i, end: i + number.length })
        i += number.length
      } else {
        tokens.push({ kind: 'punct', value: ch, word: '', start: i, end: i + 1 })
        i++
      }
    }
  }
  return { tokens, blocked }
}

/** Words that end a table's alias position: after a table name, these are never an alias. */
const NEVER_ALIAS = new Set(
  (
    'where on join inner left right full outer cross natural semi anti asof positional group order having limit ' +
    'offset union except intersect using window qualify set values select returning sample tablesample pivot ' +
    'unpivot lateral as with from into fetch for when then else end and or not'
  ).split(' ')
)

/** Words after which a table or view is named. */
const TABLE_INTRODUCERS = new Set([
  'from',
  'join',
  'into',
  'update',
  'using',
  'table',
  'view',
  'describe',
  'summarize',
  'truncate',
  // Only where they start a statement; see pivotsTable.
  'pivot',
  'unpivot',
  'pivot_wider',
  'pivot_longer'
])

/** The words of DuckDB's PIVOT and UNPIVOT, which can start a statement or follow a table in FROM. */
const PIVOTS = new Set(['pivot', 'unpivot', 'pivot_wider', 'pivot_longer'])

/**
 * What readReference is told it follows when the table is named by a statement
 * that reads no rows of it as a query does: ALTER TABLE t, CREATE INDEX i ON t
 * and COPY t. The word after such a name is part of the statement, never an alias.
 */
const NAMES_ONLY = new Set(['alter', 'index', 'copy'])

/** Functions written with FROM inside their brackets: extract(year FROM d), trim(both ' ' FROM s). */
const FROM_INSIDE = new Set(['extract', 'trim', 'substring', 'overlay', 'position'])

/**
 * For each token, the index of the open bracket it is directly inside, or -1
 * when it is inside none. A semicolon ends every bracket still open. Worked
 * out once for the whole script: looking back from each FROM instead takes
 * seconds on one long statement with thousands of them.
 */
function enclosingBrackets(tokens: Token[]): Int32Array {
  const inside = new Int32Array(tokens.length)
  const open: number[] = []
  for (let i = 0; i < tokens.length; i++) {
    if (isPunct(tokens[i], ')')) open.pop()
    else if (isPunct(tokens[i], ';')) open.length = 0
    inside[i] = open.at(-1) ?? -1
    if (isPunct(tokens[i], '(')) open.push(i)
  }
  return inside
}

/**
 * Whether the FROM at token `index` names a table. It does not in
 * "x IS DISTINCT FROM y" or inside the brackets of extract() and its kin.
 * Nor does the UPDATE of "ON CONFLICT DO UPDATE SET" or of MERGE's
 * "THEN UPDATE SET", which changes the row at hand and names no table, nor
 * the FROM of COPY t FROM 'f.csv', which names a file (see namesFile).
 * `inside` is what `enclosingBrackets` gives for the tokens.
 */
function introducesTable(tokens: Token[], inside: Int32Array, start: number, index: number): boolean {
  if (PIVOTS.has(tokens[index].word)) return pivotsTable(tokens, inside, start, index)
  if (tokens[index].word === 'update') return !['do', 'then'].includes(tokens[index - 1]?.word ?? '')
  if (tokens[index].word !== 'from') return true
  if (namesFile(tokens, inside, start, index)) return false
  if (tokens[index - 1]?.word === 'distinct' && ['is', 'not'].includes(tokens[index - 2]?.word ?? '')) return false
  const open = inside[index]
  return open === -1 || !FROM_INSIDE.has(tokens[open - 1]?.word ?? '')
}

/**
 * Whether the FROM at token `index` is the statement's own FROM of COPY or
 * INSTALL, which names a file or a repository rather than a table: COPY t
 * FROM 'f.csv', COPY FROM DATABASE a TO b, INSTALL x FROM 'url'. What follows
 * the file is no alias: in COPY t FROM 'f.csv' DELIMITER ',', the old way of
 * writing COPY's options, DELIMITER is an option. The FROM of a query inside
 * brackets, as in COPY (SELECT * FROM t) TO 'f.csv', names a table as usual.
 */
function namesFile(tokens: Token[], inside: Int32Array, start: number, index: number): boolean {
  if (inside[index] !== inside[start]) return false
  const first = tokens[start]?.word === 'force' ? tokens[start + 1]?.word : tokens[start]?.word
  return first === 'copy' || first === 'install'
}

/**
 * Whether the PIVOT or UNPIVOT at token `index` is the statement form, as in
 * "PIVOT t ON a USING sum(b)", where the table comes right after it. It is
 * when it starts the statement, a bracket, a UNION branch or the query of
 * CREATE ... AS, or comes after a WITH list. In "FROM t PIVOT (...)" it
 * follows the table instead and names none.
 */
function pivotsTable(tokens: Token[], inside: Int32Array, start: number, index: number): boolean {
  if (index === start) return true
  const before = tokens[index - 1]
  if (isPunct(before, '(') || SET_OPERATORS.has(before.word)) return true
  // CREATE ... AS PIVOT t: the AS of the statement, not a column's as in "SELECT id AS pivot".
  if (before.word === 'as') return tokens[start]?.word === 'create' && !createHasQuery(tokens, inside, start, index - 1)
  if (['all', 'distinct'].includes(before.word) && SET_OPERATORS.has(tokens[index - 2]?.word ?? '')) return true
  if (isPunct(before, ')')) {
    // The end of a WITH query: its brackets come after AS or AS MATERIALIZED.
    const open = isPunct(tokens[index - 2], '(') ? index - 2 : inside[index - 2]
    return ['as', 'materialized'].includes(tokens[open - 1]?.word ?? '')
  }
  return false
}

/**
 * Whether the WITH at token `index` starts a list of named queries: WITH RECURSIVE,
 * or a name followed by AS, its column names or USING KEY. Not the WITH of
 * "range(3) WITH ORDINALITY AS r", "TIMESTAMP WITH TIME ZONE" or "WITH (options)".
 */
function startsWithList(tokens: Token[], index: number): boolean {
  const name = tokens[index + 1]
  if (name?.word === 'recursive') return true
  if (!name || (name.kind !== 'word' && name.kind !== 'quoted') || name.word === 'ordinality') return false
  const after = tokens[index + 2]
  return after?.word === 'as' || after?.word === 'using' || isPunct(after, '(')
}

/** Whether a SELECT or FROM comes before token `index` at the level of the CREATE statement that starts at `start`. */
function createHasQuery(tokens: Token[], inside: Int32Array, start: number, index: number): boolean {
  for (let k = start; k < index; k++) {
    if (inside[k] === inside[start] && (tokens[k].word === 'select' || tokens[k].word === 'from')) return true
  }
  return false
}

/** Words that start a clause, for telling which clause a comma belongs to. */
const CLAUSE_WORDS = new Set(
  (
    'select from where group order having limit on set values using qualify window returning by join into update ' +
    'offset partition with'
  ).split(' ')
)

/** A name defined in WITH, and the tokens of the brackets holding its query. */
interface CommonTable {
  name: string
  open: number
  /** The closing bracket, or the end of the statement while it is not typed yet. */
  close: number
  /**
   * Where the name stops meaning this query: the bracket that closes the one
   * the WITH list is in, or the end of the statement.
   */
  scopeEnd: number
  /**
   * In a WITH RECURSIVE list, the UNION that starts the part of the query
   * that reads the query itself; -1 when it has none.
   */
  recursiveFrom: number
}

/** A table named in the statement. */
interface TableReference {
  /** The name's parts as written: [table], [schema, table] or [database, schema, table]. Null for a subquery or function. */
  parts: string[] | null
  alias: string | null
  /** The names given to the first columns, as in FROM t AS x(a, b); empty when none are. */
  columnAliases: string[]
  /**
   * The index of its first token, for telling which query it belongs to; for
   * a table in a join in brackets, the index of the outermost of those brackets,
   * though never one outside brackets that have an alias of their own.
   */
  at: number
}

/** Words that start a query in brackets after FROM or JOIN, as opposed to a join in brackets. */
const QUERY_STARTS = new Set(
  'select from with values table describe summarize show pivot unpivot pivot_wider pivot_longer'.split(' ')
)

/**
 * Clause words that can never stand directly in a list or struct, being
 * reserved: met while a "[" or "{" is open, they show it was left unclosed.
 * Not WITH, which a cast to TIMESTAMP WITH TIME ZONE can hold, nor words such
 * as VALUES and SET, which can be the key of a struct.
 */
const LITERAL_ENDS = new Set(
  (
    'select from where group order having limit offset qualify window join on using returning union intersect ' +
    'except into'
  ).split(' ')
)

/** Each closing bracket and the open bracket it closes. */
const OPENERS = new Map([
  [')', '('],
  [']', '['],
  ['}', '{']
])

const isName = (token: Token | undefined): token is Token => token?.kind === 'word' || token?.kind === 'quoted'
const isPunct = (token: Token | undefined, value: string): boolean => token?.kind === 'punct' && token.value === value

/** The index of the bracket that closes the one at `open`; `end` if it is never closed. */
function closingBracket(tokens: Token[], open: number, end: number): number {
  let depth = 0
  for (let i = open; i < end; i++) {
    if (isPunct(tokens[i], '(')) depth++
    else if (isPunct(tokens[i], ')') && --depth === 0) return i
  }
  return end
}

/**
 * The UNION in the brackets from `open` to `close` after which a query of a
 * WITH RECURSIVE list reads itself, or -1 when it does not. DuckDB makes the
 * query recursive only when the last UNION or EXCEPT at the top of its
 * brackets is a UNION without BY NAME; the name then means the query in all
 * that follows it, and the table of that name in all that comes before.
 * An INTERSECT binds tighter, so one after the UNION is part of what follows.
 */
function recursiveTerm(tokens: Token[], inside: Int32Array, open: number, close: number): number {
  let found = -1
  for (let k = open + 1; k < close; k++) {
    const word = tokens[k].word
    if (inside[k] !== open || (word !== 'union' && word !== 'except')) continue
    let next = k + 1
    if (tokens[next]?.word === 'all' || tokens[next]?.word === 'distinct') next++
    found = word === 'union' && tokens[next]?.word !== 'by' ? k : -1
  }
  return found
}

/** The index after the bracket that closes the one at `open`; the end of the tokens if it is never closed. */
function skipBrackets(tokens: Token[], open: number, end: number): number {
  const close = closingBracket(tokens, open, end)
  return close === end ? end : close + 1
}

/**
 * The index after a bracketed list of names that starts at `open`, as the
 * column names of a WITH query are; -1 when the bracket holds anything else.
 * It stops at the first thing that is not a name, so calls nested in each
 * other after commas are each looked at once and not once per level.
 */
function skipNames(tokens: Token[], open: number, end: number): number {
  let i = open + 1
  while (i < end && (isName(tokens[i]) || isPunct(tokens[i], ','))) i++
  return i < end && isPunct(tokens[i], ')') ? i + 1 : -1
}

/**
 * Finds the tables a statement reads from or writes to, the names it defines
 * in WITH, the commas after which another table of a FROM list follows, and
 * the USING words after which no table does, as in PIVOT t ON a USING sum(b).
 * `typed` is the word the cursor is in, if it is in one.
 */
function readStatement(
  tokens: Token[],
  inside: Int32Array,
  start: number,
  end: number,
  reserved: Set<string>,
  typed: Token | undefined
): { references: TableReference[]; ctes: CommonTable[]; tableCommas: Set<number>; otherUsings: Set<number> } {
  const references: TableReference[] = []
  const ctes: CommonTable[] = []
  const tableCommas = new Set<number>()
  const otherUsings = new Set<number>()
  // For each bracket (-1 for none), the clause its last comma would belong to, and whether
  // a JOIN came after its last FROM: then the ON condition can be followed by ", next_table".
  // Kept while going forward, as looking back from every comma is slow on a long VALUES list.
  const clauses = new Map<number, string>()
  const joined = new Map<number, boolean>()
  // The brackets (-1 for none) whose query is a PIVOT statement, until a SELECT or FROM.
  const pivots = new Set<number>()
  // The brackets (-1 for none) whose last WITH list is WITH RECURSIVE.
  const recursive = new Set<number>()
  // The brackets open at each token, innermost last: "(" and also the "[" of a list and the "{" of a
  // struct, which `inside` does not count. A comma in a list or struct separates values, never tables.
  const literals: string[] = []
  // How many brackets of each kind `literals` holds, so that a closing bracket with none of its
  // kind open is passed over at once rather than by searching the whole of `literals`.
  const opened: Record<string, number> = { '(': 0, '[': 0, '{': 0 }
  const closeLiterals = (length: number): void => {
    while (literals.length > length) opened[literals.pop() as string]--
  }
  // The brackets after FROM or JOIN that may hold a join rather than a query: what follows them
  // starts no query. One holds a join, as in FROM (a x JOIN b y ON ...), once a JOIN is found
  // directly in it, and not in ((SELECT 1) UNION SELECT ... FROM t), which holds a query.
  const joinCandidates = new Set<number>()
  // The brackets that hold a join whose tables the query around them sees. Not those given an
  // alias, as in (a x JOIN b y ON ...) j: DuckDB then knows the tables inside by j alone.
  const joinBrackets = new Set<number>()
  // The brackets (-1 for none) with a MERGE or DELETE whose USING has not come yet.
  const awaitsSource = new Set<number>()
  const first = tokens[start]?.word
  const createsIndex = first === 'create' && tokens[tokens[start + 1]?.word === 'unique' ? start + 2 : start + 1]?.word === 'index'
  const canBeAlias = (token: Token | undefined): token is Token =>
    token?.kind === 'quoted' || (token?.kind === 'word' && !NEVER_ALIAS.has(token.word) && !reserved.has(token.word))

  /** Reads one table reference starting at `i`, after the word `introducer`, and returns the index after it. */
  const readReference = (i: number, introducer: string): number => {
    const at = i
    let parts: string[] | null = null
    // COPY (SELECT ...) TO: a query, whose own FROM names its tables.
    if (NAMES_ONLY.has(introducer) && !isName(tokens[i])) return i
    if (isPunct(tokens[i], '(')) {
      // FROM (a x JOIN b y ON ...): a join in brackets, not a subquery. Its JOIN is read as any
      // other, but its first table comes after the bracket rather than a FROM or JOIN. Brackets
      // around it, as in ((a x JOIN ...)), are stepped through here rather than by a call for
      // each, which a long run of them would take past the end of the stack. What the last
      // bracket holds is then read once: a table, or the subquery of ((SELECT ...) x JOIN ...).
      let k = i + 1
      if (k < end && !QUERY_STARTS.has(tokens[k].word)) {
        joinCandidates.add(i)
        while (k < end && isPunct(tokens[k], '(') && !QUERY_STARTS.has(tokens[k + 1]?.word ?? '')) joinCandidates.add(k++)
        readReference(k, introducer)
      }
      i = skipBrackets(tokens, i, end)
    } else if (tokens[i]?.kind === 'string' && i < end) {
      // FROM 'orders.csv' AS o: a file DuckDB reads as a table. Its columns are not known here,
      // but its alias hides a table of the same name.
      i++
    } else if (isName(tokens[i]) && i < end) {
      parts = [tokens[i].value]
      i++
      while (isPunct(tokens[i], '.') && isName(tokens[i + 1]) && i + 1 < end) {
        parts.push(tokens[i + 1].value)
        i += 2
      }
      if (NAMES_ONLY.has(introducer)) {
        // Not while the name is being typed: it may be the start of a longer one.
        if (tokens[i - 1] !== typed) references.push({ parts, alias: null, columnAliases: [], at })
        return i
      }
      if (isPunct(tokens[i], '(') && i < end) {
        // INSERT INTO t (a, b): the table, then the columns to fill. No alias follows.
        if (introducer === 'into') {
          references.push({ parts, alias: null, columnAliases: [], at })
          return skipBrackets(tokens, i, end)
        }
        // A table function such as read_csv(...): its columns are not known here.
        parts = null
        i = skipBrackets(tokens, i, end)
      }
    } else {
      return i
    }
    let alias: string | null = null
    const columnAliases: string[] = []
    if (i < end && tokens[i].word === 'as') i++
    if (i < end && canBeAlias(tokens[i])) {
      // The word being typed is not an alias yet: it may be the start of WHERE or JOIN.
      if (tokens[i] !== typed) alias = tokens[i].value
      i++
      // Column aliases: FROM t AS x(a, b). They rename the table's first columns.
      if (isPunct(tokens[i], '(') && i < end) {
        const after = skipNames(tokens, i, end)
        for (let k = i + 1; k < after - 1; k++) {
          if (isName(tokens[k]) && tokens[k] !== typed) columnAliases.push(tokens[k].value)
        }
        i = after === -1 ? skipBrackets(tokens, i, end) : after
      }
    }
    references.push({ parts, alias, columnAliases, at })
    return i
  }

  if (first === 'copy' && tokens[start + 1]?.word !== 'from') readReference(start + 1, 'copy')
  if (first === 'alter' && tokens[start + 1]?.word === 'table') {
    const exists = tokens[start + 2]?.word === 'if' && tokens[start + 3]?.word === 'exists'
    readReference(start + (exists ? 4 : 2), 'alter')
  }

  for (let i = start; i < end; i++) {
    const token = tokens[i]
    if (token.kind === 'punct') {
      if ('([{'.includes(token.value)) {
        literals.push(token.value)
        opened[token.value]++
      }
      const opener = OPENERS.get(token.value)
      // Half-written SQL may leave a bracket of another kind open inside: it closes with this one.
      if (opener !== undefined && opened[opener] > 0) closeLiterals(literals.lastIndexOf(opener))
      // (a x JOIN b y ON ...) j: the alias hides the tables inside from the query around them.
      if (isPunct(token, ')') && i + 1 < end) {
        const open = isPunct(tokens[i - 1], '(') ? i - 1 : inside[i - 1]
        const next = tokens[i + 1]
        if (next.word === 'as' || (canBeAlias(next) && next !== typed)) joinBrackets.delete(open)
      }
    }
    if (isPunct(token, ',')) {
      if (literals.at(-1) === '[' || literals.at(-1) === '{') continue
      // FROM a, b and FROM a JOIN b ON ..., c and DELETE ... USING a, b
      const clause = clauses.get(inside[i])
      if (
        clause === 'from' ||
        clause === 'join' ||
        clause === 'using' ||
        (clause === 'on' && joined.get(inside[i]) === true)
      ) {
        tableCommas.add(i)
        readReference(i + 1, clause)
      }
      continue
    }
    if (token.kind !== 'word') continue
    // In "SELECT [1, 2 FROM t, u" the list was never closed: its commas end where the FROM starts.
    // Not so for a column named by a reserved word, as in [x.from, x.order], nor for the FROM of
    // [a IS DISTINCT FROM b], which DuckDB takes in a list.
    if (
      LITERAL_ENDS.has(token.word) &&
      !isPunct(tokens[i - 1], '.') &&
      (token.word !== 'from' || introducesTable(tokens, inside, start, i))
    ) {
      while (literals.at(-1) === '[' || literals.at(-1) === '{') closeLiterals(literals.length - 1)
    }
    // WITH RECURSIVE t(a) USING KEY (a) AS (...) names the key columns; it starts no USING clause.
    const usingKey = token.word === 'using' && tokens[i + 1]?.word === 'key' && isPunct(tokens[i + 2], '(')
    // The WITH of WITH ORDINALITY, TIMESTAMP WITH TIME ZONE or WITH (options) starts no WITH list.
    const notWithList = token.word === 'with' && !startsWithList(tokens, i)
    if (token.word === 'with' && !notWithList) {
      if (tokens[i + 1]?.word === 'recursive') recursive.add(inside[i])
      else recursive.delete(inside[i])
    }
    // The USING of PIVOT t ON a USING sum(b), max(b) lists aggregates: the commas after it bring no table.
    const pivotUsing = token.word === 'using' && pivots.has(inside[i])
    if (
      CLAUSE_WORDS.has(token.word) &&
      !usingKey &&
      !notWithList &&
      !pivotUsing &&
      introducesTable(tokens, inside, start, i)
    ) {
      // The FROM of "a IS DISTINCT FROM b" starts no clause.
      clauses.set(inside[i], token.word)
      // A SELECT starts a new query, whose DISTINCT ON (...) is no join condition; this
      // matters in FROM-first queries and in a UNION branch whose FROM comes later.
      if (token.word === 'from' || token.word === 'select') joined.set(inside[i], false)
    }
    // A bracket that a query starts in directly holds that query, not a join: in
    // ((SELECT 1) UNION SELECT ... FROM t JOIN u ...) the JOIN is the later branch's own.
    if (token.word === 'select' || (token.word === 'from' && introducesTable(tokens, inside, start, i))) {
      joinCandidates.delete(inside[i])
    }
    if (token.word === 'join') {
      joined.set(inside[i], true)
      // A join in brackets, and the brackets around it whose first thing it is, as in ((a JOIN b)).
      for (let b = inside[i]; joinCandidates.has(b) && !joinBrackets.has(b); b--) joinBrackets.add(b)
    }
    // PIVOT t ON a, b lists columns.
    if (PIVOTS.has(token.word)) joined.set(inside[i], false)
    // The statement form PIVOT t ... names its table; its USING lists aggregates, not a table.
    const pivot = PIVOTS.has(token.word) && pivotsTable(tokens, inside, start, i)
    if (pivot) pivots.add(inside[i])
    else if (token.word === 'select' || token.word === 'from') pivots.delete(inside[i])
    // ALTER ... TYPE integer USING x + 1 gives an expression, and CREATE INDEX ... USING art a kind of index.
    if (token.word === 'using' && (usingKey || pivots.has(inside[i]) || first === 'alter' || createsIndex)) otherUsings.add(i)
    // JOIN b USING (id) lists columns and USING SAMPLE is no table; MERGE and DELETE ... USING name one,
    // and a bracket after theirs holds a query or a join: MERGE INTO t USING (SELECT ...) s. Only after
    // the first, as MERGE can go on with the columns to match on: MERGE INTO t USING s USING (id).
    if (token.word === 'merge' || token.word === 'delete') awaitsSource.add(inside[i])
    const source = token.word === 'using' && awaitsSource.delete(inside[i]) && joined.get(inside[i]) !== true
    const using =
      token.word === 'using' &&
      (source || !isPunct(tokens[i + 1], '(')) &&
      tokens[i + 1]?.word !== 'sample' &&
      !otherUsings.has(i)
    if (createsIndex && token.word === 'on' && inside[i] === inside[start]) readReference(i + 1, 'index')
    // INSERT INTO t ... ON CONFLICT DO UPDATE SET a = excluded.a: the row that could not be inserted,
    // which has the columns of t. Found after the tables of the query, whose own names come first.
    if (token.word === 'update' && tokens[i - 1]?.word === 'do') {
      const target = references.find((reference) => tokens[reference.at - 1]?.word === 'into')
      if (target) references.push({ parts: target.parts, alias: 'excluded', columnAliases: [], at: i })
    }
    if (
      using ||
      pivot ||
      (token.word === 'from' && introducesTable(tokens, inside, start, i)) ||
      token.word === 'join' ||
      (token.word === 'update' && introducesTable(tokens, inside, start, i)) ||
      token.word === 'into'
    ) {
      readReference(i + 1, token.word)
    } else if (!reserved.has(token.word)) {
      // WITH name AS (...), other AS MATERIALIZED (...), third(a, b) AS (...). A comma only
      // brings another in a WITH list: in WINDOW w1 AS (...), w2 AS (...) it brings a window.
      const before = tokens[i - 1]
      const listed = isPunct(before, ',') && clauses.get(inside[i]) === 'with'
      const introduced = i === start || before?.word === 'with' || before?.word === 'recursive' || listed
      if (!introduced) continue
      let j = i + 1
      // The names the query's columns go by.
      if (isPunct(tokens[j], '(')) j = skipNames(tokens, j, end)
      // The key columns of a recursive query: USING KEY (a).
      if (j !== -1 && tokens[j]?.word === 'using' && tokens[j + 1]?.word === 'key' && isPunct(tokens[j + 2], '(')) {
        j = skipBrackets(tokens, j + 2, end)
      }
      if (j === -1 || tokens[j]?.word !== 'as' || j >= end) continue
      j++
      if (tokens[j]?.word === 'not') j++
      if (tokens[j]?.word === 'materialized') j++
      if (j < end && isPunct(tokens[j], '(')) {
        const close = closingBracket(tokens, j, end)
        ctes.push({
          name: token.value,
          open: j,
          close,
          scopeEnd: inside[i] === -1 ? end : closingBracket(tokens, inside[i], end),
          recursiveFrom: recursive.has(inside[i]) ? recursiveTerm(tokens, inside, j, close) : -1
        })
      }
    }
  }
  // The tables of a join in brackets belong to the query whose FROM holds the brackets, and are
  // as near to the cursor as its other tables: in a subquery, nearer than the query around it.
  // Each join bracket's outermost join bracket is found once, outer brackets first, as each
  // bracket comes after the one it is in, so that a join at every one of many levels does not
  // send every table up through all the levels above it.
  const outermost = new Map<number, number>()
  for (const b of [...joinBrackets].sort((x, y) => x - y)) outermost.set(b, outermost.get(inside[b]) ?? b)
  for (const reference of references) {
    const top = outermost.get(inside[reference.at])
    if (top !== undefined) reference.at = top
  }
  return { references, ctes, tableCommas, otherUsings }
}

// Catalog names and aliases are told apart as DuckDB tells them: by every letter but A to Z as written.
const same = sameName

/** The schema objects without a schema name are looked up in. */
const DEFAULT_SCHEMA = 'main'

/** Completion for one request: the catalog lookups and the list being built. */
class Suggestions {
  readonly items: CompletionItem[] = []
  private readonly seen = new Set<string>()
  private readonly reserved: Set<string>
  private readonly current: CatalogDatabase | undefined

  constructor(
    private readonly context: CompletionContext,
    private readonly prefix: string
  ) {
    this.reserved = new Set(context.vocabulary.keywords.filter((keyword) => keyword.reserved).map((k) => k.name))
    this.current = this.database(context.database)
  }

  get reservedWords(): Set<string> {
    return this.reserved
  }

  database(name: string): CatalogDatabase | undefined {
    return this.context.catalog.find((database) => same(database.name, name))
  }

  private quote(name: string): string {
    // GO is not a keyword to DuckDB, but a name GO left alone on its line would separate batches.
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !this.reserved.has(name.toLowerCase()) && !/^go$/i.test(name)
      ? name
      : `"${name.replaceAll('"', '""')}"`
  }

  private add(item: CompletionItem): void {
    // Folded as DuckDB folds names, so that columns "Äb" and "äb" are both offered.
    const key = `${item.kind}\n${foldName(item.label)}`
    if (this.seen.has(key)) return
    this.seen.add(key)
    this.items.push(item)
  }

  /**
   * The table or view a name in the script most likely refers to from this
   * window. A name with its schema is found as DuckDB finds it. A bare name is
   * looked for in the default schema first. Failing that, it is taken from
   * another schema of the database, the first by schema name, though DuckDB
   * may not find it there: which schemas it searches (USE db.schema, the
   * search_path setting) is not known here, and a guess that may be wrong is
   * more use while typing than nothing.
   */
  resolve(parts: string[]): CatalogObject | undefined {
    const find = (database: CatalogDatabase | undefined, schema: string | null, name: string): CatalogObject | undefined => {
      const objects = database?.objects.filter((object) => same(object.name, name)) ?? []
      if (schema !== null) return objects.find((object) => same(object.schema, schema))
      const others = objects.filter((object) => !same(object.schema, DEFAULT_SCHEMA))
      return (
        objects.find((object) => same(object.schema, DEFAULT_SCHEMA)) ??
        others.sort((a, b) => a.schema.localeCompare(b.schema))[0]
      )
    }
    if (parts.length === 1) return find(this.current, null, parts[0])
    if (parts.length === 2) {
      // schema.table in this database, or database.table in that database's main schema.
      return find(this.current, parts[0], parts[1]) ?? find(this.database(parts[0]), DEFAULT_SCHEMA, parts[1])
    }
    if (parts.length === 3) return find(this.database(parts[0]), parts[1], parts[2])
    return undefined
  }

  columns(columns: CatalogColumn[], owner: string, rank: number): void {
    for (const column of columns) {
      this.add({
        label: column.name,
        kind: 'column',
        insertText: this.quote(column.name),
        detail: `${column.type} · ${owner}`,
        rank
      })
    }
  }

  /** Tables and views of one schema, by bare name. */
  objects(database: CatalogDatabase, schema: string, rank: number): void {
    for (const object of database.objects) {
      if (!same(object.schema, schema)) continue
      this.add({
        label: object.name,
        kind: object.kind,
        insertText: this.quote(object.name),
        detail: `${object.kind} in ${database.name}.${object.schema}`,
        rank
      })
    }
  }

  /** Every table and view of the current database; those outside the default schema with their schema. */
  currentObjects(rank: number): void {
    if (!this.current) return
    this.objects(this.current, DEFAULT_SCHEMA, rank)
    for (const object of this.current.objects) {
      if (same(object.schema, DEFAULT_SCHEMA)) continue
      this.add({
        label: `${object.schema}.${object.name}`,
        kind: object.kind,
        insertText: `${this.quote(object.schema)}.${this.quote(object.name)}`,
        detail: `${object.kind} in ${this.current.name}`,
        rank
      })
    }
  }

  schemas(database: CatalogDatabase, rank: number): void {
    // A schema may hold nothing but macros.
    const schemas = [...database.objects, ...database.macros].map((item) => item.schema)
    for (const schema of new Set(schemas)) {
      this.add({ label: schema, kind: 'schema', insertText: this.quote(schema), detail: `schema in ${database.name}`, rank })
    }
  }

  databases(rank: number): void {
    for (const database of this.context.catalog) {
      const detail = database.path === null ? 'database (in memory)' : `database${database.readOnly ? ' (read-only)' : ''}`
      this.add({ label: database.name, kind: 'database', insertText: this.quote(database.name), detail, rank })
    }
  }

  names(names: string[], detail: string, rank: number): void {
    for (const name of names) this.add({ label: name, kind: 'alias', insertText: this.quote(name), detail, rank })
  }

  /**
   * One function or macro, by the name written for it; with brackets to type in unless `called`.
   * In a snippet, a $ of the name would start a variable or a place for the cursor unless escaped.
   */
  private function(label: string, name: string, called: boolean, detail: string, rank: number): void {
    this.add(
      called
        ? { label, kind: 'function', insertText: name, detail, rank }
        : { label, kind: 'function', insertText: `${name.replace(/[\\$}]/g, '\\$&')}($0)`, snippet: true, detail, rank }
    )
  }

  /**
   * The user's macros of one schema, by bare name, as after "schema." or "database.": table
   * macros where a table goes, the others where a value does.
   */
  macros(database: CatalogDatabase, schema: string, asTable: boolean, called: boolean, rank: number): void {
    for (const macro of database.macros) {
      if (macro.table !== asTable || !same(macro.schema, schema)) continue
      this.function(macro.name, this.quote(macro.name), called, macroDetail(macro, database), rank)
    }
  }

  /**
   * Functions usable as a table (after FROM) or as a value. `called` says the
   * brackets are already there, as when the name of an existing call is retyped.
   * The user's macros come from the catalog, not the vocabulary, which holds only
   * DuckDB's own. A bare macro name is sure to be found only in the main schema of
   * the window's database. DuckDB also looks among the temporary macros and in the
   * schema made current by USE, but which schema that is is not known here. So a
   * macro anywhere else is written with its schema, and one in another database
   * with its database and schema too.
   */
  functions(asTable: boolean, called: boolean, rank: number): void {
    for (const database of this.context.catalog) {
      for (const macro of database.macros) {
        if (macro.table !== asTable) continue
        const path =
          database !== this.current
            ? [database.name, macro.schema, macro.name]
            : same(macro.schema, DEFAULT_SCHEMA)
              ? [macro.name]
              : [macro.schema, macro.name]
        const name = path.map((part) => this.quote(part)).join('.')
        this.function(path.join('.'), name, called, macroDetail(macro, database), rank)
      }
    }
    for (const fn of this.context.vocabulary.functions) {
      if (!(asTable ? fn.table : fn.value)) continue
      const detail = `${asTable ? 'table' : fn.kind === 'table' ? 'scalar' : fn.kind} function`
      this.function(fn.name, fn.name, called, detail, rank)
    }
  }

  keywords(rank: number): void {
    // Follow the case the user is typing in; upper case when there is nothing to go by.
    const lower = this.prefix !== '' && this.prefix === this.prefix.toLowerCase()
    for (const keyword of this.context.vocabulary.keywords) {
      const text = lower ? keyword.name.toLowerCase() : keyword.name.toUpperCase()
      this.add({ label: text, kind: 'keyword', insertText: text, rank })
    }
  }
}

/** What a user's macro is and where it lives, for the list of suggestions. */
function macroDetail(macro: CatalogMacro, database: CatalogDatabase): string {
  return `${macro.table ? 'table macro' : 'macro'} in ${database.name}.${macro.schema}`
}

/** The columns of a table under an alias that names its first columns: FROM t AS x(a, b). */
function renamed(columns: CatalogColumn[], names: string[]): CatalogColumn[] {
  return names.length === 0 ? columns : columns.map((column, k) => (k < names.length ? { ...column, name: names[k] } : column))
}

/**
 * Whether the AS at token `index` is the one of CREATE ... AS, after which
 * comes the query, expression or type definition: the first AS of a CREATE
 * statement outside any bracket. A later one, as in CREATE TABLE t AS
 * SELECT 1 AS n, names a column.
 */
function startsCreateBody(tokens: Token[], inside: Int32Array, start: number, index: number): boolean {
  if (tokens[start]?.word !== 'create' || inside[index] !== -1) return false
  for (let i = start; i < index; i++) if (tokens[i].word === 'as' && inside[i] === -1) return false
  return true
}

/** Words that join two queries into one at the same bracket level. */
const SET_OPERATORS = new Set(['union', 'intersect', 'except'])

/**
 * Picks, from the references a name could mean, the one the query at token
 * `cursor` sees. The same alias can be given in several queries of one
 * statement: in two WITH queries, in the branches of a UNION, or in a
 * subquery that shadows the alias of the query around it. The nearest
 * wins: one in the innermost bracket around the cursor and in the same
 * UNION branch, then the brackets further out, as a correlated subquery
 * sees the tables of the query it is in. One the cursor cannot see, in a
 * sibling bracket or another branch, is only taken when nothing else is.
 */
function closestInScope(
  tokens: Token[],
  inside: Int32Array,
  start: number,
  cursor: number
): (candidates: TableReference[]) => TableReference | undefined {
  // The query branch of each token: how many UNION, INTERSECT or EXCEPT came before it in
  // its bracket. Bracket numbers are the indexes of their open brackets, so never shared.
  let branches: Int32Array | undefined
  const branch = (index: number): number => {
    if (!branches) {
      branches = new Int32Array(tokens.length)
      const counts = new Map<number, number>()
      for (let i = start; i < tokens.length && !isPunct(tokens[i], ';'); i++) {
        branches[i] = counts.get(inside[i]) ?? 0
        // DuckDB's SELECT * EXCEPT (a) leaves out columns and starts no new query.
        if (SET_OPERATORS.has(tokens[i].word) && !isPunct(tokens[i - 1], '*')) {
          counts.set(inside[i], branches[i] + 1)
        }
      }
    }
    return branches[index]
  }
  // From the cursor outward: each bracket around it, and the token standing for the cursor
  // in it, which is the cursor itself or the open bracket of the next one in.
  const levels: { bracket: number; position: number }[] = []
  for (let position = cursor; ; position = inside[position]) {
    levels.push({ bracket: inside[position], position })
    if (inside[position] === -1) break
  }
  const distance = (ref: TableReference): number => {
    const level = levels.findIndex((entry) => entry.bracket === inside[ref.at])
    if (level === -1) return 2 * levels.length
    return branch(levels[level].position) === branch(ref.at) ? level : levels.length + level
  }
  return (candidates) => {
    let best: TableReference | undefined
    let bestDistance = Infinity
    for (const ref of candidates) {
      const d = distance(ref)
      if (d < bestDistance) {
        best = ref
        bestDistance = d
      }
    }
    return best
  }
}

const NOTHING = (offset: number): Completion => ({ from: offset, to: offset, items: [] })

/** What to suggest when the cursor is at `offset` in `sql`. */
export function complete(sql: string, offset: number, context: CompletionContext): Completion {
  const { tokens, blocked } = lex(sql, offset)
  if (blocked) return NOTHING(offset)
  const inside = enclosingBrackets(tokens)

  // The word being typed, if the cursor is in or at the end of one.
  let from = offset
  let to = offset
  let before = tokens.findLastIndex((token) => token.end <= offset)
  const typed = tokens.find((token) => token.kind === 'word' && token.start < offset && offset <= token.end)
  if (typed) {
    from = typed.start
    to = typed.end
    before = tokens.indexOf(typed) - 1
  }
  const prefix = sql.slice(from, offset)
  const suggestions = new Suggestions(context, prefix)

  // Names before it, joined by dots: "db.schema." in "db.schema.tab".
  const qualifiers: string[] = []
  while (isPunct(tokens[before], '.') && isName(tokens[before - 1])) {
    qualifiers.unshift(tokens[before - 1].value)
    before -= 2
  }
  // A dot after something that is not a name, as in "f(x).": a field of a value, unknown here.
  if (isPunct(tokens[before], '.')) return NOTHING(offset)
  const previous: Token | undefined = tokens[before]

  // The statement around the cursor.
  let start = before + 1
  while (start > 0 && !isPunct(tokens[start - 1], ';')) start--
  let end = Math.max(before + 1, 0)
  while (end < tokens.length && !isPunct(tokens[end], ';')) end++
  const { references, ctes, tableCommas, otherUsings } = readStatement(
    tokens,
    inside,
    start,
    end,
    suggestions.reservedWords,
    typed
  )

  // After AS comes a new name, which only the user knows. Except in CAST(x AS type), where a
  // type follows, and after the AS of CREATE VIEW, TABLE, MACRO or TYPE, where a query or an
  // expression does.
  let wantsType = false
  if (previous?.word === 'as' && qualifiers.length === 0) {
    const open = inside[before]
    wantsType = open !== -1 && ['cast', 'try_cast'].includes(tokens[open - 1]?.word ?? '')
    if (!wantsType && !startsCreateBody(tokens, inside, start, before)) return NOTHING(offset)
  }

  const wantsDatabase = previous?.word === 'use'
  const wantsTable =
    previous !== undefined &&
    ((TABLE_INTRODUCERS.has(previous.word) &&
      introducesTable(tokens, inside, start, before) &&
      !otherUsings.has(before)) ||
      tableCommas.has(before))
  // Retyping the name of a call that is already written: "av|(total)".
  const called = isPunct(tokens.find((token) => token.start >= to), '(')
  const cteNames = ctes.map((cte) => cte.name)
  /**
   * A name defined in WITH hides a table of the same name, whose columns are
   * then not the ones to suggest. It does so after its definition, up to the
   * end of the brackets the WITH list is in. Inside its own definition it does
   * not, nor in the queries before it in the list: "WITH orders AS (SELECT ...
   * FROM orders)" reads the real table. In WITH RECURSIVE it does after the
   * UNION that makes the query recursive, where the name is the query itself.
   */
  const hides = (cte: CommonTable): boolean =>
    (before >= cte.close && before < cte.scopeEnd) ||
    (cte.recursiveFrom !== -1 && before >= cte.recursiveFrom && before < cte.close)
  const hidden = (parts: string[]): boolean =>
    parts.length === 1 && ctes.some((cte) => same(cte.name, parts[0]) && hides(cte))
  const lookUp = (parts: string[] | null): CatalogObject | undefined =>
    parts === null || hidden(parts) ? undefined : suggestions.resolve(parts)

  if (wantsType) {
    // The type names DuckDB knows as keywords: integer, varchar, decimal and the like.
    suggestions.keywords(0)
  } else if (qualifiers.length > 0) {
    if (!wantsTable && !wantsDatabase) {
      // alias.column or table.column
      // An alias and an unaliased table's name compete by scope; at the same distance the
      // alias wins, as the nearest picks the first of equals and aliases come first.
      const nearest = closestInScope(tokens, inside, start, before + 1)
      const aliased = (ref: TableReference): boolean => ref.alias !== null && same(ref.alias, qualifiers[0])
      const named = (ref: TableReference): boolean =>
        ref.alias === null && ref.parts !== null && same(ref.parts.at(-1)!, qualifiers[0])
      const reference =
        qualifiers.length === 1
          ? nearest([...references.filter(aliased), ...references.filter(named)])
          : undefined
      const object = lookUp(reference ? reference.parts : qualifiers)
      if (object) suggestions.columns(renamed(object.columns, reference?.columnAliases ?? []), object.name, 0)
    }
    // database.schema, database.table, schema.table, database.schema.table
    // and the macros found the same way: schema.macro, database.macro, database.schema.macro
    if (qualifiers.length === 1) {
      const current = suggestions.database(context.database)
      if (current && !wantsDatabase) {
        suggestions.objects(current, qualifiers[0], 1)
        suggestions.macros(current, qualifiers[0], wantsTable, called, 3)
      }
      const database = suggestions.database(qualifiers[0])
      if (database) {
        suggestions.schemas(database, 2)
        if (!wantsDatabase) {
          suggestions.objects(database, DEFAULT_SCHEMA, 1)
          suggestions.macros(database, DEFAULT_SCHEMA, wantsTable, called, 3)
        }
      }
    } else if (qualifiers.length === 2 && !wantsDatabase) {
      const database = suggestions.database(qualifiers[0])
      if (database) {
        suggestions.objects(database, qualifiers[1], 1)
        suggestions.macros(database, qualifiers[1], wantsTable, called, 3)
      }
    }
  } else if (wantsDatabase) {
    suggestions.databases(0)
  } else if (wantsTable) {
    suggestions.names(cteNames, 'defined in WITH', 0)
    suggestions.currentObjects(1)
    const current = suggestions.database(context.database)
    if (current) suggestions.schemas(current, 2)
    suggestions.databases(3)
    suggestions.functions(true, called, 4)
  } else {
    for (const reference of references) {
      const object = lookUp(reference.parts)
      if (object) suggestions.columns(renamed(object.columns, reference.columnAliases), reference.alias ?? object.name, 0)
    }
    suggestions.names(
      references.flatMap((reference) => (reference.alias === null ? [] : [reference.alias])),
      'alias',
      1
    )
    suggestions.names(cteNames, 'defined in WITH', 1)
    suggestions.currentObjects(2)
    suggestions.functions(false, called, 3)
    suggestions.keywords(4)
    suggestions.databases(5)
  }

  return { from, to, items: suggestions.items }
}
