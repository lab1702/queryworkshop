/**
 * What to suggest at a place in a SQL script, given the attached databases.
 *
 * This reads the text the way a person skims it, not the way DuckDB parses it:
 * it finds the statement around the cursor, the tables that statement names
 * and their aliases, and what kind of thing is expected at the cursor. Half
 * written SQL is the normal case, so nothing here may fail on it.
 */
import { RANK, constrains, definesNext, finishes, functionRank, keywordRank } from './completionRanks'
import type { Place, Position } from './completionRanks'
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
  /** The names given to the first columns, as in WITH x(a, b) AS; empty when none are. */
  columnAliases: string[]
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
  /** For a query or a join in brackets, the index of the open bracket. */
  bracket?: number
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
    // JOIN LATERAL (SELECT ...) x: a subquery like any other.
    if (tokens[i]?.word === 'lateral' && isPunct(tokens[i + 1], '(')) i++
    const at = i
    const bracket = isPunct(tokens[i], '(') ? { bracket: i } : {}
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
    references.push({ parts, alias, columnAliases, ...bracket, at })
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
    // A name in quotes is no word of a clause, but it can be one that WITH defines.
    if (token.kind !== 'word' && token.kind !== 'quoted') continue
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
      const columnAliases: string[] = []
      if (isPunct(tokens[j], '(')) {
        j = skipNames(tokens, j, end)
        for (let k = i + 2; k < j - 1; k++) if (isName(tokens[k])) columnAliases.push(tokens[k].value)
      }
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
          columnAliases,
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

  /** Those without a name, as `count(*)` of a subquery is, are left out. */
  columns(columns: CatalogColumn[], owner: string, rank: number): void {
    for (const column of columns) {
      if (column.name === '') continue
      this.add({
        label: column.name,
        kind: 'column',
        insertText: this.quote(column.name),
        // The type of what a query works out is not known here.
        detail: column.type === '' ? owner : `${column.type} · ${owner}`,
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
   * with its database and schema too. `rank` is for the macros, and `rankOf` gives that of a function of DuckDB's.
   */
  functions(asTable: boolean, called: boolean, rank: number, rankOf: (name: string) => number): void {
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
      this.function(fn.name, fn.name, called, detail, rankOf(fn.name))
    }
  }

  /** `rankOf` gives the rank of a keyword, which it is told in lower case. */
  keywords(rankOf: (word: string) => number): void {
    // Follow the case the user is typing in; upper case when there is nothing to go by.
    const lower = this.prefix !== '' && this.prefix === this.prefix.toLowerCase()
    for (const keyword of this.context.vocabulary.keywords) {
      const text = lower ? keyword.name.toLowerCase() : keyword.name.toUpperCase()
      this.add({ label: text, kind: 'keyword', insertText: text, rank: rankOf(keyword.name.toLowerCase()) })
    }
  }
}

/** What a user's macro is and where it lives, for the list of suggestions. */
function macroDetail(macro: CatalogMacro, database: CatalogDatabase): string {
  return `${macro.table ? 'table macro' : 'macro'} in ${database.name}.${macro.schema}`
}

/** A column of which no more than the name is known. */
const named = (name: string): CatalogColumn => ({ name, type: '', nullable: true })

/**
 * The columns of a table under an alias that names its first columns: FROM t AS x(a, b). Those it
 * names are there also when the table's own are not known, as for one read by a function.
 */
function renamed(columns: CatalogColumn[], names: string[]): CatalogColumn[] {
  if (names.length === 0) return columns
  return [...names.map((name, k) => (k < columns.length ? { ...columns[k], name } : named(name))), ...columns.slice(names.length)]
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

/** Whether the token at `index` joins the query before it to the one after it. */
function joinsQueries(tokens: Token[], index: number): boolean {
  // DuckDB's SELECT * EXCEPT (a) leaves out columns and starts no new query.
  return SET_OPERATORS.has(tokens[index]?.word ?? '') && !isPunct(tokens[index - 1], '*')
}

/** Words that start what comes after the last query of a UNION, and is of all of them. */
const AFTER_QUERIES = new Set(['order', 'limit', 'offset', 'returning'])
/** The branch of a token that is of all the queries of a UNION. */
const EVERY_BRANCH = -1

/** The open bracket a cursor after token `before` is directly inside, or -1 when it is inside none. */
function cursorBracket(tokens: Token[], inside: Int32Array, start: number, before: number): number {
  if (before < start) return -1
  return isPunct(tokens[before], '(') ? before : inside[before]
}

/** What the query at the cursor sees of the tables a statement names. */
interface Scope {
  /**
   * Picks, from the references a name could mean, the one the query at the
   * cursor sees. The same alias can be given in several queries of one
   * statement: in two WITH queries, in the branches of a UNION, or in a
   * subquery that shadows the alias of the query around it. The nearest
   * wins: one in the innermost bracket around the cursor and in the same
   * UNION branch, then the brackets further out, as a correlated subquery
   * sees the tables of the query it is in. One the cursor cannot see, in a
   * sibling bracket or another branch, is only taken when nothing else is.
   */
  nearest(candidates: TableReference[]): TableReference | undefined
  /**
   * Whether the query at the cursor can use the columns of a table: one of its own, or of a query
   * around it. A query of a WITH list sees nothing around it.
   */
  sees(ref: TableReference): boolean
}

/**
 * The scope of a cursor that comes after token `before`, in the statement that starts at `start`.
 * `commonTables` are the open brackets of the queries defined in WITH.
 */
function scopeAt(
  tokens: Token[],
  inside: Int32Array,
  start: number,
  before: number,
  commonTables: ReadonlySet<number>
): Scope {
  // The query branch of each token: how many UNION, INTERSECT or EXCEPT came before it in
  // its bracket, or EVERY_BRANCH. Bracket numbers are the indexes of their open brackets, so never shared.
  let branches: Int32Array | undefined
  const branch = (index: number): number => {
    if (!branches) {
      branches = new Int32Array(tokens.length)
      const counts = new Map<number, number>()
      // The brackets whose last query of several is over.
      const over = new Set<number>()
      for (let i = start; i < tokens.length && !isPunct(tokens[i], ';'); i++) {
        const count = counts.get(inside[i]) ?? 0
        if (joinsQueries(tokens, i)) {
          counts.set(inside[i], count + 1)
          over.delete(inside[i])
        } else if (count > 0 && AFTER_QUERIES.has(tokens[i].word) && !isPunct(tokens[i - 1], '.')) over.add(inside[i])
        branches[i] = over.has(inside[i]) ? EVERY_BRANCH : count
      }
    }
    return branches[index]
  }
  // From the cursor outward: each bracket around it, and the token standing for the cursor in it, which
  // is the one before the cursor or the open bracket of the next one in. -1 when nothing is in it yet.
  const levels = new Map<number, { distance: number; position: number }>()
  // How far out the query at the cursor sees.
  let horizon = Infinity
  const innermost = cursorBracket(tokens, inside, start, before)
  let position = before < start || before === innermost ? -1 : before
  for (let bracket = innermost; ; position = bracket, bracket = inside[bracket]) {
    if (horizon === Infinity && commonTables.has(bracket)) horizon = levels.size
    levels.set(bracket, { distance: levels.size, position })
    if (bracket === -1) break
  }
  const sameBranch = (ref: TableReference, at: number): boolean => {
    if (at === -1) return branch(ref.at) === 0
    if (branch(at) === EVERY_BRANCH) return true
    // Right after a UNION the cursor is in the query that comes next, not in that of the word before it.
    return branch(ref.at) === branch(at) + (at === before && joinsQueries(tokens, at) ? 1 : 0)
  }
  return {
    nearest(candidates) {
      let best: TableReference | undefined
      let bestDistance = Infinity
      for (const ref of candidates) {
        const level = levels.get(inside[ref.at])
        let distance = 2 * levels.size
        if (level) distance = sameBranch(ref, level.position) ? level.distance : levels.size + level.distance
        if (distance < bestDistance) {
          best = ref
          bestDistance = distance
        }
      }
      return best
    },
    sees(ref) {
      const level = levels.get(inside[ref.at])
      return level !== undefined && level.distance <= horizon && sameBranch(ref, level.position)
    }
  }
}

/**
 * Whether a name defined in WITH means its query at token `index`. It does so after its definition, up to the
 * end of the brackets the WITH list is in. Inside its own definition it does not, nor in the queries before it
 * in the list: "WITH orders AS (SELECT ... FROM orders)" reads the real table. In WITH RECURSIVE it does after
 * the UNION that makes the query recursive, where the name is the query itself.
 */
function hides(cte: CommonTable, index: number): boolean {
  return (
    (index >= cte.close && index < cte.scopeEnd) ||
    (cte.recursiveFrom !== -1 && index >= cte.recursiveFrom && index < cte.close)
  )
}

/** Words that end the select list they stand in. */
const LIST_ENDS = new Set(
  'from where group order having limit offset union intersect except qualify window using into'.split(' ')
)

/** Words that are a value, or the end of one, and never the name of a column. */
const VALUE_WORDS = new Set(['null', 'true', 'false', 'end'])

/** Statements that change data, which give rows by their RETURNING. */
const CHANGES = new Set(['insert', 'update', 'delete', 'merge'])

/** The unit of an INTERVAL. */
const UNIT = /^(year|month|week|day|hour|minute|second|millisecond|microsecond|quarter|decade|century|centurie|millennium)s?$/

/** The most columns read of one query. Queries that each select everything of the last one twice would double them without end. */
const MAX_COLUMNS = 2000
/** How deep queries in queries are read. A long run of brackets would take that past the end of the stack. */
const MAX_DEPTH = 60

/** What is known of the columns of a table or a query. */
interface KnownColumns {
  columns: CatalogColumn[]
  /** False when there may be more columns than these, as when a table is not in the catalog, or is read by a function. */
  complete: boolean
  /** The table or the name in WITH they are of; null for a subquery. */
  owner: string | null
}

const UNKNOWN: KnownColumns = { columns: [], complete: false, owner: null }

/**
 * The columns of the tables a statement names, of the names it defines in WITH and of its subqueries. A query
 * has those its select list names: by an alias, as a plain column, or with a `*`. What has no name one would
 * write, as `count(*)` without an alias, is a column with an empty name. `resolve` finds a table in the catalog.
 */
class QueryColumns {
  private readonly outputs = new Map<number, KnownColumns>()
  private readonly commonTables = new Map<string, CommonTable[]>()
  /** The references directly in each bracket, by the index of the open bracket. */
  private byBracket: Map<number, TableReference[]> | undefined
  /** The bracket that closes each open one. */
  private closers: Map<number, number> | undefined
  private depth = 0

  constructor(
    private readonly tokens: Token[],
    private readonly inside: Int32Array,
    private readonly start: number,
    private readonly end: number,
    private readonly references: TableReference[],
    ctes: CommonTable[],
    private readonly resolve: (parts: string[]) => CatalogObject | undefined
  ) {
    for (const cte of ctes) {
      const key = foldName(cte.name)
      const list = this.commonTables.get(key)
      if (list) list.push(cte)
      else this.commonTables.set(key, [cte])
    }
  }

  of(ref: TableReference): KnownColumns {
    const known = this.source(ref)
    return ref.columnAliases.length === 0 ? known : { ...known, columns: renamed(known.columns, ref.columnAliases) }
  }

  private source({ parts, bracket, at }: TableReference): KnownColumns {
    if (bracket !== undefined) return this.output(bracket)
    if (parts === null) return UNKNOWN
    const cte = parts.length === 1 ? this.defined(parts[0], at) : undefined
    if (cte) return cte
    const object = this.resolve(parts)
    return object ? { columns: object.columns, complete: true, owner: object.name } : UNKNOWN
  }

  /** The columns of what a name defined in WITH means at token `index`; undefined when it means none of those there. */
  defined(name: string, index: number): KnownColumns | undefined {
    // Of those that mean something here, the last is the innermost.
    const cte = this.commonTables.get(foldName(name))?.findLast((each) => hides(each, index))
    if (!cte) return undefined
    const { columns, complete } = this.output(cte.open)
    return { columns: renamed(columns, cte.columnAliases), complete, owner: cte.name }
  }

  /** The same of each name that means something at token `index`. */
  allDefined(index: number): KnownColumns[] {
    return [...this.commonTables.keys()].flatMap((name) => this.defined(name, index) ?? [])
  }

  /** The index of the bracket that closes the one at `open`; the end of the statement if it is never closed. */
  private closeOf(open: number): number {
    if (!this.closers) {
      this.closers = new Map()
      const stack: number[] = []
      for (let i = this.start; i < this.end; i++) {
        if (isPunct(this.tokens[i], '(')) stack.push(i)
        else if (isPunct(this.tokens[i], ')') && stack.length > 0) this.closers.set(stack.pop()!, i)
      }
    }
    return this.closers.get(open) ?? this.end
  }

  /** The tables named directly in a bracket, from token `from` up to `to`. */
  private sources(bracket: number, from: number, to: number): TableReference[] {
    if (!this.byBracket) {
      this.byBracket = new Map()
      for (const ref of this.references) {
        const list = this.byBracket.get(this.inside[ref.at])
        if (list) list.push(ref)
        else this.byBracket.set(this.inside[ref.at], [ref])
      }
    }
    return (this.byBracket.get(bracket) ?? []).filter((ref) => ref.at >= from && ref.at < to)
  }

  /** The columns of the query in the brackets that open at `open`. */
  private output(open: number): KnownColumns {
    const found = this.outputs.get(open)
    if (found) return found
    if (this.depth >= MAX_DEPTH) return UNKNOWN
    // To itself, a query that reads itself is not known.
    this.outputs.set(open, UNKNOWN)
    this.depth++
    const { columns, complete } = this.read(open)
    this.depth--
    const output = { columns: columns.slice(0, MAX_COLUMNS), complete: complete && columns.length <= MAX_COLUMNS, owner: null }
    this.outputs.set(open, output)
    return output
  }

  /** The tokens directly in a bracket, from `from` up to `to`; of each bracket among them only its two ends. */
  private *level(from: number, to: number): Generator<number> {
    for (let i = from; i < to; i++) {
      yield i
      if (isPunct(this.tokens[i], '(')) i = this.closeOf(i) - 1
    }
  }

  private read(open: number): Omit<KnownColumns, 'owner'> {
    const { tokens } = this
    const close = this.closeOf(open)
    const joints = [...this.level(open + 1, close)].filter((i) => joinsQueries(tokens, i))
    // The first query of a UNION names the columns.
    const first = this.branch(open, open + 1, joints[0] ?? close)
    const columns = [...first.columns]
    let { complete } = first
    joints.forEach((joint, k) => {
      // UNION ALL BY NAME: also those that only the later query has.
      const by = ['all', 'distinct'].includes(tokens[joint + 1]?.word ?? '') ? joint + 2 : joint + 1
      if (tokens[by]?.word !== 'by' || tokens[by + 1]?.word !== 'name' || columns.length > MAX_COLUMNS) return
      const next = this.branch(open, by + 2, joints[k + 1] ?? close)
      const names = new Set(columns.map((column) => foldName(column.name)))
      columns.push(...next.columns.filter((column) => !names.has(foldName(column.name))))
      if (!next.complete) complete = false
    })
    return { columns, complete }
  }

  /** The columns of one query, directly in the bracket that opens at `open`, from token `from` up to `to`. */
  private branch(open: number, from: number, to: number): Omit<KnownColumns, 'owner'> {
    const { tokens } = this
    if (isPunct(tokens[from], '(')) {
      // ((SELECT ...)) and (SELECT ...) UNION ...: the query in those brackets. Not ((SELECT ...) x JOIN ...).
      const after = this.closeOf(from) + 1
      if (after >= to || ['order', 'limit'].includes(tokens[after].word)) return this.output(from)
    }
    let select = -1
    let kind = ''
    for (const i of this.level(from, to)) {
      const { word } = tokens[i]
      if (isPunct(tokens[i - 1], '.')) continue
      // Not the words of the WITH list that can come first, which are names.
      if (kind === '' && (QUERY_STARTS.has(word) || CHANGES.has(word)) && word !== 'with') kind = word
      // INSERT INTO t ... RETURNING a, b: of the table that is changed, which is named first.
      if (CHANGES.has(kind)) {
        if (word !== 'returning') continue
        const named = this.sources(open, from, i).sort((a, b) => a.at - b.at)
        const given = this.selectList(i + 1, to, named.slice(0, 1))
        // The rows of the others may have more, by a `*`.
        return kind === 'insert' || (kind !== 'merge' && named.length === 1) ? given : { ...given, complete: false }
      }
      // Also the SELECT that comes after its FROM.
      if (word === 'select' && select === -1) select = i
      if (word === 'values' && kind === 'values') return this.values(i + 1)
    }
    const sources = this.sources(open, from, to)
    if (select !== -1) return this.selectList(select + 1, to, sources)
    // FROM t without a SELECT, and a join in brackets.
    return kind === 'from' || kind === '' ? this.everything(sources) : UNKNOWN
  }

  /** VALUES (1, 2) gives col0 and col1. */
  private values(open: number): Omit<KnownColumns, 'owner'> {
    if (!isPunct(this.tokens[open], '(')) return UNKNOWN
    return { columns: this.items(open + 1, this.closeOf(open)).map((_, k) => named(`col${k}`)), complete: true }
  }

  private everything(sources: TableReference[]): Omit<KnownColumns, 'owner'> {
    const columns: CatalogColumn[] = []
    let complete = sources.length > 0
    for (const ref of sources) {
      // A SEMI or ANTI JOIN only chooses rows: the table it names gives no columns.
      if (this.tokens[ref.at - 1]?.word === 'join' && ['semi', 'anti'].includes(this.tokens[ref.at - 2]?.word ?? '')) continue
      const known = this.of(ref)
      if (!known.complete) complete = false
      if (columns.length <= MAX_COLUMNS) columns.push(...known.columns)
    }
    return { columns, complete }
  }

  /** The items of a list from `from` up to `to`, or to the word that ends a select list, each as the tokens directly in it. */
  private items(from: number, to: number): number[][] {
    const { tokens } = this
    const items: number[][] = []
    let item: number[] = []
    // Lists and structs, whose commas are between values.
    let literals = 0
    for (const i of this.level(from, to)) {
      const token = tokens[i]
      if (isPunct(token, '[') || isPunct(token, '{')) literals++
      else if ((isPunct(token, ']') || isPunct(token, '}')) && literals > 0) literals--
      if (literals === 0 && isPunct(token, ',')) {
        items.push(item)
        item = []
        continue
      }
      const ends = LIST_ENDS.has(token.word) && !isPunct(tokens[i - 1], '.') && (token.word !== 'except' || joinsQueries(tokens, i))
      if (ends && (token.word !== 'from' || introducesTable(tokens, this.inside, this.start, i))) break
      item.push(i)
    }
    if (item.length > 0) items.push(item)
    return items
  }

  private selectList(from: number, to: number, sources: TableReference[]): Omit<KnownColumns, 'owner'> {
    const { tokens } = this
    if (tokens[from]?.word === 'distinct' || tokens[from]?.word === 'all') from++
    if (tokens[from]?.word === 'on' && isPunct(tokens[from + 1], '(')) from = this.closeOf(from + 1) + 1
    const columns: CatalogColumn[] = []
    let complete = true
    for (const item of this.items(from, to)) {
      if (columns.length > MAX_COLUMNS) break
      const star = this.star(item, sources)
      if (star) {
        columns.push(...star.columns)
        if (!star.complete) complete = false
        continue
      }
      const column = this.itemColumn(item, sources)
      // COLUMNS(...) gives any number of them, and so does the UNNEST of a struct.
      const calls = (name: string): boolean => item.some((i) => tokens[i].word === name && isPunct(tokens[i + 1], '('))
      if (calls('columns') || (!column && calls('unnest'))) complete = false
      // One without a name keeps its place, as names given to the query from outside go by that.
      columns.push(column ?? named(''))
    }
    return { columns, complete }
  }

  /** What `*` or `t.*` gives, without what EXCLUDE leaves out and as RENAME names it. Null for an item that is neither. */
  private star(item: number[], sources: TableReference[]): Omit<KnownColumns, 'owner'> | null {
    const { tokens } = this
    // A star comes first, or after names with a dot after each: "a * b" multiplies.
    const at = item.findIndex((i) => isPunct(tokens[i], '*'))
    const path = item.slice(0, Math.max(at, 0))
    if (at === -1 || at % 2 !== 0 || !path.every((i, k) => (k % 2 === 0 ? isName(tokens[i]) : isPunct(tokens[i], '.')))) return null
    const known = this.everything(at === 0 ? sources : this.owners(tokens[item[at - 2]].value, sources))
    const left = new Set<string>()
    const names = new Map<string, string>()
    for (let k = at + 1; k + 1 < item.length; k++) {
      const { word } = tokens[item[k]]
      if (word !== 'exclude' && word !== 'except' && word !== 'rename') continue
      const next = item[k + 1]
      const bracketed = isPunct(tokens[next], '(')
      const to = bracketed ? this.closeOf(next) : next + (word === 'rename' ? 3 : 1)
      for (let i = bracketed ? next + 1 : next; i < Math.min(to, this.end); i++) {
        if (!isName(tokens[i])) continue
        if (word !== 'rename') left.add(foldName(tokens[i].value))
        else if (tokens[i + 1]?.word === 'as' && isName(tokens[i + 2])) {
          names.set(foldName(tokens[i].value), tokens[i + 2].value)
          i += 2
        }
      }
    }
    const columns = known.columns
      .filter((column) => !left.has(foldName(column.name)))
      .map((column) => ({ ...column, name: names.get(foldName(column.name)) ?? column.name }))
    return { columns, complete: known.complete }
  }

  /** The tables a name in front of a dot can mean. */
  private owners(name: string, sources: TableReference[]): TableReference[] {
    return sources.filter((ref) => {
      const own = ref.alias ?? ref.parts?.at(-1)
      return own !== undefined && same(own, name)
    })
  }

  /** The column an item of a select list gives, by the name it has there; undefined when it has none one would write. */
  private itemColumn(item: number[], sources: TableReference[]): CatalogColumn | undefined {
    const t = item.map((i) => this.tokens[i])
    // DuckDB's "name: expression", and not the "name::type" of a cast.
    if (['word', 'quoted', 'string'].includes(t[0]?.kind) && isPunct(t[1], ':') && !isPunct(t[2], ':')) return named(t[0].value)
    const last = t.at(-1)
    const previous = t.at(-2)
    if (!last) return undefined
    if (previous?.word === 'as' && last.kind !== 'number' && last.kind !== 'punct') return named(last.value)
    if (!isName(last) || VALUE_WORDS.has(last.word)) return undefined
    // A plain column, with what it is of in front of it or not.
    if (t.length % 2 === 1 && t.every((token, k) => (k % 2 === 0 ? isName(token) : isPunct(token, '.')))) {
      for (const ref of t.length === 1 ? sources : this.owners(t[t.length - 3].value, sources)) {
        const column = this.of(ref).columns.find((each) => same(each.name, last.value))
        if (column) return column
      }
      return named(last.value)
    }
    if (!previous) return undefined
    // An alias without AS comes after something finished, and is no unit, as in INTERVAL 3 days or INTERVAL (n) days,
    // nor the zone of AT TIME ZONE zone.
    if (UNIT.test(last.word) && t.at(isPunct(previous, ')') ? -4 : -3)?.word === 'interval') return undefined
    if (previous.word === 'zone' && t.at(-3)?.word === 'time') return undefined
    const finished =
      previous.kind === 'punct' ? [')', ']', '}'].includes(previous.value) : previous.kind !== 'word' || finishes(previous.word)
    return finished && (last.kind === 'quoted' || finishes(last.word)) ? named(last.value) : undefined
  }
}

/** Words after which an open bracket holds a query rather than an expression. */
const BRACKETED_QUERY = new Set(['in', 'exists', 'any', 'some', 'all', 'materialized', 'from', 'join', 'lateral', 'copy'])

/**
 * What the words before a cursor that comes after token `before` say can come there. `queries` are the open
 * brackets known to hold a query: those of WITH, and of the tables.
 */
function positionAt(tokens: Token[], inside: Int32Array, start: number, before: number, queries: ReadonlySet<number>): Position {
  let first = tokens[start]?.word ?? ''
  if (first === 'with') {
    for (let i = start; i <= before && first === 'with'; i++) {
      if (inside[i] === inside[start] && (tokens[i].word === 'select' || CHANGES.has(tokens[i].word))) first = tokens[i].word
    }
  }
  const previous = before < start ? '' : tokens[before].word
  const bracket = cursorBracket(tokens, inside, start, before)
  // The WHEN ... THEN of a MERGE has no END.
  let cases = first === 'merge' ? 1 : 0
  for (let i = start; i <= before; i++) {
    if (inside[i] !== bracket || isPunct(tokens[i - 1], '.')) continue
    if (tokens[i].word === 'case') cases++
    else if (tokens[i].word === 'end' && cases > 0) cases--
  }
  return { place: placeAt(tokens, inside, start, before, queries), previous, first, inCase: cases > 0 }
}

function placeAt(tokens: Token[], inside: Int32Array, start: number, before: number, queries: ReadonlySet<number>): Place {
  if (before < start) return 'statement'
  const { word } = tokens[before]
  const opener = before > start ? tokens[before - 1].word : ''
  if (word === 'explain' || (word === 'analyze' && opener === 'explain')) return 'statement'
  const defined = columnPlace(tokens, inside, start, before)
  if (defined) return defined
  if (joinsQueries(tokens, before) || (word === 'all' && joinsQueries(tokens, before - 1))) return 'query'
  if (word === 'as' && startsCreateBody(tokens, inside, start, before)) return 'query'
  if (isPunct(tokens[before], '(')) {
    if (BRACKETED_QUERY.has(opener) || queries.has(before)) return 'query'
    if (opener === 'as' && startsCreateBody(tokens, inside, start, before - 1)) return 'query'
    // OVER (...) and WINDOW w AS (...), but not CAST(x AS decimal(...)), whose bracket comes after the type.
    if (opener === 'over' || opener === 'as') return 'window'
  }
  if (['create', 'drop', 'alter'].includes(tokens[start].word)) {
    let i = start + 1
    while (i <= before && definesNext(tokens[i].word)) i++
    // After IF EXISTS only the name of what is there can come.
    if (i > before && word !== 'exists') return 'definition'
  }
  return finishedAt(tokens, start, before) ? 'follows' : 'expression'
}

/** What comes after token `before` where that is in a cast with `::`, or defines a column; null anywhere else. */
function columnPlace(tokens: Token[], inside: Int32Array, start: number, before: number): Place | null {
  if (isPunct(tokens[before], ':') && isPunct(tokens[before - 1], ':')) return 'type'
  const first = tokens[start].word
  const { word } = tokens[before]
  if (first === 'alter' && tokens[start + 1]?.word === 'table') {
    if (word === 'type') return 'type'
    // ADD x, ADD COLUMN x and ADD COLUMN IF NOT EXISTS x, before its type.
    let i = before - 1
    if (tokens[i].word === 'exists') i -= 3
    if (tokens[i]?.word === 'column') i--
    const names = !['column', 'if', 'not', 'exists'].includes(word) && !constrains(word)
    return tokens[i]?.word === 'add' && names ? 'type' : null
  }
  // CREATE TABLE t (a integer, b ...): the first bracket of the statement, and no query in it or before it.
  const open = inside[before]
  if (first !== 'create' || open === -1 || inside[open] !== -1 || before <= open) return null
  const words = tokens.slice(start, open).map((token) => token.word)
  if (!words.includes('table') || words.includes('as') || tokens.slice(start, open).some((token) => isPunct(token, '('))) return null
  if (isPunct(tokens[before], ',')) return null
  const begins = before - 1 === open || (isPunct(tokens[before - 1], ',') && inside[before - 1] === open)
  if (begins) return constrains(word) ? 'column' : 'type'
  return finishedAt(tokens, start, before) ? 'column' : null
}

/** Whether the token at `index` ends an expression, a table or an alias, so that a clause can come after it. */
function finishedAt(tokens: Token[], start: number, index: number): boolean {
  if (index < start) return false
  const token = tokens[index]
  if (token.kind === 'punct') {
    // The star of "SELECT *", "t.*" and "count(*", and not the one that multiplies.
    if (token.value === '*') return isPunct(tokens[index - 1], '.') || !finishedAt(tokens, start, index - 1)
    return [')', ']', '}'].includes(token.value)
  }
  if (token.kind !== 'word') return true
  // A name after a dot is one whatever it reads, and the word a statement starts with is none.
  if (isPunct(tokens[index - 1], '.')) return true
  // GROUP BY ALL, and not the ALL of UNION ALL or SELECT ALL.
  return index > start && (finishes(token.word) || (token.word === 'all' && tokens[index - 1].word === 'by'))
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
  const scope = scopeAt(tokens, inside, start, before, new Set(ctes.map((cte) => cte.open)))
  const queries = new QueryColumns(tokens, inside, start, end, references, ctes, (parts) => suggestions.resolve(parts))

  if (wantsType) {
    // The type names DuckDB knows as keywords: integer, varchar, decimal and the like.
    suggestions.keywords(() => 0)
  } else if (qualifiers.length > 0) {
    if (!wantsTable && !wantsDatabase) {
      // alias.column or table.column
      // An alias and an unaliased table's name compete by scope; at the same distance the
      // alias wins, as the nearest picks the first of equals and aliases come first.
      const aliased = (ref: TableReference): boolean => ref.alias !== null && same(ref.alias, qualifiers[0])
      const unaliased = (ref: TableReference): boolean =>
        ref.alias === null && ref.parts !== null && same(ref.parts.at(-1)!, qualifiers[0])
      const reference =
        qualifiers.length === 1
          ? scope.nearest([...references.filter(aliased), ...references.filter(unaliased)])
          : undefined
      if (reference) {
        const { columns, owner } = queries.of(reference)
        suggestions.columns(columns, owner ?? qualifiers[0], 0)
      } else {
        // Its FROM may still be to come. A name defined in WITH hides a table of the same name.
        const defined = qualifiers.length === 1 ? queries.defined(qualifiers[0], before) : undefined
        const object = defined ? undefined : suggestions.resolve(qualifiers)
        if (defined) suggestions.columns(defined.columns, qualifiers[0], 0)
        else if (object) suggestions.columns(object.columns, object.name, 0)
      }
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
    suggestions.functions(true, called, 4, () => 4)
  } else {
    const offer = (from: TableReference[], rank: number): boolean => {
      const known = from.map((reference) => ({ alias: reference.alias, ...queries.of(reference) }))
      for (const { alias, owner, columns } of known) suggestions.columns(columns, alias ?? owner ?? 'subquery', rank)
      return known.length > 0 && known.every(({ complete }) => complete)
    }
    const aliases = (from: TableReference[], rank: number): void =>
      suggestions.names(from.flatMap(({ alias }) => (alias === null ? [] : [alias])), 'alias', rank)
    // The brackets around the cursor, and of them the one that holds the query it is in. A subquery that
    // the cursor is in is no table to it: what it has is what is being typed.
    const around = new Set<number>()
    let query = -1
    for (let open = cursorBracket(tokens, inside, start, before); open !== -1; open = inside[open]) {
      around.add(open)
      if (query === -1 && QUERY_STARTS.has(tokens[open + 1]?.word ?? '')) query = open
    }
    const usable = references.filter(({ bracket }) => bracket === undefined || !around.has(bracket))
    // The columns the query at the cursor can use. Those of the statement's other queries are only offered while
    // it is not known what all of these are, as before its FROM is written: then one of them may be the one meant.
    const seen = usable.filter((reference) => scope.sees(reference))
    const others = usable.filter((reference) => !scope.sees(reference))
    const selects = tokens.findLastIndex((token, i) => i <= before && token.word === 'select' && inside[i] === query)
    // The table that INSERT INTO t SELECT ... fills is not one its query reads.
    const reads = seen.some(({ at }) => inside[at] === query && !(tokens[at - 1]?.word === 'into' && at < selects))
    const complete = offer(seen, RANK.column)
    // Those of what WITH defines come first while no table is named, as that is there to be read.
    if (!reads) {
      for (const { owner, columns } of queries.allDefined(before)) suggestions.columns(columns, owner ?? 'subquery', RANK.column)
    }
    if (!reads || !complete) offer(others, RANK.alias)
    aliases(seen, RANK.alias)
    aliases(others, RANK.clause)
    suggestions.names(cteNames, 'defined in WITH', RANK.alias)
    suggestions.currentObjects(RANK.object)
    const known = [...ctes.map((cte) => cte.open), ...references.flatMap(({ bracket }) => bracket ?? [])]
    const position = positionAt(tokens, inside, start, before, new Set(known))
    suggestions.functions(false, called, RANK.common, functionRank)
    suggestions.keywords((word) => keywordRank(word, position))
    suggestions.databases(RANK.database)
  }

  return { from, to, items: suggestions.items }
}
