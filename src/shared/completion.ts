/**
 * What to suggest at a place in a SQL script, given the attached databases.
 *
 * This reads the text the way a person skims it, not the way DuckDB parses it:
 * it finds the statement around the cursor, the tables that statement names
 * and their aliases, and what kind of thing is expected at the cursor. Half
 * written SQL is the normal case, so nothing here may fail on it.
 */
import { AGGREGATES, CONSTRAINT_WORDS, NOW, RANK, constrains, definesNext, finishes, functionRank, keywordRank, tableFunctionRank } from './completionRanks'
import type { Place, Position } from './completionRanks'
import { fileSourceAt } from './fileSources'
import type { FileColumns, FileSource } from './fileSources'
import { SYNTAX_FUNCTIONS, describeFunction, helpOf, macroSignatures, optionsOf, parametersShort, plainText, signaturesFor } from './functionHelp'
import { COMMON_OPTIONS, COPY_SWITCHES, COPY_TO_OPTIONS, UNITS, columnListAt, copyOptionAt, copyValues, fixedWords } from './fixedPlaces'
import { foldName, nameInSql, objectNameParts, quotedName, sameName, unquotedName } from './names'
import type { CatalogColumn, CatalogDatabase, CatalogMacro, CatalogObject, FunctionHelp, Vocabulary } from './protocol'
import { fieldsAlong } from './structFields'
import { chainTo, createdKind, cursorBracket, isName, isPunct, openingBracket, statementAround } from './tokenTests'
import { LINE_BLANKS, blockCommentEnd, dollarTagAt, isBlank, isQuote, lineCommentEnd, numberAt, quotedEnd, wordAt } from './tokens'

export type CompletionKind = 'column' | 'table' | 'view' | 'schema' | 'database' | 'function' | 'keyword' | 'alias' | 'setting'

export interface CompletionItem {
  label: string
  kind: CompletionKind
  /** The text to put in the script: the name, quoted if it needs quotes. */
  insertText: string
  /** True when insertText is a snippet in which `$0` marks where the cursor goes. */
  snippet?: boolean
  detail?: string
  /** The function it is of, for what it does. See `describeItem`. */
  help?: FunctionHelp
  /** What it is, in a sentence, where that is known and it is no function. */
  description?: string
  /** The name by itself, where the label has the schema in front of it. See `filterText`. */
  bare?: string
  /** Lower comes first. */
  rank: number
  /**
   * Which comes first of those of one rank, as DuckDB looks for a bare name in the query window: 0 for its temporary
   * tables, 1 for what is in its current schema where that is not main. Left out for the others, which come after. Of
   * keywords and options it is 0 for those the very place is for or that are written most, and of functions 1 for the aggregates written most.
   * Of columns it is 0 for those a join is most likely made by.
   */
  near?: 0 | 1
  /** Of a column that is written with its table: whether the query has chosen this one of those of its name, which then comes before the others. */
  chosen?: true
}

export interface Completion {
  /** The range of the script the chosen item replaces: the word being typed. */
  from: number
  to: number
  items: CompletionItem[]
  /**
   * Set where the word being typed may be an alias the user is giving as well as the next word of the statement:
   * right after a `table` in FROM or JOIN, which may be followed by WHERE or JOIN, or after a `column`'s expression in
   * the SELECT list, which may be followed by FROM. See `namesAlias` and `offeredUnasked`.
   */
  mayBeAlias?: 'table' | 'column'
  /**
   * Set where the word being typed may be a name the user makes up, which no list can know: an alias, or the name
   * of what a statement makes, such as a new table, a column of it, or a query in WITH. See `offeredUnasked` and
   * `enterTakes`.
   */
  mayBeNew?: true
  /** The words, in lower case, that can stand there in place of the name of what a statement makes: see `wordsForName`. */
  insteadOfName?: ReadonlySet<string>
  /**
   * Set where it is not known what the columns are, as in a select list whose FROM is not written yet. Only names that
   * start with what is typed are offered there, so the list has to be made again with each letter that is added:
   * narrowing the one there is would bring back those that only have the letters somewhere in them.
   */
  startsOnly?: true
  /** Set there when what is typed is the whole name of a column of some table. See `offeredUnasked`. */
  isColumn?: true
  /** Set in a name in double quotes, which is all there is to choose from there: `from` and `to` are around the quotes too. */
  quoted?: true
}

export interface CompletionContext {
  catalog: CatalogDatabase[]
  /** The query window's current database. */
  database: string
  /** Its current schema; main where it is left out. */
  schema?: string
  /** Its temporary tables and views, which are in none of the databases of the catalog. */
  temporary?: CatalogObject[]
  /** The columns of the files it has read, which are in no catalog. */
  files?: FileColumns
  vocabulary: Vocabulary
}

export interface Token {
  kind: 'word' | 'quoted' | 'string' | 'number' | 'punct'
  /** A name as DuckDB sees it: a quoted identifier without its quotes. */
  value: string
  /** Lower-cased text of a word; empty for everything else, so quoted names never read as keywords. */
  word: string
  start: number
  end: number
}

/**
 * What can follow a number, with nothing between, while the number is still
 * being typed: digit separators as in `1_000`, and an exponent with no digits
 * yet as in `1e`. `numberAt` stops before these, so they lex as a word.
 */
const NUMBER_TAIL = /^(?:_[\d_]*)?(?:[eE][\d_]*)?$/
/** A line with nothing on it before GO, and nothing after it but a semicolon and a line comment. */
const BEFORE_GO = new RegExp(`^[${LINE_BLANKS}]*$`)
const AFTER_GO = new RegExp(`^[${LINE_BLANKS}]*;?[${LINE_BLANKS}]*(--.*)?\\r?$`)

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
export function lex(sql: string, offset: number): { tokens: Token[]; blocked: boolean } {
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
      const close = blockCommentEnd(sql, i)
      const end = close === -1 ? length : close
      if (covers(i, end, close !== -1)) blocked = true
      i = end
    } else if (isQuote(ch)) {
      const close = quotedEnd(sql, i)
      const end = close === -1 ? length : close
      if (covers(i, end, close !== -1)) blocked = true
      const body = sql.slice(i + 1, close === -1 ? end : end - 1)
      tokens.push(
        ch === "'"
          ? { kind: 'string', value: body, word: '', start: i, end }
          : { kind: 'quoted', value: body.replaceAll(ch + ch, ch), word: '', start: i, end }
      )
      i = end
    } else if (dollarTagAt(sql, i) !== null) {
      const tag = dollarTagAt(sql, i)!
      const close = sql.indexOf(tag, i + tag.length)
      const end = close === -1 ? length : close + tag.length
      if (covers(i, end, close !== -1)) blocked = true
      tokens.push({ kind: 'string', value: '', word: '', start: i, end })
      i = end
    } else {
      const word = wordAt(sql, i)
      const number = word ? null : numberAt(sql, i)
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
export const TABLE_INTRODUCERS = new Set([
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

/** Words after which the table named can be given an alias without AS. The INTO is that of MERGE. */
const ALIASES_TABLE = new Set(['from', 'join', 'using', 'on', 'update', 'into'])

/** Functions written with FROM inside their brackets: extract(year FROM d), trim(both ' ' FROM s). */
const FROM_INSIDE = new Set(['extract', 'trim', 'substring', 'overlay', 'position'])

/**
 * For each token, the index of the open bracket it is directly inside, or -1
 * when it is inside none. A semicolon ends every bracket still open. Worked
 * out once for the whole script: looking back from each FROM instead takes
 * seconds on one long statement with thousands of them.
 */
export function enclosingBrackets(tokens: Token[]): Int32Array {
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
export function introducesTable(tokens: Token[], inside: Int32Array, start: number, index: number): boolean {
  if (PIVOTS.has(tokens[index].word)) return pivotsTable(tokens, inside, start, index)
  if (tokens[index].word === 'update') return !['do', 'then'].includes(tokens[index - 1]?.word ?? '')
  if (tokens[index].word === 'into') return !unpivotsInto(tokens, inside, start, index)
  if (tokens[index].word === 'table' && tokens[index - 1]?.word === 'as') return !makesTableMacro(tokens, start, index)
  if (tokens[index].word !== 'from') return true
  if (namesFile(tokens, inside, start, index)) return false
  if (tokens[index - 1]?.word === 'distinct' && ['is', 'not'].includes(tokens[index - 2]?.word ?? '')) return false
  const open = inside[index]
  return open === -1 || !FROM_INSIDE.has(tokens[open - 1]?.word ?? '')
}

/** Whether the INTO at token `index` is that of UNPIVOT t ON a, b INTO NAME n VALUE v, which names the columns it makes. */
function unpivotsInto(tokens: Token[], inside: Int32Array, start: number, index: number): boolean {
  for (let k = index - 1; k >= start; k--) {
    if (inside[k] !== inside[index]) continue
    if (tokens[k].word === 'unpivot' || tokens[k].word === 'pivot_longer') return true
    if (['select', 'insert', 'merge', 'from'].includes(tokens[k].word)) return false
  }
  return false
}

/** Whether the TABLE at token `index` comes after the AS of CREATE MACRO m() AS TABLE, which a query follows. */
function makesTableMacro(tokens: Token[], start: number, index: number): boolean {
  return tokens[start]?.word === 'create' && tokens.slice(start, index).some((token) => token.word === 'macro' || token.word === 'function')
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
export interface CommonTable {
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
export interface TableReference {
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
  /** The index of its first token where it is written, also in a join in brackets. */
  written: number
  /** The file it is, or that a function reads, where it may be one. A table of that name in quotes comes first. */
  source?: FileSource
}

/** Whether `name` in front of a dot means the table of a reference that has no alias, by the name DuckDB gives it. */
export function isCalled({ alias, parts, source }: TableReference, name: string): boolean {
  if (alias !== null) return false
  return (parts !== null && sameName(parts.at(-1)!, name)) || (source?.name != null && sameName(source.name, name))
}

/** Words that start a query in brackets after FROM or JOIN, as opposed to a join in brackets. */
export const QUERY_STARTS = new Set(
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

/** Whether `name` in front of a dot means the table of a reference, by its alias where it has one. */
function means(name: string, reference: TableReference): boolean {
  return reference.alias === null ? isCalled(reference, name) : same(reference.alias, name)
}

/** The index of the bracket that closes the one at `open`; `end` if it is never closed. */
function closingBracket(tokens: Token[], open: number, end: number): number {
  let depth = 0
  for (let i = open; i < end; i++) {
    // Not by isPunct: queries deep in each other are gone through from each bracket, and this is most of the work then.
    const { kind, value } = tokens[i]
    if (kind !== 'punct') continue
    if (value === '(') depth++
    else if (value === ')' && --depth === 0) return i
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
 * `typed` is the word the cursor is in, if it is in one. `mayNameTable` says
 * whether it stands where a table's alias does, and `namesColumn` whether it is
 * among the names of the columns given after one: FROM t AS x(a, b).
 */
export function readStatement(
  tokens: Token[],
  inside: Int32Array,
  start: number,
  end: number,
  reserved: Set<string>,
  typed: Token | undefined
): {
  references: TableReference[]
  ctes: CommonTable[]
  tableCommas: Set<number>
  otherUsings: Set<number>
  mayNameTable: boolean
  namesColumn: boolean
} {
  const references: TableReference[] = []
  let mayNameTable = false
  let namesColumn = false
  const typedAt = typed ? tokens.indexOf(typed) : -1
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
  const createsIndex = tokens[createdKind(tokens, start)]?.word === 'index'
  const canBeAlias = (token: Token | undefined): token is Token =>
    token?.kind === 'quoted' || (token?.kind === 'word' && !NEVER_ALIAS.has(token.word) && !reserved.has(token.word))

  /** Reads one table reference starting at `i`, after the word `introducer`, and returns the index after it. */
  const readReference = (i: number, introducer: string): number => {
    // JOIN LATERAL (SELECT ...) x: a subquery like any other.
    if (tokens[i]?.word === 'lateral' && isPunct(tokens[i + 1], '(')) i++
    const at = i
    const bracket = isPunct(tokens[i], '(') ? { bracket: i } : {}
    let parts: string[] | null = null
    let source: FileSource | null = null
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
      // FROM 'orders.csv' AS o: a file DuckDB reads as a table. Its columns are known only once it has
      // been read, but its alias hides a table of the same name.
      source = fileSourceAt(tokens, i)
      i++
    } else if (isName(tokens[i]) && i < end) {
      source = fileSourceAt(tokens, i)
      parts = [tokens[i].value]
      i++
      while (isPunct(tokens[i], '.') && isName(tokens[i + 1]) && i + 1 < end) {
        parts.push(tokens[i + 1].value)
        i += 2
      }
      if (NAMES_ONLY.has(introducer)) {
        // Not while the name is being typed: it may be the start of a longer one.
        if (tokens[i - 1] !== typed) references.push({ parts, alias: null, columnAliases: [], at, written: at })
        return i
      }
      if (isPunct(tokens[i], '(') && i < end) {
        // INSERT INTO t (a, b): the table, then the columns to fill. No alias follows.
        if (introducer === 'into') {
          references.push({ parts, alias: null, columnAliases: [], at, written: at })
          return skipBrackets(tokens, i, end)
        }
        // A table function such as read_csv(...): its columns are not in the catalog.
        parts = null
        i = skipBrackets(tokens, i, end)
      }
    } else {
      return i
    }
    // range(3) WITH ORDINALITY AS r(x, n): the rows of a table function numbered, and its alias after that.
    if (tokens[i]?.word === 'with' && tokens[i + 1]?.word === 'ordinality' && i + 1 < end) i += 2
    let alias: string | null = null
    const columnAliases: string[] = []
    // INSERT INTO t takes an alias after AS only: what follows it is a word of the statement.
    const aliased = ALIASES_TABLE.has(introducer) && (introducer !== 'into' || tokens[at - 2]?.word === 'merge')
    if (typed && i < end && tokens[i] === typed && aliased) mayNameTable = true
    if (i < end && tokens[i].word === 'as') i++
    if (i < end && canBeAlias(tokens[i])) {
      // The word being typed is not an alias yet: it may be the start of WHERE or JOIN.
      if (tokens[i] !== typed) alias = tokens[i].value
      i++
      // Column aliases: FROM t AS x(a, b). They rename the table's first columns.
      if (isPunct(tokens[i], '(') && i < end) {
        if (typedAt !== -1 && inside[typedAt] === i) namesColumn = true
        const after = skipNames(tokens, i, end)
        for (let k = i + 1; k < after - 1; k++) {
          if (isName(tokens[k]) && tokens[k] !== typed) columnAliases.push(tokens[k].value)
        }
        i = after === -1 ? skipBrackets(tokens, i, end) : after
      }
    }
    references.push({ parts, alias, columnAliases, ...bracket, at, written: at, ...(source ? { source } : {}) })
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
      if (target) references.push({ parts: target.parts, alias: 'excluded', columnAliases: [], at: i, written: i })
    }
    if (
      using ||
      pivot ||
      (token.word === 'from' && introducesTable(tokens, inside, start, i)) ||
      token.word === 'join' ||
      (token.word === 'update' && introducesTable(tokens, inside, start, i)) ||
      (token.word === 'into' && introducesTable(tokens, inside, start, i))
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
  return { references, ctes, tableCommas, otherUsings, mayNameTable, namesColumn }
}

// Catalog names and aliases are told apart as DuckDB tells them: by every letter but A to Z as written.
const same = sameName

/** The schema objects without a schema name are looked up in. */
const DEFAULT_SCHEMA = 'main'

/** The database DuckDB has a query window's temporary tables in. */
const TEMPORARY = 'temp'

/** Completion for one request: the catalog lookups and the list being built. */
export class Suggestions {
  readonly items: CompletionItem[] = []
  private readonly seen = new Set<string>()
  private readonly reserved: Set<string>
  private readonly current: CatalogDatabase | undefined
  /** The schema a bare name is looked up in first, after the temporary tables. */
  private readonly schema: string
  private readonly temporary: CatalogObject[]

  constructor(
    private readonly context: CompletionContext,
    private readonly prefix: string,
    /** Whether the name is typed in quotes, which it then keeps whether it needs them or not. */
    private readonly quoted = false
  ) {
    this.reserved = new Set(context.vocabulary.keywords.filter((keyword) => keyword.reserved).map((k) => k.name))
    this.current = this.database(context.database)
    this.schema = context.schema ?? DEFAULT_SCHEMA
    this.temporary = context.temporary ?? []
  }

  get reservedWords(): Set<string> {
    return this.reserved
  }

  database(name: string): CatalogDatabase | undefined {
    return this.context.catalog.find((database) => same(database.name, name))
  }

  private quote(name: string): string {
    return this.quoted ? quotedName(name) : nameInSql(name, this.reserved)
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
   * looked for among the window's temporary tables first, then in its current
   * schema and then in main. Failing that, it is taken from another schema of
   * the database, the first by schema name, though DuckDB may not find it
   * there: what else the search_path setting names is not known here, and a
   * guess that may be wrong is more use while typing than nothing.
   */
  resolve(parts: string[]): CatalogObject | undefined {
    const find = (database: CatalogDatabase | undefined, schema: string | null, name: string): CatalogObject | undefined => {
      const objects = database?.objects.filter((object) => same(object.name, name)) ?? []
      if (schema !== null) return objects.find((object) => same(object.schema, schema))
      return (
        objects.find((object) => same(object.schema, this.schema)) ??
        objects.find((object) => same(object.schema, DEFAULT_SCHEMA)) ??
        objects.sort((a, b) => a.schema.localeCompare(b.schema))[0]
      )
    }
    if (parts.length === 1) return this.temporaryOf(parts[0]) ?? find(this.current, null, parts[0])
    if (parts.length === 2) {
      const [first, name] = parts
      // The temporary tables are in a main schema of their own, which comes before that of the database.
      const temporary = same(first, DEFAULT_SCHEMA) || same(first, TEMPORARY) ? this.temporaryOf(name) : undefined
      // schema.table in this database, or database.table: in the current schema of this one, and in the main schema of another.
      const database = this.database(first)
      const own = database === this.current ? find(database, this.schema, name) : undefined
      return temporary ?? find(this.current, first, name) ?? own ?? find(database, DEFAULT_SCHEMA, name)
    }
    if (parts.length !== 3) return undefined
    if (same(parts[0], TEMPORARY)) return same(parts[1], DEFAULT_SCHEMA) ? this.temporaryOf(parts[2]) : undefined
    return find(this.database(parts[0]), parts[1], parts[2])
  }

  private temporaryOf(name: string): CatalogObject | undefined {
    return this.temporary.find((object) => same(object.name, name))
  }

  isTemporary(object: CatalogObject): boolean {
    return this.temporary.includes(object)
  }

  /**
   * Those without a name, as `count(*)` of a subquery is, are left out. `path` is what is written in front of each,
   * where its name alone would not say which is meant, and `more` what else there is to say of one of those.
   */
  columns(
    columns: CatalogColumn[],
    owner: string,
    rank: number,
    path: string[] = [],
    more?: (name: string) => Pick<CompletionItem, 'near' | 'chosen'>
  ): void {
    for (const column of columns) {
      if (column.name === '') continue
      const name = [...path, column.name]
      this.add({
        label: name.join('.'),
        kind: 'column',
        insertText: name.map((part) => this.quote(part)).join('.'),
        ...(path.length > 0 ? { bare: column.name, ...more?.(column.name) } : {}),
        // The type of what a query works out is not known here.
        detail: column.type === '' ? owner : `${column.type} · ${owner}`,
        rank
      })
    }
  }

  /** The window's own temporary tables and views, which DuckDB finds by their bare name before any other. */
  temporaryObjects(rank: number): void {
    for (const { kind, name } of this.temporary) {
      this.add({ label: name, kind, insertText: this.quote(name), detail: `temporary ${kind}`, rank, near: 0 })
    }
  }

  /**
   * Tables and views of one schema, by bare name, as after its name and a dot. After "main." the window's temporary ones
   * come before those of its database, and hide those of the same name. Not where the name of the database is written
   * in front of that of the schema (`inFull`), which leads to its own alone.
   */
  objects(database: CatalogDatabase, schema: string, rank: number, inFull = false): void {
    const hides = !inFull && database === this.current && same(schema, DEFAULT_SCHEMA)
    if (hides) this.temporaryObjects(rank)
    this.listed(database, schema, rank, hides ? (name) => this.temporaryOf(name) !== undefined : undefined)
  }

  /** The tables and views of one schema that are not `hidden`. */
  private listed(database: CatalogDatabase, schema: string, rank: number, hidden?: (name: string) => boolean): void {
    for (const { kind, name, schema: own } of database.objects) {
      if (!same(own, schema) || hidden?.(name)) continue
      this.add({ label: name, kind, insertText: this.quote(name), detail: `${kind} in ${database.name}.${own}`, rank, ...this.nearness(database, own) })
    }
  }

  /** A table or view by a name of several parts, which is found by its own as well. */
  private qualified(database: CatalogDatabase, object: CatalogObject, path: string[], rank: number): void {
    this.add({
      label: path.join('.'),
      kind: object.kind,
      insertText: path.map((part) => this.quote(part)).join('.'),
      bare: object.name,
      detail: `${object.kind} in ${database.name}`,
      rank,
      ...this.nearness(database, object.schema)
    })
  }

  /** See `CompletionItem.near`, for what is in a schema of `database`. */
  private nearness(database: CatalogDatabase, schema: string): { near?: 1 } {
    return database === this.current && !same(schema, DEFAULT_SCHEMA) && same(schema, this.schema) ? { near: 1 } : {}
  }

  /**
   * Every table and view a query in the window can name without another database: its temporary ones, and those of the
   * current database, each with its schema, and with its database too, where DuckDB would not know it without, as
   * Object Explorer names them: see `objectNameParts`.
   */
  currentObjects(rank: number): void {
    this.temporaryObjects(rank)
    const current = this.current
    if (!current) return
    const hidden = this.temporary.map((object) => object.name)
    for (const inMain of [true, false]) {
      for (const object of current.objects) {
        if (same(object.schema, DEFAULT_SCHEMA) !== inMain) continue
        const path = this.pathOf(current, object, hidden)
        if (path.length > 1) this.qualified(current, object, path, rank)
        else {
          const detail = `${object.kind} in ${current.name}.${object.schema}`
          this.add({ label: object.name, kind: object.kind, insertText: this.quote(object.name), detail, rank })
        }
      }
    }
  }

  /**
   * What "database." alone leads to: the tables, views and macros of its main schema. In the window's own database DuckDB
   * looks in the current schema there, so where that is another, those of main are written with their schema.
   */
  inDatabase(database: CatalogDatabase, rank: number, macros: { asTable: boolean; called: boolean; rank: number } | null): void {
    const add = (schema: string, before: string[]): void => {
      if (before.length === 0) this.listed(database, schema, rank)
      else {
        for (const object of database.objects) {
          if (same(object.schema, schema)) this.qualified(database, object, [...before, object.name], rank)
        }
      }
      if (macros) this.macros(database, schema, macros.asTable, macros.called, macros.rank, before)
    }
    if (database !== this.current || same(this.schema, DEFAULT_SCHEMA)) return add(DEFAULT_SCHEMA, [])
    add(this.schema, [])
    add(DEFAULT_SCHEMA, [DEFAULT_SCHEMA])
  }

  /**
   * The parts of the name a table, view or macro of `database` is called by in a script in the current database.
   * `hidden` are the names of the temporary tables, for a table or a view.
   */
  private pathOf(database: CatalogDatabase, { schema, name }: { schema: string; name: string }, hidden?: string[]): string[] {
    if (database !== this.current) return [database.name, schema, name]
    const attached = this.context.catalog.map((each) => each.name)
    return objectNameParts({ database: database.name, schema, name }, database.name, attached, { schema: this.schema, temporary: hidden })
  }

  schemas(database: CatalogDatabase, rank: number): void {
    // A schema may hold nothing but macros.
    const schemas = [...[...database.objects, ...database.macros].map((item) => item.schema), ...(database.schemas ?? [])]
    for (const schema of new Set(schemas)) {
      this.add({ label: schema, kind: 'schema', insertText: this.quote(schema), detail: `schema in ${database.name}`, rank })
    }
  }

  /** The schemas USE can go into without their database, which is the window's own. One named as a database is written with it. */
  schemasToUse(rank: number): void {
    const current = this.current
    if (!current) return
    const [away, schemas] = [!same(this.schema, DEFAULT_SCHEMA), current.schemas ?? []]
    for (const schema of [...(away ? [DEFAULT_SCHEMA] : []), ...schemas]) {
      const path = this.database(schema) ? [current.name, schema] : [schema]
      const insertText = path.map((part) => this.quote(part)).join('.')
      this.add({ label: path.join('.'), kind: 'schema', insertText, ...(path.length > 1 ? { bare: schema } : {}), detail: `schema in ${current.name}`, rank })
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
  private function(
    label: string,
    name: string,
    called: boolean,
    detail: string,
    rank: number,
    more: Pick<CompletionItem, 'help' | 'bare' | 'near'> = {}
  ): void {
    this.add(
      called
        ? { label, kind: 'function', insertText: name, detail, rank, ...more }
        : { label, kind: 'function', insertText: `${name.replace(/[\\$}]/g, '\\$&')}($0)`, snippet: true, detail, rank, ...more }
    )
  }

  /**
   * The user's macros of one schema, by bare name, as after "schema." or "database.": table
   * macros where a table goes, the others where a value does. `before` is what is written in front of the name.
   */
  macros(database: CatalogDatabase, schema: string, asTable: boolean, called: boolean, rank: number, before: string[] = []): void {
    for (const macro of database.macros) {
      if (macro.table !== asTable || !same(macro.schema, schema)) continue
      const path = [...before, macro.name]
      const name = path.map((part) => this.quote(part)).join('.')
      this.function(path.join('.'), name, called, macroDetail(macro, database), rank, {
        ...(before.length > 0 ? { bare: macro.name } : {}),
        ...this.nearness(database, schema)
      })
    }
  }

  /**
   * Functions usable as a table (after FROM) or as a value. `called` says the
   * brackets are already there, as when the name of an existing call is retyped.
   * The user's macros come from the catalog, not the vocabulary, which holds only
   * DuckDB's own. A bare macro name is used only for the main schema of the window's
   * database, while that is the window's current schema: see `objectNameParts`. So a
   * macro anywhere else is written with its schema, and one in another database, or
   * in a schema named as a database is, with its database and schema too. `rank` is for the macros, and `rankOf` gives that of a function of DuckDB's.
   * `without` is one that is not to be offered.
   */
  functions(asTable: boolean, called: boolean, rank: number, rankOf: (name: string) => number, without?: string): void {
    for (const database of this.context.catalog) {
      for (const macro of database.macros) {
        if (macro.table !== asTable) continue
        const path = this.pathOf(database, macro)
        const name = path.map((part) => this.quote(part)).join('.')
        const bare = path.length > 1 ? { bare: macro.name } : {}
        this.function(path.join('.'), name, called, macroDetail(macro, database), rank, { ...bare, ...this.nearness(database, macro.schema) })
      }
    }
    for (const fn of this.context.vocabulary.functions) {
      if (!(asTable ? fn.table : fn.value)) continue
      if (NOW.has(fn.name)) {
        for (const [name, detail] of NOW) this.add({ label: name, kind: 'function', insertText: name, detail, rank: rankOf(name) })
        continue
      }
      const kind = `${asTable ? 'table' : fn.kind === 'table' ? 'scalar' : fn.kind} function`
      const help = helpOf(this.context.vocabulary, fn.name)
      const parameters = help ? parametersShort(signaturesFor(help.signatures, asTable)) : ''
      const detail = parameters === '' ? kind : `${parameters} · ${kind}`
      this.function(fn.name, fn.name, called, detail, rankOf(fn.name), {
        ...(help ? { help } : {}),
        ...(asTable || !AGGREGATES.has(fn.name) ? {} : { near: 1 as const })
      })
    }
    if (asTable) return
    // What is called as a function is, and that DuckDB's parser takes care of: its list of functions has none of them.
    for (const help of this.context.vocabulary.functions.length > 0 ? SYNTAX_FUNCTIONS : []) {
      if (help.name === without) continue
      this.function(help.name, help.name, called, `${parametersShort(help.signatures)} · function`, rankOf(help.name), { help })
    }
  }

  /**
   * `rankOf` gives the rank of a keyword, which it is told in lower case. All of them, or those `only` has; those
   * `first` has come before others of their rank. One that is a function offered here already is left out, as nullif
   * is both, but where it is a keyword that is expected, as FIRST is after NULLS.
   */
  keywords(rankOf: (word: string) => number, only?: ReadonlySet<string>, first?: ReadonlySet<string>): void {
    for (const { name } of this.context.vocabulary.keywords) {
      const word = name.toLowerCase()
      if (only && !only.has(word)) continue
      const rank = rankOf(word)
      if (rank !== RANK.expected && this.seen.has(`function\n${word}`)) continue
      this.word(name, rank, first?.has(word) ? 0 : undefined)
    }
  }

  /** The options of a reader such as read_csv, but for those `given`, each written as name = value unless `assigned` already. */
  options(name: string, given: ReadonlySet<string>, assigned: boolean): boolean {
    const options = optionsOf(this.context.vocabulary, name).filter((option) => !given.has(option.name.toLowerCase()))
    for (const option of options) {
      const detail = [option.types.join(' | '), `option of ${name}`].filter((part) => part !== '').join(' · ')
      const insertText = `${option.name}${assigned ? '' : ' = '}`
      const common = COMMON_OPTIONS.has(option.name) ? { near: 0 as const } : {}
      this.add({ label: option.name, kind: 'setting', insertText, detail, rank: RANK.expected, ...common })
    }
    return options.length > 0
  }

  /** DuckDB's settings, by the names SET, RESET and PRAGMA have for them. */
  settings(rank: number): void {
    for (const { name, type, description } of this.context.vocabulary.settings) {
      this.add({ label: name, kind: 'setting', insertText: name, detail: `${type} · setting`, description, rank })
    }
  }

  /** The calls only PRAGMA takes, such as table_info('t'); those that take nothing are written without brackets. */
  pragmas(called: boolean, rank: number): void {
    for (const { name, arguments: given } of this.context.vocabulary.pragmas) {
      this.function(name, name, called || !given, 'pragma', rank)
    }
  }

  /** Whether some table or view of an attached database has a column of this name. */
  isColumn(name: string): boolean {
    const wanted = foldName(name)
    return [{ objects: this.temporary }, ...this.context.catalog].some(({ objects }) =>
      objects.some(({ columns }) => columns.some((column) => foldName(column.name) === wanted))
    )
  }

  /** The names of DuckDB's types that are no keywords, such as date, uuid and timestamptz. */
  types(rank: number): void {
    for (const name of this.context.vocabulary.types) this.word(name, rank)
  }

  /** One keyword. */
  word(name: string, rank: number, near?: 0): void {
    // Follow the case the user is typing in; upper case when there is nothing to go by.
    const lower = this.prefix !== '' && this.prefix === this.prefix.toLowerCase()
    const text = lower ? name.toLowerCase() : name.toUpperCase()
    this.add({ label: text, kind: 'keyword', insertText: text, rank, ...(near === undefined ? {} : { near }) })
  }
}

/** What a user's macro is and where it lives, for the list of suggestions. */
function macroDetail(macro: CatalogMacro, database: CatalogDatabase): string {
  const parameters = parametersShort(macroSignatures(macro))
  return `${parameters} · ${macro.table ? 'table macro' : 'macro'} in ${database.name}.${macro.schema}`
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

/**
 * Whether the statement that starts at token `start` is CREATE [OR REPLACE] [TEMP] TYPE, whose AS a type follows. Not
 * any CREATE with the word type in it, as a table or a macro's parameter may be named type.
 */
function createsType(tokens: Token[], start: number): boolean {
  return tokens[createdKind(tokens, start)]?.word === 'type'
}

/** Whether the AS at token `index` is that of PREPARE p AS, which a statement follows. */
function preparesAs(tokens: Token[], start: number, index: number): boolean {
  return tokens[start]?.word === 'prepare' && index === start + 2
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

/** What the query at the cursor sees of the tables a statement names. */
export interface Scope {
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
  /** Whether the cursor comes after the last query of a UNION that a table is read in, as in its ORDER BY. That is of what all of them give. */
  follows(ref: TableReference): boolean
}

/**
 * The scope of a cursor that comes after token `before`, in the statement that starts at `start`.
 * `commonTables` are the open brackets of the queries defined in WITH.
 */
export function scopeAt(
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
    },
    follows(ref) {
      const position = levels.get(inside[ref.at])?.position ?? -1
      return position !== -1 && branch(position) === EVERY_BRANCH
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

/** The most columns read of one query. Queries that each select everything of the last one twice would double them without end. */
const MAX_COLUMNS = 2000
/** How deep queries in queries are read. A long run of brackets would take that past the end of the stack. */
const MAX_DEPTH = 60

/** What is known of the columns of a table or a query. */
export interface KnownColumns {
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
export class QueryColumns {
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
    private readonly resolve: (parts: string[]) => CatalogObject | undefined,
    private readonly files: FileColumns = {}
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

  private source({ parts, bracket, at, source }: TableReference): KnownColumns {
    if (bracket !== undefined) return this.output(bracket)
    const read = source && Object.hasOwn(this.files, source.sql) ? this.files[source.sql] : undefined
    const file = read ? { columns: read, complete: true, owner: source!.file } : UNKNOWN
    if (parts === null) {
      // WITH "a.csv" AS (...) SELECT * FROM 'a.csv' reads the query, and a table of that name comes before the file.
      const named = source?.reader === null ? source.texts[0] : undefined
      const table = named === undefined ? undefined : (this.defined(named, at) ?? this.resolve([named]))
      if (table === undefined) return file
      return 'complete' in table ? table : { columns: table.columns, complete: true, owner: table.name }
    }
    const cte = parts.length === 1 ? this.defined(parts[0], at) : undefined
    if (cte) return cte
    const object = this.resolve(parts)
    return object ? { columns: object.columns, complete: true, owner: object.name } : file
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

  /**
   * The columns that are items by themselves of the list that starts at token `from`, that of a SELECT or of GROUP BY,
   * where they are written with their table: o.status and, `renamed`, o.status AS s. `name` is null for o.* and *.
   */
  itemsOf(from: number): ListedColumn[] {
    const { tokens } = this
    return this.items(from, this.closeOf(this.inside[from - 1])).flatMap((item): ListedColumn[] => {
      let k = tokens[item[0]]?.word === 'distinct' ? 1 : 0
      let table: string | null = null
      while (isName(tokens[item[k]]) && isPunct(tokens[item[k + 1]], '.')) {
        table = tokens[item[k]].value
        k += 2
      }
      const column = tokens[item[k]]
      if (isPunct(column, '*')) return [{ table, name: null, renamed: false }]
      if (table === null || !isName(column)) return []
      const after = item.length - 1 - k
      const renamed = (after === 2 && tokens[item[k + 1]].word === 'as') || (after === 1 && isName(tokens[item[k + 1]]))
      return after === 0 || renamed ? [{ table, name: column.value, renamed }] : []
    })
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
    return sources.filter((ref) => means(name, ref))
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
    if (UNITS.has(last.word) && t.at(isPunct(previous, ')') ? -4 : -3)?.word === 'interval') return undefined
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
  if (word === 'as' && (startsCreateBody(tokens, inside, start, before) || preparesAs(tokens, start, before))) return 'query'
  if (word === 'table' && opener === 'as' && makesTableMacro(tokens, start, before)) return 'query'
  // SELECT DISTINCT ON (a) b: the bracket ends no expression of the list, whose first comes after it.
  if (isPunct(tokens[before], ')')) {
    const open = openingBracket(tokens, inside, before)
    if (tokens[open - 1]?.word === 'on' && tokens[open - 2]?.word === 'distinct') return 'expression'
  }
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

/** What comes after token `before` where that is in a cast with `::`, or defines a column, a field or a parameter; null anywhere else. */
function columnPlace(tokens: Token[], inside: Int32Array, start: number, before: number): Place | null {
  if (isPunct(tokens[before], ':') && isPunct(tokens[before - 1], ':')) return 'type'
  if (namesField(tokens, inside, start, before)) return 'type'
  const first = tokens[start].word
  const { word } = tokens[before]
  if (first === 'alter' && tokens[start + 1]?.word === 'table') {
    if (word === 'type') return 'type'
    // ADD x, ADD COLUMN x and ADD COLUMN IF NOT EXISTS x, before its type.
    let i = before - 1
    if (tokens[i]?.word === 'exists') i -= 3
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

/**
 * Whether token `index` is the name of a field of STRUCT(a integer, b ...) or UNION(a integer, b ...), or of a parameter
 * of CREATE MACRO m(a integer), all of which a type comes after.
 */
function namesField(tokens: Token[], inside: Int32Array, start: number, index: number): boolean {
  const open = inside[index]
  if (open < 1 || !isName(tokens[index])) return false
  if (index - 1 !== open && !(isPunct(tokens[index - 1], ',') && inside[index - 1] === open)) return false
  const { word } = tokens[open - 1]
  if (word === 'struct' || (word === 'union' && typeFollows(tokens, inside, start, open - 2))) return true
  return opensNamesOf(['macro', 'function'], tokens, inside, start, open)
}

/** Whether the token at `index` ends an expression, a table or an alias, so that a clause can come after it. */
export function finishedAt(tokens: Token[], start: number, index: number): boolean {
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
  // The AT TIME ZONE that a zone comes after, and not the TIME ZONE that ends the type TIMESTAMP WITH TIME ZONE.
  // Nor the TIME of TIMESTAMP WITH TIME, which ZONE has still to end.
  const at = (word: string, back: number): boolean => tokens[index - back]?.word === word
  if (token.word === 'time' && (at('at', 1) || at('with', 1))) return false
  if (token.word === 'zone' && at('time', 1) && at('at', 2)) return false
  // GROUP BY ALL, and not the ALL of UNION ALL or SELECT ALL.
  return index > start && (finishes(token.word) || (token.word === 'all' && tokens[index - 1].word === 'by'))
}

/** What can follow the star of SELECT *. */
const STAR_WORDS = new Set(['exclude', 'replace', 'rename'])

/** What can follow the bracket of an aggregate's call: count(*) FILTER (WHERE ...), and WITHIN GROUP (ORDER BY ...). */
const CALL_WORDS = new Set(['filter', 'within'])

/**
 * The words a query starts with, which DESCRIBE and SUMMARIZE take as well as a table: SUMMARIZE SELECT ..., DESCRIBE
 * VALUES (1) and SUMMARIZE TABLE t. They take no call of a table function, as DESCRIBE range(3) is an error.
 */
const QUERY_FIRST = new Set(['select', 'from', 'with', 'values', 'table'])

/** The statements that take a table or a query, and no call of a table function: DESCRIBE t, SUMMARIZE SELECT ... */
const DESCRIBING = new Set(['describe', 'summarize'])

/**
 * The words before a table that is written to, made, changed or dropped, which can be no call of a table function
 * either: INSERT INTO t, UPDATE t, TRUNCATE t, DROP TABLE t.
 */
const NAMING = new Set([...DESCRIBING, 'into', 'update', 'truncate', 'table', 'view'])

/** Whether a call of a table function or a table macro can stand after token `before`, as it can in FROM, and not in DELETE FROM. */
function takesCall(tokens: Token[], before: number): boolean {
  const word = tokens[before]?.word ?? ''
  return !NAMING.has(word) && !(word === 'from' && tokens[before - 1]?.word === 'delete')
}

/** What USING is followed by at the end of the FROM of a query. */
const SAMPLING = new Set(['sample'])

/** What can follow AS in WITH q AS: the brackets of its query, or MATERIALIZED or NOT MATERIALIZED before them. */
const MATERIALIZING = new Set(['materialized', 'not'])

/** Whether token `before` is the bracket that ends the call of a function, as in count(*), and no other bracket. */
function callEnds(tokens: Token[], inside: Int32Array, before: number, reserved: Set<string>): boolean {
  if (!isPunct(tokens[before], ')')) return false
  const name = tokens[openingBracket(tokens, inside, before) - 1]
  return name?.kind === 'quoted' || (name?.kind === 'word' && !reserved.has(name.word))
}

/**
 * The keywords that can stand where a table is named: LATERAL in FROM a, LATERAL (...); a query after DESCRIBE and
 * SUMMARIZE; TABLE after TRUNCATE; IF in CREATE TABLE IF NOT EXISTS t and DROP VIEW IF EXISTS v, though not after
 * CREATE OR REPLACE, which DuckDB does not take with it. `first` says whether they come before the user's tables: the
 * IF of CREATE does, as a table that is there already is the one name CREATE cannot be given, and so does TABLE, which
 * SQL Server has to have after TRUNCATE. Anywhere else a table is what is named most, and Tab is to write the one
 * whose name starts with what is typed.
 */
function tableWords(
  tokens: Token[],
  start: number,
  previous: string,
  place: Place,
  listed: boolean
): { words: ReadonlySet<string>; first: boolean } {
  if (DESCRIBING.has(previous)) return { words: QUERY_FIRST, first: false }
  if (previous === 'truncate') return { words: new Set(['table']), first: true }
  if (previous === 'from' || previous === 'join' || listed) return { words: new Set(['lateral']), first: false }
  if (place !== 'definition') return { words: new Set(), first: false }
  const creates = tokens[start]?.word === 'create'
  const replaces = creates && tokens[start + 1]?.word === 'or'
  return { words: new Set(replaces ? [] : ['if']), first: creates }
}

/**
 * Whether the USING at token `index` can be that of USING SAMPLE, which ends the FROM of a query: FROM t USING SAMPLE
 * 10. Not that of DELETE ... USING or MERGE ... USING, which name a table, nor that of UPDATE, nor the USING (a) that a
 * JOIN without its condition is waiting for, all of which DuckDB will not take SAMPLE after.
 */
function samplesAt(tokens: Token[], inside: Int32Array, start: number, index: number): boolean {
  let conditioned = false
  let read = false
  for (let k = index - 1; k >= start && k > inside[index]; k--) {
    if (inside[k] !== inside[index]) continue
    const word = tokens[k].word
    if (word === 'on' || word === 'using' || isPunct(tokens[k], ',')) conditioned = true
    else if (word === 'join' && !conditioned) return unconditioned(tokens, k)
    else if (word === 'delete' || word === 'merge' || word === 'update') return false
    else if (word === 'select') return true
    else if (word === 'from') read = true
  }
  return read
}

/**
 * Whether the JOIN at token `join` is one that takes no condition: CROSS JOIN, POSITIONAL JOIN, and NATURAL JOIN with
 * any of the words DuckDB takes between, as in NATURAL LEFT OUTER JOIN and NATURAL SEMI JOIN. It reads back only over
 * those words, which no join has more than two of.
 */
function unconditioned(tokens: Token[], join: number): boolean {
  let k = join - 1
  while (JOIN_KINDS.has(tokens[k]?.word ?? '')) k--
  return UNCONDITIONED.has(tokens[k]?.word ?? '')
}

/** The words that start the joins that take no condition. */
const UNCONDITIONED = new Set(['cross', 'natural', 'positional'])

/** The words that say which join it is, between NATURAL and JOIN. */
const JOIN_KINDS = new Set(['inner', 'left', 'right', 'full', 'outer', 'semi', 'anti'])

/** Whether the AS at token `index` comes after the name of a query in WITH, its column names, or its USING KEY (...). */
function namesQueryAs(tokens: Token[], inside: Int32Array, start: number, index: number): boolean {
  let k = index - 1
  if (isPunct(tokens[k], ')') && tokens[openingBracket(tokens, inside, k) - 1]?.word === 'key') {
    k = openingBracket(tokens, inside, k) - 2
    if (tokens[k]?.word !== 'using') return false
    k--
  }
  return namesQuery(tokens, inside, start, k)
}

/** Whether token `index` ends the name of a query in WITH, or the names of its columns after that: q or q(a, b). */
function namesQuery(tokens: Token[], inside: Int32Array, start: number, index: number): boolean {
  let k = index
  if (isPunct(tokens[k], ')')) k = openingBracket(tokens, inside, k) - 1
  return k > start && isName(tokens[k]) && startsQueryName(tokens, inside, start, k - 1)
}

/** What comes after the name of a query in WITH, or after the names of its columns. */
const AFTER_QUERY_NAME = new Set(['as', 'using'])

/** The statements that name one of DuckDB's settings right after their first word. */
const SETTING = new Set(['set', 'reset', 'pragma'])

/** The words that can come between SET or RESET and a setting, and the VARIABLE that a variable of the user's comes after. */
const SETTING_SCOPES = new Set(['global', 'local', 'session', 'variable'])

/** Whether the name of a setting comes after token `before`: SET, SET GLOBAL, RESET and PRAGMA, and not the SET of UPDATE. */
function namesSetting(tokens: Token[], start: number, before: number): boolean {
  if (!SETTING.has(tokens[start]?.word ?? '')) return false
  if (before === start) return true
  return before === start + 1 && tokens[start].word !== 'pragma' && tokens[before].word !== 'variable' && SETTING_SCOPES.has(tokens[before].word)
}

/**
 * The tables on both sides of the join whose USING (...) the cursor after token `before` is in: the one that is joined,
 * and those before it that it is joined to. Null anywhere else, as after the USING of DELETE and MERGE, which name a
 * table or a query there.
 */
function joinedAt(
  tokens: Token[],
  inside: Int32Array,
  start: number,
  before: number,
  references: TableReference[]
): { left: TableReference[]; right: TableReference[] } | null {
  const open = cursorBracket(tokens, inside, start, before)
  if (open <= start || tokens[open - 1].word !== 'using') return null
  if (!isPunct(tokens[before], '(') && !isPunct(tokens[before], ',')) return null
  const using = open - 1
  if (references.some(({ bracket }) => bracket === open)) return null
  // From here back to the word or the comma that the tables of this join start after.
  let from = using - 1
  let joined = -1
  for (; from >= start && from > inside[using]; from--) {
    if (inside[from] !== inside[using]) continue
    const { word } = tokens[from]
    if (joined === -1 && (word === 'join' || (word === 'using' && tokens[start].word === 'merge'))) joined = from
    if (word === 'from' || word === 'into' || word === 'update' || (joined !== -1 && isPunct(tokens[from], ','))) break
  }
  if (joined === -1) return null
  // Those of a subquery in between are not of this join. Where the join is itself in brackets its tables count as being
  // at these, which come before.
  const here = references.filter(
    ({ at, written }) => written > from && written < using && (at <= from || inside[at] === inside[using])
  )
  return { left: here.filter(({ written }) => written < joined), right: here.filter(({ written }) => written > joined) }
}

const NOTHING = (offset: number): Completion => ({ from: offset, to: offset, items: [] })

/** What can be named in quotes. */
const QUOTABLE = new Set<CompletionKind>(['column', 'alias', 'table', 'view', 'schema', 'database'])

/**
 * The name in double quotes or backticks the cursor is in, with the tokens of the script. While its second quote is still to come it
 * would run on to the next one there is, or to the end: it is then read as if it ended at the cursor.
 */
function quotedAt(sql: string, offset: number, tokens: Token[]): { tokens: Token[]; typed: Token; to: number } | null {
  const around = (list: Token[]): Token | undefined => list.find(({ kind, start, end }) => kind === 'quoted' && start < offset && offset <= end)
  const typed = around(tokens)
  if (!typed) return null
  const quote = sql[typed.start]
  // On a line that has another such name further on, the quote that comes next may be that one's first: then an even
  // number of them is left, and what is between is not part of the name.
  const rest = sql.slice(offset).split('\n', 1)[0]
  const closed = typed.end > typed.start + 1 && typed.end > offset && typed.end <= offset + rest.length
  if (closed && rest.split(quote).length % 2 === 0) return { tokens, typed, to: typed.end }
  const read = lex(sql.slice(0, offset) + quote + sql.slice(offset), -1).tokens
  const ended = around(read)
  return ended ? { tokens: read, typed: ended, to: offset } : null
}

/** What to suggest when the cursor is at `offset` in `sql`. */
export function complete(sql: string, offset: number, context: CompletionContext): Completion {
  const { tokens: all, blocked } = lex(sql, offset)
  const inQuotes = blocked ? quotedAt(sql, offset, all) : null
  if (blocked && !inQuotes) return NOTHING(offset)
  const tokens = inQuotes?.tokens ?? all
  const inside = enclosingBrackets(tokens)

  // The word being typed, if the cursor is in or at the end of one.
  let from = offset
  let to = offset
  let before = tokens.findLastIndex((token) => token.end <= offset)
  const typed = inQuotes?.typed ?? tokens.find((token) => token.kind === 'word' && token.start < offset && offset <= token.end)
  if (typed) {
    from = typed.start
    to = inQuotes?.to ?? typed.end
    before = tokens.indexOf(typed) - 1
  }
  const prefix = inQuotes ? unquotedName(sql.slice(from, offset) + sql[from]) : sql.slice(from, offset)
  const suggestions = new Suggestions(context, prefix, inQuotes !== null)

  // Names before it, joined by dots: "db.schema." in "db.schema.tab".
  let qualifiers: string[] = []
  if (isPunct(tokens[before], '.') && isName(tokens[before - 1])) {
    const chain = chainTo(tokens, before - 1)
    qualifiers = chain.parts
    before = chain.first - 1
  }
  // A dot after something that is not a name, as in "f(x).": a field of a value, unknown here.
  if (isPunct(tokens[before], '.')) return NOTHING(offset)
  const previous: Token | undefined = tokens[before]

  // The statement around the cursor.
  const { start, end } = statementAround(tokens, before + 1)
  const { references, ctes, tableCommas, otherUsings, mayNameTable, namesColumn } = readStatement(
    tokens,
    inside,
    start,
    end,
    suggestions.reservedWords,
    typed
  )

  // After AS comes a new name, which only the user knows. Except in CAST(x AS type) and CREATE TYPE t AS, where a
  // type follows, after the AS of CREATE VIEW, TABLE or MACRO and of PREPARE, where a query or an expression does,
  // and after that of a query in WITH, which MATERIALIZED or NOT MATERIALIZED may follow.
  let wantsType = false
  if (previous?.word === 'as' && qualifiers.length === 0) {
    const open = inside[before]
    const body = startsCreateBody(tokens, inside, start, before)
    wantsType =
      (open !== -1 && ['cast', 'try_cast'].includes(tokens[open - 1]?.word ?? '')) ||
      (body && createsType(tokens, start))
    if (!wantsType && namesQueryAs(tokens, inside, start, before)) {
      suggestions.keywords(() => RANK.expected, MATERIALIZING)
      return { from, to, items: suggestions.items }
    }
    if (!wantsType && !body && !preparesAs(tokens, start, before)) return NOTHING(offset)
  }

  const wantsDatabase = previous?.word === 'use'
  // CALL f(): a table function.
  const wantsCall = previous?.word === 'call' && before === start
  // WITH RECURSIVE q(a) USING KEY (a): what follows is no table, though KEY is still being typed.
  const keyed = previous?.word === 'using' && namesQuery(tokens, inside, start, before - 1)
  const wantsTable =
    previous !== undefined &&
    !keyed &&
    ((TABLE_INTRODUCERS.has(previous.word) &&
      introducesTable(tokens, inside, start, before) &&
      !otherUsings.has(before)) ||
      tableCommas.has(before))
  // Retyping the name of a call that is already written: "av|(total)".
  const called = isPunct(tokens.find((token) => token.start >= to), '(')
  const callable = takesCall(tokens, before)
  const cteNames = ctes.map((cte) => cte.name)
  const scope = scopeAt(tokens, inside, start, before, new Set(ctes.map((cte) => cte.open)))
  const queries = new QueryColumns(tokens, inside, start, end, references, ctes, (parts) => suggestions.resolve(parts), context.files)
  const known = [...ctes.map((cte) => cte.open), ...references.flatMap(({ bracket }) => bracket ?? [])]
  const position = positionAt(tokens, inside, start, before, new Set(known))
  const joining = qualifiers.length === 0 ? joinedAt(tokens, inside, start, before, references) : null
  const clause = clauseBefore(tokens, inside, start, before)
  const fixed = fixedWords(tokens, inside, start, before, {
    first: position.first,
    follows: position.place === 'follows',
    inCase: position.inCase,
    unit: unitFollows(tokens, inside, before)
  })
  const fixedRank = (word: string): number => {
    if (fixed?.words.has(word)) return RANK.expected
    const rank = keywordRank(word, position)
    return fixed?.only && rank === RANK.expected ? RANK.keyword : rank
  }
  // CREATE TABLE main.t: what the dot after it goes on from is a schema or a database that is there.
  const goesOn = isPunct(tokens.find((token) => token.start >= to), '.')
  const makesName = !goesOn && namesMade(tokens, inside, start, before, qualifiers)
  const insteadOfName = makesName && qualifiers.length === 0 ? wordsForName(tokens, inside, start, before) : null
  // Whether the query the cursor is in reads a table, or anything else, whose columns are not known here, and whether
  // that is because it names none yet.
  let unknown = false
  let unread = false

  if (wantsType) {
    // The type names DuckDB knows as keywords, integer, varchar, decimal and the like, and its other types.
    // Those that are keywords first, as they are the types written most.
    // Of the other keywords none is a type, but some of a type's may be missing from the list of those: they come last.
    suggestions.keywords((word) => keywordRank(word, { ...position, place: 'type' }))
    suggestions.types(RANK.column)
  } else if (qualifiers.length === 0 && namesSetting(tokens, start, before)) {
    suggestions.settings(RANK.column)
    if (tokens[start].word === 'pragma') suggestions.pragmas(called, RANK.object)
    else if (before === start) suggestions.keywords(() => RANK.expected, SETTING_SCOPES)
  } else if (joining) {
    // Only a column of both tables can stand there. Those of one are offered as well, after them, as what
    // a table has is not always known.
    const [left, right] = [joining.left, joining.right].map((side) => side.map((reference) => queries.of(reference)))
    const names = (side: KnownColumns[]): Set<string> => new Set(side.flatMap(({ columns }) => columns.map(({ name }) => foldName(name))))
    const [inLeft, inRight] = [names(left), names(right)]
    for (const { columns, owner } of [...left, ...right]) {
      const shared = columns.filter(({ name }) => inLeft.has(foldName(name)) && inRight.has(foldName(name)))
      suggestions.columns(shared, 'in both tables', RANK.column)
      suggestions.columns(columns, owner ?? 'subquery', RANK.alias)
    }
  } else if (qualifiers.length === 0 && previous?.word !== 'recursive' && namesQuery(tokens, inside, start, before)) {
    // WITH q AS (...), WITH q(a) AS (...) and WITH RECURSIVE q USING KEY (a) AS (...).
    suggestions.keywords((word) => (word === 'as' ? RANK.expected : RANK.keyword), AFTER_QUERY_NAME)
  } else if (wantsCall) {
    suggestions.functions(true, called, 0, () => 0)
  } else if (qualifiers.length === 0 && offerOptions()) {
    // What can stand there is in the list.
  } else if (qualifiers.length === 0 && offerListed()) {
    // The same.
  } else if (qualifiers.length > 0) {
    if (!wantsTable && !wantsDatabase) {
      // alias.column or table.column
      // An alias and an unaliased table's name compete by scope; at the same distance the
      // alias wins, as the nearest picks the first of equals and aliases come first.
      const aliased = (ref: TableReference): boolean => ref.alias !== null && same(ref.alias, qualifiers[0])
      const unaliased = (ref: TableReference): boolean => isCalled(ref, qualifiers[0])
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
        else suggestions.columns(fieldsAt(references, queries, scope, qualifiers), qualifiers.at(-1)!, 0)
      }
    }
    // database.schema, database.table, schema.table, database.schema.table
    // and the macros found the same way: schema.macro, database.macro, database.schema.macro
    if (qualifiers.length === 1) {
      const current = suggestions.database(context.database)
      if (current && !wantsDatabase) {
        suggestions.objects(current, qualifiers[0], 1)
        if (callable) suggestions.macros(current, qualifiers[0], wantsTable, called, 3)
      }
      const database = suggestions.database(qualifiers[0])
      if (database) {
        suggestions.schemas(database, 2)
        if (!wantsDatabase) suggestions.inDatabase(database, 1, callable ? { asTable: wantsTable, called, rank: 3 } : null)
      } else if (same(qualifiers[0], TEMPORARY) && !wantsDatabase) {
        suggestions.temporaryObjects(1)
      }
    } else if (qualifiers.length === 2 && !wantsDatabase) {
      const database = suggestions.database(qualifiers[0])
      if (database) {
        suggestions.objects(database, qualifiers[1], 1, true)
        if (callable) suggestions.macros(database, qualifiers[1], wantsTable, called, 3)
      }
    }
  } else if (wantsDatabase) {
    suggestions.databases(0)
    suggestions.schemasToUse(1)
  } else if (wantsTable && previous?.word === 'using' && samplesAt(tokens, inside, start, before)) {
    // FROM t USING SAMPLE 10: no table can be named there.
    suggestions.keywords(() => RANK.expected, SAMPLING)
  } else if (wantsTable) {
    suggestions.names(cteNames, 'defined in WITH', 0)
    suggestions.currentObjects(1)
    const current = suggestions.database(context.database)
    if (current) suggestions.schemas(current, 2)
    suggestions.databases(3)
    if (callable) suggestions.functions(true, called, 4, (name) => tableFunctionRank(name, 4))
    const { words, first } = tableWords(tokens, start, position.previous, position.place, tableCommas.has(before))
    suggestions.keywords(() => (first ? RANK.expected : RANK.keyword), words)
  } else {
    const offer = (from: TableReference[], rank: number, shared?: SharedColumns): boolean => {
      const known = from.map((reference) => ({ reference, alias: reference.alias, ...queries.of(reference) }))
      for (const { reference, alias, owner, columns } of known) {
        const label = alias ?? owner ?? 'subquery'
        const { path, names, hidden } = shared?.get(reference) ?? {}
        suggestions.columns(columns.filter(({ name }) => !names?.has(foldName(name)) && !hidden?.has(foldName(name))), label, rank)
        if (names && path) {
          suggestions.columns(columns.filter(({ name }) => names.has(foldName(name))), label, rank, path, (name) => ({
            ...(joins(reference, name) ? { near: 0 as const } : {}),
            ...(chosen?.picks(reference, name) ? { chosen: true as const } : {})
          }))
        }
      }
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
    // SELECT * EXCLUDE (a), or EXCLUDE a, is without a of all of them. After ON CONFLICT and RETURNING, an INSERT no longer sees what
    // its query reads.
    const opener = tokens[cursorBracket(tokens, inside, start, before) - 1]?.word ?? ''
    const filled =
      position.first === 'insert' && tokens.some(({ word }, i) => i > start && i <= before && inside[i] === -1 && (word === 'conflict' || word === 'returning'))
    const alone = filled || STAR_WORDS.has(opener) || tokens[before]?.word === 'exclude'
    const shared = alone ? undefined : sharedColumns(tokens, inside, seen, queries, scope, tokens[clause]?.word === 'on')
    const several = new Set([...(shared?.values() ?? [])].flatMap(({ names }) => [...names]))
    // JOIN b ON: a column both tables have is what most joins are made by. After ON a.id = it is that of the other table.
    const compared = isPunct(previous, '=') && isName(tokens[before - 1]) ? tokens[before - 1].value : null
    const comparedOf = isPunct(tokens[before - 2], '.') && isName(tokens[before - 3]) ? tokens[before - 3].value : null
    const joins = (reference: TableReference, name: string): boolean => {
      if (tokens[clause]?.word !== 'on') return false
      if (before === clause) return true
      return compared !== null && same(name, compared) && (comparedOf === null || !means(comparedOf, reference))
    }
    const keyword = (word: string): boolean => context.vocabulary.keywords.some(({ name }) => name === word)
    const given = selectAliases(tokens, inside, start, before, typed, keyword)
    const chosen = several.size > 0 ? chosenColumns(tokens, inside, start, before, seen, queries) : null
    // SELECT o.status ... ORDER BY status: by itself, the name of a column of the select list is that column.
    if (chosen?.ordered) {
      suggestions.names(given.filter((name) => several.has(foldName(name))), 'alias in SELECT', RANK.column)
      const aliased = new Set(given.map(foldName))
      suggestions.columns(chosen.ordered.filter(({ name }) => several.has(foldName(name)) && !aliased.has(foldName(name))), 'in SELECT', RANK.column)
    }
    const complete = offer(seen, RANK.column, shared)
    unread = selects !== -1 && !reads
    unknown = unread || (selects !== -1 && !complete)
    // CREATE TABLE t (a integer CHECK (a > 0), PRIMARY KEY (a)): the columns it defines.
    const defining = columnsDefined(tokens, inside, start, end, before, typed)
    if (defining) {
      const table = defining.references && suggestions.resolve(defining.references)
      if (table) suggestions.columns(table.columns, table.name, RANK.column)
      else if (!defining.references) suggestions.columns(defining.names.map(named), defining.table, RANK.column)
    }
    // Those of what WITH defines come first while no table is named, as that is there to be read.
    if (!reads) {
      for (const { owner, columns } of queries.allDefined(before)) suggestions.columns(columns, owner ?? 'subquery', RANK.column)
    }
    if (!reads || !complete) offer(others, RANK.alias)
    aliases(seen, RANK.alias)
    suggestions.names(given, 'alias in SELECT', RANK.alias)
    aliases(others, RANK.clause)
    suggestions.names(cteNames, 'defined in WITH', RANK.alias)
    suggestions.currentObjects(RANK.object)
    // GROUP BY GROUPING SETS (...), where the function of that name cannot stand.
    const grouped = [tokens[clause]?.word, tokens[clause - 1]?.word].includes('group')
    suggestions.functions(false, called, RANK.common, functionRank, grouped ? 'grouping' : undefined)
    // SELECT * EXCLUDE (a) REPLACE (...), which the star's alias would be in the way of, count(*) FILTER (WHERE ...),
    // and a value's COLLATE, though not a table's.
    const follows = position.place === 'follows'
    const starred = follows && (isPunct(previous, '*') || STAR_WORDS.has(tokens[openingBracket(tokens, inside, before) - 1]?.word ?? ''))
    const aggregated = follows && !mayNameTable && callEnds(tokens, inside, before, suggestions.reservedWords)
    // COPY t TO 'f.csv' and COPY (SELECT ...) TO 'f.csv', outside the brackets, where TO can come after nothing.
    const copied = follows && tokens[start].word === 'copy' && cursorBracket(tokens, inside, start, before) === -1
    const expected = (word: string): boolean =>
      insteadOfName?.has(word) || (copied && word === 'to') || (starred && STAR_WORDS.has(word)) || (aggregated && CALL_WORDS.has(word)) || (follows && !mayNameTable && word === 'collate')
    suggestions.keywords((word) => (expected(word) ? RANK.expected : fixedRank(word)), undefined, fixed?.words)
    // SHOW DATABASES, which is no keyword in DuckDB's own list.
    if (previous?.word === 'show' && before === start) suggestions.word('databases', RANK.expected)
    if (position.place === 'type') suggestions.types(RANK.column)
    suggestions.databases(RANK.database)
  }

  /** The options of a COPY, or of read_csv and its like, where one is to come, or what it can be set to. */
  function offerOptions(): boolean {
    const copy = copyOptionAt(tokens, inside, start, before)
    if (copy) {
      const values = copy.option === null ? null : copyValues(copy.option)
      const from = optionsOf(context.vocabulary, 'read_csv')
      const isSwitch = (name: string): boolean =>
        copy.way === 'to' ? COPY_SWITCHES.has(name) : from.some((option) => option.name === name && option.types.includes('BOOLEAN'))
      if (copy.option !== null && !values && !isSwitch(copy.option)) return false
      const given = namesIn(tokens, inside, copy.open, before, typed)
      const names = copy.way === 'to' ? COPY_TO_OPTIONS : ['format', ...from.map(({ name }) => name)]
      const words = values ?? (copy.option === null ? names.filter((name) => !given.has(name)) : ['true', 'false'])
      for (const word of words) suggestions.word(word, RANK.expected, COMMON_OPTIONS.has(word) ? 0 : undefined)
      return true
    }
    const open = cursorBracket(tokens, inside, start, before)
    if (open <= start || !isName(tokens[open - 1]) || inLiteral(tokens, inside, start, before)) return false
    const reader = tokens[open - 1].value
    if (isPunct(tokens[before], ',')) {
      const next = tokens.find((token) => token.start >= to)
      return suggestions.options(reader, namesIn(tokens, inside, open, before, typed), isPunct(next, '='))
    }
    if (!isPunct(tokens[before], '=') || !isPunct(tokens[before - 2], ',')) return false
    const option = optionsOf(context.vocabulary, reader).find(({ name }) => same(name, tokens[before - 1].value))
    if (!option?.types.includes('BOOLEAN')) return false
    for (const word of ['true', 'false']) suggestions.word(word, RANK.expected)
    return true
  }

  /** The columns of the one table that INSERT INTO t (a, b), SET a = 1 and the like name them of, but for those named already. */
  function offerListed(): boolean {
    // SET tags = [a, b]: that comma is in the value.
    if (inLiteral(tokens, inside, start, before)) return false
    const list = columnListAt(tokens, inside, start, before, position.first, clause)
    if (!list) return false
    const target = references.findLast(({ written, alias }) => written < list.from && alias !== 'excluded' && tokens[written - 1]?.word === list.of)
    const known = target && queries.of(target)
    if (!known || known.columns.length === 0) return false
    const given = namesIn(tokens, inside, list.from, before, typed)
    suggestions.columns(known.columns.filter(({ name }) => !given.has(foldName(name))), target.alias ?? known.owner ?? '', RANK.column)
    // INSERT INTO t (SELECT ...).
    if (list.mayBeQuery) suggestions.keywords(() => RANK.keyword, QUERY_FIRST)
    return true
  }

  const mayBeAlias = mayNameTable && qualifiers.length === 0 ? 'table' : namesAlias(tokens, inside, start, before, qualifiers, position)
  const mayBeNew = mayBeAlias !== null || namesColumn || makesName
  // Letters found somewhere in a name are a guess at it, and a poor one where most words typed are columns not known
  // here: "city" would be taken for cardinality.
  const written = prefix.toLowerCase()
  const fits = ({ kind, label, bare }: CompletionItem): boolean =>
    kind === 'column' || kind === 'alias' || [label, bare].some((name) => name?.toLowerCase().startsWith(written))
  const items = inQuotes ? suggestions.items.filter(({ kind }) => QUOTABLE.has(kind)) : suggestions.items
  return {
    from,
    to,
    items: unknown ? items.filter(fits) : items,
    ...(inQuotes ? { quoted: true } : {}),
    ...(mayBeAlias ? { mayBeAlias } : {}),
    ...(mayBeNew ? { mayBeNew } : {}),
    ...(insteadOfName ? { insteadOfName } : {}),
    ...(unknown ? { startsOnly: true } : {}),
    ...(unread && prefix !== '' && suggestions.isColumn(prefix) ? { isColumn: true } : {})
  }
}

/** A column in the list of a SELECT or of GROUP BY: see `itemsOf`. */
interface ListedColumn {
  table: string | null
  name: string | null
  renamed: boolean
}

/** Of a table: the columns to be written with `path` in front, and those another table's hide. By `foldName`. */
type SharedColumns = Map<TableReference, { path: string[] | null; names: Set<string>; hidden: Set<string> }>

/**
 * Which columns of the tables a query sees have the name of a column of another of its tables, by which alone DuckDB
 * would not know which is meant. A join with USING or a NATURAL one makes one column of the two. The columns of a
 * query hide those of the same name of the query around it. `joining` says whether the cursor is in the condition of a
 * join: only there does a SEMI or ANTI JOIN show the columns of the table it names. After a UNION, ORDER BY sorts what
 * the queries give, which has no table.
 */
function sharedColumns(
  tokens: Token[],
  inside: Int32Array,
  seen: TableReference[],
  queries: QueryColumns,
  scope: Scope,
  joining: boolean
): SharedColumns {
  const shared: SharedColumns = new Map()
  const levels = new Map<number, TableReference[]>()
  for (const reference of seen) {
    const list = levels.get(inside[reference.at])
    if (list) list.push(reference)
    else levels.set(inside[reference.at], [reference])
  }
  const inner = new Set<string>()
  // A bracket further in comes later in the script.
  for (const [, level] of [...levels].sort(([a], [b]) => b - a)) {
    const hidden = new Set(inner)
    const holders = new Map<string, number>()
    const found = level.map((reference) => {
      const names = new Set(queries.of(reference).columns.map(({ name }) => foldName(name)))
      // The row ON CONFLICT could not insert is known by its name alone, and INSERT INTO t SELECT does not read t.
      const [before, first] = [tokens[reference.written - 1]?.word, tokens[reference.written - 2]?.word]
      const apart = reference.alias === 'excluded' || (before === 'into' && first !== 'merge') || scope.follows(reference)
      const path = apart ? null : pathTo(reference, level)
      if (path) {
        const joined = joinedBy(tokens, inside, reference, joining)
        for (const name of names) if (joined !== 'all' && !joined.has(name)) holders.set(name, (holders.get(name) ?? 0) + 1)
      }
      return { reference, path, names }
    })
    for (const { reference, path, names } of found) {
      const several = new Set([...names].filter((name) => (holders.get(name) ?? 0) > 1 && !hidden.has(name)))
      shared.set(reference, path ? { path, names: several, hidden } : { path, names: new Set(), hidden: new Set([...hidden, ...several]) })
      for (const name of names) inner.add(name)
    }
  }
  return shared
}

/**
 * What the query the cursor is in says elsewhere of which of several tables a column is meant of. `picks` tells whether
 * it is this one: in its select list the one GROUP BY names, in GROUP BY the one the select list has, and after that
 * either, as a grouped query can use no other. `ordered` are the columns of the select list where the cursor is at an
 * item of ORDER BY, which can be one of those by its name alone, though not inside an expression; null anywhere else.
 * Null where nothing is known.
 */
function chosenColumns(
  tokens: Token[],
  inside: Int32Array,
  start: number,
  before: number,
  seen: TableReference[],
  queries: QueryColumns
): { picks: (reference: TableReference, name: string) => boolean; ordered: CatalogColumn[] | null } | null {
  // Out of the brackets of functions and windows, to those of the query.
  let at = before
  let [clause, select] = [-1, -1]
  for (; at >= start; at = cursorBracket(tokens, inside, start, at) - 1) {
    clause = clauseBefore(tokens, inside, start, at)
    const bracket = cursorBracket(tokens, inside, start, at)
    select = clause
    while (select > bracket && select >= start && !(inside[select] === bracket && tokens[select].word === 'select')) select--
    if (clause !== -1 && select > bracket && select >= start) break
    if (bracket === -1) return null
  }
  if (at < start) return null
  const by = (k: number, word: string): boolean => tokens[k].word === 'by' && tokens[k - 1]?.word === word
  const later = by(clause, 'order') || ['having', 'qualify', 'window'].includes(tokens[clause].word)
  const lists: number[] = []
  if (later || by(clause, 'group')) lists.push(select + 1)
  if (later || clause === select) {
    const bracket = inside[select]
    for (let k = select + 1; k < tokens.length && inside[k] >= bracket && !isPunct(tokens[k], ';'); k++) {
      if (inside[k] !== bracket) continue
      if (SET_OPERATORS.has(tokens[k].word) && joinsQueries(tokens, k)) break
      if (by(k, 'group')) lists.push(k + 1)
    }
  }
  const named = lists.map((from) => queries.itemsOf(from))
  // A list may have the same one many times over.
  const listed = [...new Map(named.flat().map((each) => [`${each.table}\n${each.name}`, each])).values()]
  const picks = (reference: TableReference, name: string): boolean =>
    listed.some((each) => each.table !== null && means(each.table, reference) && (each.name === null || same(each.name, name)))
  const begins = before === clause || (isPunct(tokens[before], ',') && !inLiteral(tokens, inside, start, before))
  if (at !== before || !by(clause, 'order') || !begins) return { picks, ordered: null }
  // Of two of one name in the select list, as with o.*, DuckDB would not know which is meant.
  const plain = named[0].filter(({ renamed }) => !renamed)
  const counts = new Map<string, number>()
  for (const { name } of plain) if (name !== null) counts.set(foldName(name), (counts.get(foldName(name)) ?? 0) + 1)
  const starred = plain.some(({ name }) => name === null)
  const ordered = starred ? [] : plain.filter(({ name }) => counts.get(foldName(name!)) === 1)
  const columnOf = (item: ListedColumn): CatalogColumn[] => {
    const reference = seen.find((each) => inside[each.at] === inside[select] && means(item.table!, each))
    return reference ? queries.of(reference).columns.filter(({ name }) => same(name, item.name!)) : []
  }
  return { picks, ordered: ordered.flatMap(columnOf) }
}

/** What to write in front of a column of a table, so that it is no other's; null for one that has no name. */
function pathTo(reference: TableReference, level: TableReference[]): string[] | null {
  const { alias, parts, source } = reference
  if (alias !== null) return [alias]
  if (source?.name && (parts === null || source.reader === null)) return [source.name]
  if (parts === null) return null
  const alike = level.some((other) => other !== reference && isCalled(other, parts.at(-1)!))
  return alike ? parts : parts.slice(-1)
}

/** The columns that the join a table is named in makes one with those before it: those of its USING, all of a NATURAL one, or none. */
function joinedBy(tokens: Token[], inside: Int32Array, { written }: TableReference, joining: boolean): ReadonlySet<string> | 'all' {
  if (tokens[written - 1]?.word !== 'join') return new Set()
  for (let k = written - 2; JOIN_KINDS.has(tokens[k]?.word ?? '') || tokens[k]?.word === 'natural'; k--) {
    if (tokens[k].word === 'natural' || (!joining && ['semi', 'anti'].includes(tokens[k].word))) return 'all'
  }
  for (let k = written; k < tokens.length && inside[k] >= inside[written] && !isPunct(tokens[k], ';'); k++) {
    if (inside[k] !== inside[written]) continue
    if (['join', 'on', 'where'].includes(tokens[k].word) || isPunct(tokens[k], ',')) break
    if (tokens[k].word === 'using' && isPunct(tokens[k + 1], '(')) return namesIn(tokens, inside, k + 1, tokens.length - 1, undefined)
  }
  return new Set()
}

/**
 * The names that start the items of a list after token `from`, which is its open bracket or the word before it, up to
 * token `to`, by `foldName`. Not `typed`, the word being typed.
 */
function namesIn(tokens: Token[], inside: Int32Array, from: number, to: number, typed: Token | undefined): Set<string> {
  const level = isPunct(tokens[from], '(') ? from : inside[from]
  const names = new Set<string>()
  for (let k = from + 1; k <= to && !isPunct(tokens[k], ';') && inside[k] >= level; k++) {
    const starts = k === from + 1 || (inside[k] === level && isPunct(tokens[k - 1], ',') && inside[k - 1] === level)
    if (starts && isName(tokens[k]) && tokens[k] !== typed) names.add(foldName(tokens[k].value))
  }
  return names
}

/**
 * The fields of the struct that a path of names leads to: "info." and "e.info." with a column info of a table e, and
 * "info.place." for a struct in a struct.
 */
export function fieldsAt(references: TableReference[], queries: QueryColumns, scope: Scope, path: string[]): CatalogColumn[] {
  const column = (from: TableReference[], name: string): CatalogColumn | undefined => {
    const holds = (reference: TableReference): CatalogColumn | undefined => queries.of(reference).columns.find((each) => same(each.name, name))
    const nearest = scope.nearest(from.filter((reference) => scope.sees(reference) && holds(reference)))
    return nearest && holds(nearest)
  }
  if (path.length > 1) {
    const [owner, name, ...rest] = path
    const of = references.filter((reference) => means(owner, reference))
    const found = column(of, name)
    if (found) return fieldsAlong(found.type, rest, same)
  }
  return fieldsAlong(column(references, path[0])?.type ?? '', path.slice(1), same)
}

/**
 * The text Monaco is to look for what is typed in, `typed` being that when the list is made. For a table outside the
 * main schema that is its bare name and then the name with the schema: a match at the start counts for more than one
 * further on, so by the name with its schema alone, sales.regions would come after everything that starts with "reg".
 * The other way around where only the schema starts with what is typed. One of those `givingWay` tells has a space
 * after its name, with which what is typed is never all of it.
 */
export function filterText(item: CompletionItem, typed: string, giving?: ReadonlySet<CompletionItem>): string {
  // In a name in quotes, what is typed begins with the quote.
  if (/^["`]/.test(typed)) return typed[0] + filterText(item, typed.slice(1), giving)
  const { label, bare } = item
  if (bare === undefined) return giving?.has(item) ? `${label} ` : label
  return byPath(item, typed) ? label : `${bare} ${label}`
}

/** Whether what is typed starts what is in front of a name, its schema or its table, and not the name. */
function byPath({ label, bare }: CompletionItem, typed: string): boolean {
  const start = typed.toLowerCase()
  return bare !== undefined && !bare.toLowerCase().startsWith(start) && label.toLowerCase().startsWith(start)
}

/** What a query can read by name. */
const NAMED = new Set<CompletionKind>(['column', 'alias', 'table', 'view'])

/**
 * Whether a function or a keyword gives way to a name. To a column or an alias it does, as the query reads it. A table
 * is offered whether the query reads it or not, and only what is written seldom gives way to that: with a table
 * "counts" in the database, "select count" is still the function, and so is a macro of the user's own.
 */
function yields({ kind, rank }: CompletionItem, name: CompletionItem): boolean {
  if (kind !== 'function' && kind !== 'keyword') return false
  return name.kind === 'column' || name.kind === 'alias' || rank > RANK.common
}

/**
 * The suggestions that must not come first for being typed out whole. Monaco puts one that is spelled exactly as what
 * is typed above all others, whatever their rank: after WHERE x = 1, "ord" would be the function ord() and not ORDER,
 * and after WHERE it would come before order_id. These are the ones whose whole name another that fits the place
 * better starts with: a keyword that is expected there, or, for functions and keywords, a name of better rank that
 * they give way to, see `yields`. Any other keeps its place at the top once it is typed out, as sum does in a select list.
 *
 * This goes by the list and not by what is typed, as Monaco narrows the same list while typing goes on.
 */
export function givingWay(items: readonly CompletionItem[]): ReadonlySet<CompletionItem> {
  const named = new Map<string, CompletionItem[]>()
  for (const item of items) {
    const name = item.label.toLowerCase()
    named.set(name, [...(named.get(name) ?? []), item])
  }
  const giving = new Set<CompletionItem>()
  for (const better of items) {
    const expected = better.kind === 'keyword' && better.rank === RANK.expected
    if (!expected && !NAMED.has(better.kind)) continue
    const name = (better.bare ?? better.label).toLowerCase()
    for (let length = 1; length < name.length; length++) {
      for (const item of named.get(name.slice(0, length)) ?? []) {
        if (item.rank > better.rank && (expected || yields(item, better))) giving.add(item)
      }
    }
  }
  return giving
}

/**
 * What Monaco puts the suggestions in order by that match what is typed as well as each other: see `RANK`. `typed` is
 * that when the list is made.
 */
export function sortText(item: CompletionItem, typed: string): string {
  const { rank, near, label, kind, bare, chosen } = item
  if (kind !== 'column' || bare === undefined) return `${rank}${near ?? 2}${label.toLowerCase()}`
  // A column that is written with its table stays where its own name has it, and where only its table starts with what
  // is typed it comes after all that do so themselves: "ord" is order_date, or the table orders, before
  // orders.customer_id. In a join by that column it comes only after the others the join can be made by.
  const place = !byPath(item, typed.replace(/^["`]/, '')) ? `${rank}${near ?? 2}` : near === 0 ? `${rank}1` : `${RANK.object}3`
  return `${place}${bare} ${chosen ? 0 : 1}${label}`.toLowerCase()
}

/** What there is to say of a suggestion besides its detail, as Markdown; undefined when there is nothing. */
export function describeItem({ help, description }: CompletionItem): string | undefined {
  return (help ? describeFunction(help) : plainText(description ?? '')) || undefined
}

/**
 * Whether the word at the cursor, after token `before`, may be an alias. It may wherever it follows something
 * finished, as a name, a value, a closing bracket, a star or the last word of a type are, in a part of the statement
 * that gives names: the alias of a `column` in the SELECT list, as in "SELECT sum(total) t", in RETURNING, or among
 * the aggregates of a PIVOT; and that of a `table` after the bracket that ends one in FROM or JOIN, as in
 * "FROM t PIVOT (...) p". Only the user knows what alias they mean, so this goes by where an alias can stand, and
 * not by what has been typed of it.
 */
function namesAlias(
  tokens: Token[],
  inside: Int32Array,
  start: number,
  before: number,
  qualifiers: string[],
  { place, inCase }: Position
): 'table' | 'column' | null {
  // In a CASE that has not ended come its own words, after INTERVAL 3 its unit, and in [x * 2 FOR x IN l] the FOR.
  if (qualifiers.length > 0 || place !== 'follows' || inCase || unitFollows(tokens, inside, before)) return null
  if (inLiteral(tokens, inside, start, before)) return null
  const clause = clauseBefore(tokens, inside, start, before)
  if (clause === -1) return null
  const { word } = tokens[clause]
  if (word === 'select' || word === 'returning') return 'column'
  if ((word === 'from' || word === 'join') && isPunct(tokens[before], ')')) return 'table'
  // PIVOT t ON a USING sum(b) AS total.
  if (word !== 'using') return null
  for (let k = clause - 1; k >= start; k--) if (inside[k] === inside[clause] && PIVOTS.has(tokens[k].word)) return 'column'
  return null
}

/**
 * Whether the unit of an interval comes after token `before`, as in INTERVAL 3 days, INTERVAL (n) days or
 * INTERVAL '3' days. Not after a string that holds its unit already, as in INTERVAL '1 day' d, where an alias does.
 */
function unitFollows(tokens: Token[], inside: Int32Array, before: number): boolean {
  // INTERVAL (n) days: in the brackets is the number.
  if (isPunct(tokens[before], '(')) return false
  if (tokens[before]?.kind === 'string' && /[a-z]/i.test(tokens[before].value)) return false
  let open = before
  if (isPunct(tokens[before], ')')) {
    // Its open bracket is the nearest token before it at the same level.
    open = before - 1
    while (open > 0 && inside[open] !== inside[before]) open--
  }
  return tokens[open - 1]?.word === 'interval'
}

/** What CREATE names after these words, which is the user's to name. */
const MADE = new Set('table view schema macro function type sequence index secret'.split(' '))

/**
 * Whether the word at the cursor, after token `before`, is the name of something a statement makes, which only the
 * user knows: what CREATE makes, the columns of a new table or view and the parameters of a macro, a query in WITH and
 * the names of its columns, a window, a column ALTER TABLE adds or a name it renames to, a prepared statement, a
 * constraint, the parameters of a lambda, the fields of a struct, and the columns UNPIVOT makes.
 */
function namesMade(tokens: Token[], inside: Int32Array, start: number, before: number, qualifiers: string[]): boolean {
  if (before < start) return false
  const first = tokens[start].word
  const previous = tokens[before].word
  // CREATE OR REPLACE TABLE IF NOT EXISTS t, and t in another schema as well: main.t.
  if (first === 'create') {
    let i = start + 1
    while (i <= before && definesNext(tokens[i].word)) i++
    const made = tokens.slice(start + 1, before + 1).some((token) => MADE.has(token.word))
    if (i > before && made && (MADE.has(previous) || previous === 'exists')) return true
  }
  if (qualifiers.length > 0) return false
  const bracket = cursorBracket(tokens, inside, start, before)
  const listed = before === bracket || (isPunct(tokens[before], ',') && inside[before] === bracket)
  // CONSTRAINT c, LAMBDA x, y: ..., the fields of STRUCT(a integer, b ...), and UNPIVOT t ON a, b INTO NAME n VALUE v.
  const lists = namesListed(tokens, start, before)
  if (previous === 'constraint' || tokens[lists]?.word === 'lambda') return true
  if (listed && bracket > 0 && tokens[bracket - 1].word === 'struct') return true
  // The fields of UNION(a integer, b ...), where a type is wanted, and not the UNION of two queries.
  if (listed && bracket > 1 && tokens[bracket - 1].word === 'union' && typeFollows(tokens, inside, start, bracket - 2)) return true
  // struct_pack(a := 1), union_value(a := 1) and struct_insert(s, a := 1), and [x * 2 FOR x IN l].
  if (listed && bracket > 0 && NAMED_FIELDS.has(tokens[bracket - 1].word)) return true
  if (isPunct(tokens[before], ',') && listed && tokens[bracket - 1]?.word === 'struct_insert') return true
  if (previous === 'for' && inLiteral(tokens, inside, start, before)) return true
  // FROM t UNPIVOT (v FOR n IN (a, b)) and UNPIVOT ((v, w) FOR n IN ...): the columns it makes.
  if (bracket !== -1 && unpivotsInBrackets(tokens, inside, start, bracket) && (before === bracket || previous === 'for')) return true
  if (listed && bracket > 0 && isPunct(tokens[bracket - 1], '(') && unpivotsInBrackets(tokens, inside, start, bracket - 1)) return true
  if (previous === 'name' && tokens[before - 1]?.word === 'into') return true
  if (tokens[lists]?.word === 'value' && tokens[lists - 2]?.word === 'name' && tokens[lists - 3]?.word === 'into') return true
  // CREATE TABLE t (a integer, b ...), CREATE VIEW v (a, b) AS ... and CREATE MACRO m(a, b): the statement's first bracket.
  if (listed && opensNamesOf(['table', 'view', 'macro', 'function'], tokens, inside, start, bracket)) return true
  // WITH q(a, b) AS (...): the names of its columns.
  if (listed && bracket > 0 && isName(tokens[bracket - 1]) && startsQueryName(tokens, inside, start, bracket - 2)) return true
  if (startsQueryName(tokens, inside, start, before)) return true
  // WINDOW w AS (...), v AS (...).
  if (previous === 'window' || (isPunct(tokens[before], ',') && tokens[clauseBefore(tokens, inside, start, before)]?.word === 'window')) {
    return true
  }
  // ALTER TABLE t ADD [COLUMN] [IF NOT EXISTS] c, RENAME TO u and RENAME [COLUMN] a TO b.
  if (first === 'alter') {
    if (previous === 'to' || previous === 'add') return true
    if (previous === 'column' && tokens[before - 1]?.word === 'add') return true
    if (previous === 'exists' && tokens[before - 3]?.word === 'column' && tokens[before - 4]?.word === 'add') return true
  }
  // PREPARE p AS ..., and SET VARIABLE v = ...
  return (previous === 'prepare' && before === start) || (previous === 'variable' && tokens[before - 1]?.word === 'set')
}

/** Whether the bracket at `bracket` is the first of a CREATE of one of `kinds`, which has the names of its columns or parameters. */
function opensNamesOf(kinds: string[], tokens: Token[], inside: Int32Array, start: number, bracket: number): boolean {
  if (tokens[start].word !== 'create' || bracket === -1 || inside[bracket] !== -1) return false
  const words = tokens.slice(start, bracket)
  return !words.some((token) => isPunct(token, '(') || token.word === 'as') && words.some((token) => kinds.includes(token.word))
}

/** What ALTER TABLE t ADD can go on with in place of the name of a column. */
const ADDED_WORDS = new Set(['column', 'constraint', 'primary', 'if'])

/** What comes before a name that is made in IF NOT EXISTS. */
const UNLESS_THERE = new Set(['if'])

const RECURSIVE = new Set(['recursive'])

/**
 * The words that can come after token `before` in place of a name the user makes up, where `namesMade` says one may:
 * a constraint in the list of CREATE TABLE, COLUMN or a constraint after ALTER TABLE t ADD, RECURSIVE after WITH, and
 * the IF of IF NOT EXISTS. Null where there are none.
 */
function wordsForName(tokens: Token[], inside: Int32Array, start: number, before: number): ReadonlySet<string> | null {
  if (before < start) return null
  const { word } = tokens[before]
  const first = tokens[start].word
  if (first === 'alter' && word === 'add') return ADDED_WORDS
  if ((first === 'create' && MADE.has(word)) || (first === 'alter' && word === 'column')) return UNLESS_THERE
  if (word === 'with' && startsQueryName(tokens, inside, start, before)) return RECURSIVE
  const bracket = cursorBracket(tokens, inside, start, before)
  const listed = before === bracket || (isPunct(tokens[before], ',') && inside[before] === bracket)
  return listed && opensNamesOf(['table'], tokens, inside, start, bracket) ? CONSTRAINT_WORDS : null
}

/** Functions whose arguments are the fields of what they make, each named by the user: struct_pack(a := 1). */
const NAMED_FIELDS = new Set(['struct_pack', 'union_value'])

/**
 * The aliases the SELECT list gives its columns, where the cursor after token `before` is in a later clause of the same
 * query that DuckDB lets name them in: WHERE, GROUP BY, HAVING, QUALIFY and ORDER BY. Not `typed`, the word being typed.
 * Each is a name after AS, or a bare alias that cannot be anything else (see barelyAliases), as an alias offered there
 * must be the name DuckDB gives the column. `keyword` says whether a word is one of DuckDB's keywords.
 */
export function selectAliases(
  tokens: Token[],
  inside: Int32Array,
  start: number,
  before: number,
  typed: Token | undefined,
  keyword: (word: string) => boolean
): string[] {
  const clause = clauseBefore(tokens, inside, start, before)
  const word = tokens[clause]?.word
  const later = ['where', 'having', 'qualify'].includes(word) || (word === 'by' && ['order', 'group'].includes(tokens[clause - 1]?.word))
  if (clause === -1 || !later) return []
  const bracket = inside[clause]
  let select = clause - 1
  while (select > bracket && select >= start && !(inside[select] === bracket && tokens[select].word === 'select')) select--
  if (select <= bracket || select < start) return []
  const names: string[] = []
  // Where the item of the list that token k is in starts.
  let item = select + 1
  for (let k = select + 1; k < clause && !(inside[k] === bracket && startsClause(tokens, k)); k++) {
    if (inside[k] !== bracket) continue
    if (isPunct(tokens[k], ',')) item = k + 1
    if (!isName(tokens[k]) || tokens[k] === typed) continue
    const ends = isPunct(tokens[k + 1], ',') || (inside[k + 1] === bracket && startsClause(tokens, k + 1))
    if (tokens[k - 1].word === 'as' || (ends && barelyAliases(tokens, inside, start, item, k, keyword))) names.push(tokens[k].value)
  }
  return names
}

/**
 * Whether the name at token `k`, which ends the item of a SELECT list that starts at token `item`, is a bare alias, as
 * in SELECT sum(a) s, and so the name DuckDB gives the column. It is a name in quotes, or a word that is no keyword
 * (`keyword` tells): a keyword there is more likely a part of what is before it, as the PRECISION of DOUBLE PRECISION,
 * the ZONE of TIME ZONE, the END of CASE or the unit of INTERVAL 3 days are, and DuckDB takes few of them as an alias
 * without AS. It comes after a name, a value or a closing bracket. Not after a star, whose alias names every column it
 * brings, nor after the bracket of DISTINCT ON (...), nor after the number of INTERVAL 3, which a unit follows.
 */
function barelyAliases(
  tokens: Token[],
  inside: Int32Array,
  start: number,
  item: number,
  k: number,
  keyword: (word: string) => boolean
): boolean {
  if (tokens[k].kind === 'word' && keyword(tokens[k].word)) return false
  const after = k - 1
  if (after < item || !finishedAt(tokens, start, after) || isPunct(tokens[after], '*') || unitFollows(tokens, inside, after)) {
    return false
  }
  return !isPunct(tokens[after], ')') || tokens[openingBracket(tokens, inside, after) - 1]?.word !== 'on'
}

/** Whether the open bracket at `open` is that of UNPIVOT [INCLUDE NULLS] (...) after a table, and not of the statement. */
function unpivotsInBrackets(tokens: Token[], inside: Int32Array, start: number, open: number): boolean {
  let k = open - 1
  if (tokens[k]?.word === 'nulls') k -= 2
  return tokens[k]?.word === 'unpivot' && !pivotsTable(tokens, inside, start, k)
}

/**
 * Where the cursor after token `before` is in brackets inside the list of columns of CREATE TABLE, as in CHECK (a > 0),
 * PRIMARY KEY (a) or GENERATED ALWAYS AS (a * 2): the name of the table and of the columns defined there, but for
 * `typed`, the word being typed. In the brackets after REFERENCES u, also the name of u, whose columns are meant.
 * Null anywhere else.
 */
function columnsDefined(
  tokens: Token[],
  inside: Int32Array,
  start: number,
  end: number,
  before: number,
  typed: Token | undefined
): { table: string; names: string[]; references: string[] | null } | null {
  const bracket = cursorBracket(tokens, inside, start, before)
  let list = bracket
  while (list !== -1 && inside[list] !== -1) list = inside[list]
  if (list === bracket || tokens[start].word !== 'create' || !isName(tokens[list - 1])) return null
  const words = tokens.slice(start, list)
  if (!words.some((token) => token.word === 'table') || words.some((token) => token.word === 'as' || isPunct(token, '('))) return null
  const names: string[] = []
  const close = closingBracket(tokens, list, end)
  for (let k = list + 1; k < close; k++) {
    const starts = k === list + 1 || (isPunct(tokens[k - 1], ',') && inside[k - 1] === list)
    if (starts && isName(tokens[k]) && tokens[k] !== typed && !constrains(tokens[k].word)) names.push(tokens[k].value)
  }
  // REFERENCES u (b) and REFERENCES s.u (b).
  const { first, parts } = isName(tokens[bracket - 1]) ? chainTo(tokens, bracket - 1) : { first: bracket - 1, parts: [] }
  return { table: tokens[list - 1].value, names, references: tokens[first - 1]?.word === 'references' ? parts : null }
}

/** Whether a type comes after token `index`: after `::`, AS in CAST and CREATE TYPE, and a column's name where one is defined. */
function typeFollows(tokens: Token[], inside: Int32Array, start: number, index: number): boolean {
  if (index < start) return false
  if (isPunct(tokens[index], ':') && isPunct(tokens[index - 1], ':')) return true
  if (tokens[index].word === 'as') {
    const open = inside[index]
    if (open !== -1 && ['cast', 'try_cast'].includes(tokens[open - 1]?.word ?? '')) return true
    return startsCreateBody(tokens, inside, start, index) && createsType(tokens, start)
  }
  return columnPlace(tokens, inside, start, index) === 'type'
}

/**
 * Whether the cursor after token `before` is in a list or struct that is still open, at the level of the brackets it
 * is in: [x * 2 FOR x IN l], {'a': x}. A clause word met first shows that one before it was left unclosed.
 */
function inLiteral(tokens: Token[], inside: Int32Array, start: number, before: number): boolean {
  const bracket = cursorBracket(tokens, inside, start, before)
  let depth = 0
  for (let k = before; k >= start && k > bracket; k--) {
    if (inside[k] !== bracket) continue
    const token = tokens[k]
    if (isPunct(token, ']') || isPunct(token, '}')) depth++
    else if (isPunct(token, '[') || isPunct(token, '{')) {
      if (depth === 0) return true
      depth--
    } else if (LITERAL_ENDS.has(token.word) && !isPunct(tokens[k - 1], '.')) return false
  }
  return false
}

/** The token before the names that end at token `before`, separated by commas: LAMBDA in "LAMBDA x, y,"; `before` itself where it is no comma. */
function namesListed(tokens: Token[], start: number, before: number): number {
  let k = before
  while (k - 1 > start && isPunct(tokens[k], ',') && isName(tokens[k - 1])) k -= 2
  return k
}

/** Whether the name of a query of WITH comes after token `index`: WITH, WITH RECURSIVE, or a comma of the WITH list. */
function startsQueryName(tokens: Token[], inside: Int32Array, start: number, index: number): boolean {
  if (index < start) return false
  const { word } = tokens[index]
  // Not the WITH of WITH ORDINALITY or TIMESTAMP WITH TIME ZONE: a WITH list starts a statement or a query, as one
  // does after DESCRIBE and SUMMARIZE.
  if (word === 'with') {
    return index === start || isPunct(tokens[index - 1], '(') || ['as', ...DESCRIBING].includes(tokens[index - 1].word)
  }
  if (word === 'recursive') return tokens[index - 1]?.word === 'with'
  return isPunct(tokens[index], ',') && tokens[clauseBefore(tokens, inside, start, index)]?.word === 'with'
}

/** The index of the last word that starts a clause, at the level of the brackets the cursor after `before` is in; -1 for none. */
export function clauseBefore(tokens: Token[], inside: Int32Array, start: number, before: number): number {
  const bracket = cursorBracket(tokens, inside, start, before)
  for (let k = before; k >= start && k > bracket; k--) {
    if (inside[k] === bracket && startsClause(tokens, k)) return k
  }
  return -1
}

/**
 * Whether the word at token `index` starts a clause. Some words that do are also words of an expression or a type,
 * where they start none: the ON of SELECT DISTINCT ON (...), the FROM of IS DISTINCT FROM, and the WITH of TIMESTAMP
 * WITH TIME ZONE or WITH ORDINALITY. A name after a dot is never one.
 */
function startsClause(tokens: Token[], index: number): boolean {
  const { word } = tokens[index]
  if (!CLAUSE_WORDS.has(word) || isPunct(tokens[index - 1], '.')) return false
  if (word === 'on' || word === 'from') return tokens[index - 1]?.word !== 'distinct'
  return word !== 'with' || startsWithList(tokens, index)
}

/** The words of a join that can follow a table and that `RANK.expected` does not cover, as they are rare. */
const RARE_JOINS = new Set(['semi', 'anti', 'positional', 'tablesample'])

/** How many letters of a word such as PRIMARY are typed before it is offered where the name of a new column may be meant. */
const CLEAR_START = 3

/**
 * What to show of a completion that nobody asked for, the user just having typed `typed`. That is all of it but
 * where an alias may be typed: right after a table's name, or after an expression in the SELECT list. Most words
 * typed there are a new alias, which only the user knows: a list that opens by itself would be in the way, and takes
 * the Down meant for the script. So one letter opens nothing there, and from the second on only the words that can
 * follow and start with what is typed are offered.
 *
 * The same goes for the name of what a statement makes, such as a column of CREATE TABLE: nothing that is there
 * already can be right, and Tab, with which many line up the types, would put it in place of the name. Only the few
 * words that can stand there instead of a name are offered, as PRIMARY of PRIMARY KEY, and from the third letter on, or
 * once typed out for the IF of IF NOT EXISTS, as short names such as "i", "co" and "pr" are common.
 *
 * Nor is there anything to show for a word that is the whole name of a column, where no table is named yet that it
 * could be of: Tab would put a function in its place. In a query that reads a file, whose columns are not known
 * either, it is no more likely to be one of those than the function.
 */
export function offeredUnasked(completion: Completion, typed: string): CompletionItem[] {
  const { items, mayBeAlias, mayBeNew, insteadOfName, isColumn, quoted } = completion
  // In quotes only names are offered, and where the name may be a new one all of them would be in the way.
  if (isColumn || (quoted && mayBeNew)) return []
  const start = typed.toLowerCase()
  if (!mayBeAlias) {
    if (!mayBeNew) return items
    if (!insteadOfName) return []
    return items.filter(({ kind, label }) => {
      const word = label.toLowerCase()
      return kind === 'keyword' && word.startsWith(start) && insteadOfName.has(word) && typed.length >= Math.min(CLEAR_START, word.length)
    })
  }
  if (typed.length < 2) return []
  return items.filter(({ kind, label, rank }) => {
    const word = label.toLowerCase()
    return kind === 'keyword' && word.startsWith(start) && (rank === RANK.expected || (mayBeAlias === 'table' && RARE_JOINS.has(word)))
  })
}

/**
 * Whether Enter takes the suggestion the user has gone to with the arrow keys in a list that opened by itself, `shown`
 * being what the list has and `typed` the word as it is now. The arrow keys move the cursor too, and a list that
 * opened by itself is in their way: Enter then takes a suggestion only where the word cannot be one the user makes up,
 * and has not been typed out whole already. Anywhere else it starts a new line, as it does in a list nobody touched.
 */
export function enterTakes({ items, mayBeNew }: Completion, typed: string): boolean {
  if (mayBeNew) return false
  const word = typed.replace(/^["`]/, '').toLowerCase()
  // A column written with its table is typed in full by its own name too.
  return !items.some(({ label, kind, bare }) => label.toLowerCase() === word || (kind === 'column' && bare?.toLowerCase() === word))
}

/**
 * Whether Tab is for the script in a list that opened by itself and that the user has not moved in, `typed` being the
 * word before the cursor. It is where nothing is to be offered, and where the word is typed out whole already: taking
 * it would add nothing, and another suggestion that starts with it, as INTERSECT does with INT, would replace what is
 * right as it is. That includes a name that would be written with its table or schema in front.
 *
 * Not so for a function, which Tab gives its brackets, nor for a word that gives way to a better one, see `givingWay`:
 * the "in" of "insert in" is the start of INTO. A type is one all the same: BOOL is no unfinished BOOLEAN. Nor for a
 * name in quotes, where Tab goes past the second quote.
 */
export function tabPasses(completion: Completion, typed: string): boolean {
  const items = offeredUnasked(completion, typed)
  if (items.length === 0) return true
  if (completion.quoted || typed === '') return false
  const word = typed.toLowerCase()
  const giving = givingWay(items)
  const whole = items
    .filter(({ label, bare }) => label.toLowerCase() === word || bare?.toLowerCase() === word)
    .filter((item) => !giving.has(item) || (item.kind === 'keyword' && item.rank <= RANK.column))
  // Of the function LEFT and the word LEFT of LEFT JOIN, the one that fits the place.
  const best = whole.reduce<CompletionItem | null>((first, item) => (first && first.rank <= item.rank ? first : item), null)
  return best !== null && !best.snippet
}
