/** Which databases a run has shown to be readable again, after they were left alone for having failed. */
import { splitBatches } from '../shared/batches'
import { foldName, unquotedName } from '../shared/names'
import { LINE_BLANKS, scanSql } from '../shared/tokens'
import type { AttachedDatabase } from './databases'
import type { FilesRead } from './filesRead'

/**
 * What a run shows of the databases its statements read. A statement that ran to its end has read what it
 * names, so a lock that held one of those has gone. One that failed on a lock shows that the lock is still
 * there, and one that was cancelled shows nothing: a cancel does not stop SQLite's wait on a lock, and the
 * statement ends when the wait does, with the lock's error unsaid.
 */
export interface RunTrace {
  /** The statements that ran to their end before any cancel came, or the whole script where it ran to its end without error. */
  done: string[]
  /**
   * The statement the run stopped on where it failed for another reason than a lock, with its error. Most such
   * errors come before DuckDB reads anything, so only the databases the error shows it read count: see `readFailed`.
   */
  failed?: { sql: string; error: string }
  /** The statement the run stopped on where that may have been held up by a lock: it failed on one, or was cancelled. */
  held?: string
  /** The database the window was in as the run began, where a name that does not say its database is looked for. */
  database?: string
  /** The files its statements read as tables, of which the columns are then learnt; left out where there are none. */
  files?: FilesRead[]
}

/** A run that shows nothing, as one that never began. */
export const NOTHING_SHOWN: RunTrace = { done: [] }

/**
 * The errors that say a database, or a part of one, is held by a lock: SQLite's 'database is locked' and
 * 'database table is locked', DuckDB's 'Could not set lock' on a file, Postgres's 'could not obtain lock',
 * 'lock timeout' and 'deadlock detected', and MySQL's 'Lock wait timeout exceeded' and 'Deadlock found'. Only
 * these: an error that names a column called lock says nothing of one.
 */
const LOCKED = /database (?:table |schema )?is locked|could not (?:set|obtain) lock|lock (?:wait )?timeout|deadlock (?:detected|found)/i

/** Whether an error says that what it was about is held by a lock. */
export function heldByLock(error: string): boolean {
  return LOCKED.test(error)
}

/**
 * The words after which a name is that of a database: CHECKPOINT sales, and the DATABASE of COPY FROM DATABASE
 * sales, EXPORT DATABASE sales and DETACH DATABASE sales. Not USE: DuckDB goes into a locked SQLite file without
 * reading it, so USE sales runs all the same and proves nothing.
 */
const BEFORE_DATABASE = new Set(['checkpoint', 'database'])

/**
 * The words after which a name is that of a table. A database attached with a DEFAULT_TABLE stands for that
 * table there: FROM sales reads it, and DuckDB refuses the name where a table in the window's own database
 * has it too, so a statement that ran with it read the database.
 */
const BEFORE_TABLE = new Set(['from', 'join', 'into', 'update', 'table', 'describe', 'summarize', 'using'])

/** The names a script uses as those of databases, and those it uses where a table goes, all lower-cased. */
interface Names {
  databases: Set<string>
  tables: Set<string>
  /** Whether a statement read every database, as SHOW ALL TABLES does. */
  all: boolean
}

/** What a statement needs to know of those before it: the database it runs in, and the temporary tables made so far. */
interface Context {
  place: string | undefined
  temporary: Set<string>
}

const noNames = (): Names => ({ databases: new Set(), tables: new Set(), all: false })

/** Whether a line of a text may be a GO line: one that starts with the word GO, after blanks, as each of those does. A line that starts with a longer word, such as Goal or goods_id, is not one. */
const MAYBE_GO = new RegExp(`^[${LINE_BLANKS}]*go(?![\\w$])`, 'im')

/**
 * The tokens of each batch of `text`: a GO line parts them, so a statement never runs on past one. A text with
 * no line that starts with GO is one batch: parting it into lines would make reading one of tens of megabytes
 * take half as long again.
 */
function* batchTokens(text: string): Generator<string[]> {
  if (!MAYBE_GO.test(text)) {
    yield scanSql(text).tokens
    return
  }
  for (const { sql } of splitBatches(text)) yield scanSql(sql).tokens
}

/**
 * Reads the names in `text` into `found`. A name is one of a database where a '.' follows it and none comes
 * before it, as sales in sales.orders, but not in memory.sales.orders, where it is a schema; after one of
 * BEFORE_DATABASE; after the AS of an ATTACH, which puts a database there anew; after the FROM of SHOW TABLES; and
 * in COPY FROM DATABASE a TO b, b too. A name anywhere else is a column's, an alias's or a table's, and a
 * database's only by its DEFAULT_TABLE, and only where a table goes and no '(' follows, which makes it a
 * function's. Strings and comments name nothing, a name after a '.' is never a database's, and a USE names
 * none. Each statement is read by itself, a ';' or a GO line ending it.
 *
 * A statement also counts as reading the database it runs in where its own first words say it writes or reads a
 * table there by a name that does not say its database, or lists the tables there: see `endStatement`.
 */
function readText(text: string, context: Context, found: Names): void {
  for (const tokens of batchTokens(text)) {
    // The first token of the statement, and the first FROM in it outside brackets.
    let first = 0
    let from = -1
    let depth = 0
    for (let index = 0; index <= tokens.length; index++) {
      const token = tokens[index]
      if (token === undefined || token === ';') {
        if (index > first) endStatement(tokens, first, index, from, context, found)
        first = index + 1
        from = -1
        depth = 0
        continue
      }
      if (token === '(') depth++
      else if (token === ')') depth = Math.max(0, depth - 1)
      else if (token === 'from' && depth === 0 && from === -1 && tokens[index - 1] !== 'distinct') from = index
      const name = nameOf(token)
      const before = tokens[index - 1]
      if (name === null || before === '.' || tokens[first] === 'use') continue
      if (
        tokens[index + 1] === '.' ||
        (before !== undefined && BEFORE_DATABASE.has(before)) ||
        (before === 'as' && tokens[first] === 'attach') ||
        (before === 'to' && tokens[index - 3] === 'database') ||
        (before === 'from' && tokens[first] === 'show')
      ) {
        found.databases.add(name)
      } else if (before !== undefined && BEFORE_TABLE.has(before) && tokens[index + 1] !== '(') {
        found.tables.add(name)
      }
    }
  }
}

/** Takes in what the statement from `first` to `end` says by its first words: where it goes, what it makes, what it reads. */
function endStatement(tokens: string[], first: number, end: number, from: number, context: Context, found: Names): void {
  const [word, next] = [tokens[first], tokens[first + 1]]
  const length = end - first
  if (word === 'use') {
    // Where the statements after it look for what they do not name the database of.
    const name = next === undefined || length < 2 ? null : nameOf(next)
    if (name !== null) context.place = name
    return
  }
  if (word === 'set' && (next === 'search_path' || next === 'schema')) {
    // Unqualified names now go to a place this reading does not follow: they no longer show which database was read.
    context.place = undefined
    return
  }
  if (word === 'show' && next === 'tables' && length === 2) {
    if (context.place !== undefined) found.databases.add(context.place)
    return
  }
  if (word === 'show' && next === 'all' && tokens[first + 2] === 'tables' && length === 3) {
    found.all = true
    return
  }
  const temporary = temporaryTable(tokens, first, end)
  if (temporary !== null) {
    context.temporary.add(temporary)
    return
  }
  const at = leadingTable(tokens, first, from)
  if (at < 0 || at >= end || context.place === undefined) return
  const name = nameOf(tokens[at])
  const after = tokens[at + 1]
  if (name === null || after === '.' || (at === from + 1 && after === '(') || context.temporary.has(name)) return
  found.databases.add(context.place)
}

/**
 * Where the table is that a statement's own first words say it writes or reads: four in INSERT INTO four, UPDATE
 * four, DELETE FROM four, CREATE TABLE four, DROP TABLE four, the same of a view, and SELECT ... FROM four or FROM
 * four, where the FROM is the first outside brackets. Only there, and -1 elsewhere: a name further on may be a
 * column, a type, a WITH query's or a word of the statement's own, and a window whose database is a locked file
 * runs a statement that reads no table there without reading the file.
 */
function leadingTable(tokens: string[], first: number, from: number): number {
  const [word, next] = [tokens[first], tokens[first + 1]]
  if (word === 'insert') return next === 'into' ? first + 2 : -1
  if (word === 'update') return first + 1
  if (word === 'delete') return next === 'from' ? first + 2 : -1
  if (word === 'select' || word === 'from') return from === -1 ? -1 : from + 1
  if (word !== 'create' && word !== 'drop') return -1
  let at = first + 1
  if (word === 'create' && tokens[at] === 'or' && tokens[at + 1] === 'replace') at += 2
  if (tokens[at] !== 'table' && tokens[at] !== 'view') return -1
  at++
  if (tokens[at] === 'if') at += word === 'create' ? 3 : 2
  return at
}

/** The name of the temporary table or view a statement makes, which DuckDB looks for first, or null where it makes none. */
function temporaryTable(tokens: string[], first: number, end: number): string | null {
  if (tokens[first] !== 'create') return null
  let at = first + 1
  if (tokens[at] === 'or' && tokens[at + 1] === 'replace') at += 2
  if (tokens[at] !== 'temp' && tokens[at] !== 'temporary') return null
  at++
  if (tokens[at] !== 'table' && tokens[at] !== 'view') return null
  at++
  if (tokens[at] === 'if') at += 3
  return at < end ? nameOf(tokens[at]) : null
}

/**
 * Reads into `found` the databases a statement that failed for another reason than a lock shows it read. Most
 * errors say nothing of that: an ATTACH under a name that is taken, a column missing from a table in another
 * database, and a syntax error all come before DuckDB reads the database. Only a Binder or Catalog error does,
 * where its first line names something inside a database that the statement names only with that database's
 * name before it, as missing in 'Table with name missing does not exist' for sales.missing, or one in 'Table
 * "one" does not have a column named "nope"' for sales.one; or where it says a column is not in the FROM clause,
 * and the FROM is the statement's first outside brackets, of a table named with its database: DuckDB reads the
 * tables there before it looks for the column.
 */
function readFailed(sql: string, error: string, found: Names): void {
  const ends = error.indexOf('\n')
  const line = ends === -1 ? error : error.slice(0, ends)
  if (!/^(?:Binder|Catalog) Error:/.test(line)) return
  const said = new Set<string>()
  // Only a table missing from a database, or a column missing from such a table, shows DuckDB read it. A function,
  // a type or a referenced table it cannot find is looked for in what it already holds, without reading the file.
  const aboutTable = /^(?:Catalog Error: Table with name |Binder Error: Table ")/.test(line)
  for (const [, quoted, bare] of aboutTable ? line.matchAll(/"([^"]*)"|with name ([^\s!"]+)/g) : []) {
    for (const part of (quoted ?? bare ?? '').split('.')) said.add(foldName(part))
  }
  const fromClause = /^Binder Error: Referenced column .* not found in FROM clause/.test(line)
  // The database each name inside one is named with, or null where it is named without one, or with two.
  const inside = new Map<string, string | null>()
  for (const tokens of batchTokens(sql)) {
    let from = -1
    let depth = 0
    for (const [index, token] of tokens.entries()) {
      if (token === '(') depth++
      else if (token === ')') depth = Math.max(0, depth - 1)
      else if (token === 'from' && depth === 0 && from === -1 && tokens[index - 1] !== 'distinct') from = index
      const name = nameOf(token)
      if (name === null) continue
      const before = tokens[index - 1]
      if (before !== '.' && tokens[index + 1] === '.') continue
      let database: string | null = null
      if (before === '.' && tokens[index - 3] !== '.') database = nameOf(tokens[index - 2] ?? '')
      else if (before === '.' && tokens[index - 5] !== '.') database = nameOf(tokens[index - 4] ?? '')
      const known = inside.get(name)
      inside.set(name, known === undefined || known === database ? database : null)
    }
    const table = tokens[from + 1]
    if (fromClause && from >= 0 && table !== undefined && tokens[from + 2] === '.') {
      const name = nameOf(table)
      if (name !== null) found.databases.add(name)
    }
  }
  for (const name of said) {
    const database = inside.get(name)
    if (database) found.databases.add(database)
  }
}

/** The name a token is, lower-cased as DuckDB matches names, or null for a string, a number or a sign. */
function nameOf(token: string): string | null {
  if (/^["`]/.test(token)) return foldName(unquotedName(token))
  // Words come lower-cased, and start with a letter or `_`: any letter outside ASCII is one to the scanner.
  return /^[a-z_]/.test(token) || token.charCodeAt(0) > 0x7f ? token : null
}

/** Whether `found` has `database` in a place where it stands for that database. */
function names(found: Names, database: Pick<AttachedDatabase, 'name' | 'options'>): boolean {
  const name = foldName(database.name)
  return found.all || found.databases.has(name) || (found.tables.has(name) && database.options.includes('default_table'))
}

/** What the statements of `trace` read, in the order they ran, and what the one it stopped on, held up by a lock, may have. */
function readTrace(trace: RunTrace): { read: Names; held: Names } {
  const context: Context = { place: trace.database === undefined ? undefined : foldName(trace.database), temporary: new Set() }
  const read = noNames()
  for (const text of trace.done) readText(text, context, read)
  if (trace.failed !== undefined) readFailed(trace.failed.sql, trace.failed.error, read)
  const held = noNames()
  if (trace.held !== undefined) readText(trace.held, context, held)
  return { read, held }
}

/**
 * Whether the run that `trace` is of has shown `database` to be readable: a statement of it that ran to its end,
 * or failed for another reason than a lock with an error that shows it read it, did, and the statement it stopped
 * on, if that may have waited on a lock, does not name it. Each asking of a locked SQLite file waits some seven
 * seconds, with Format and the rest of the catalog's queue behind it, so it is asked again only where a run gives
 * reason to think the lock has gone. Where the run took place proves nothing by itself: a window whose database
 * is a locked file runs `select 1` without reading it, but not `select * from orders`.
 *
 * The script is read only once a database left alone is asked about, which is seldom; reading a script of tens
 * of megabytes after every run would hold the engine up for a second.
 */
export function touchedBy(trace: RunTrace): (database: Pick<AttachedDatabase, 'name' | 'options'>) => boolean {
  let shown: { read: Names; held: Names } | undefined
  return (database) => {
    shown ??= readTrace(trace)
    return names(shown.read, database) && !names(shown.held, database)
  }
}
