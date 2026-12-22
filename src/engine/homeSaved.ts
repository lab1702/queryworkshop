/**
 * Whether what is in a database in memory, which goes with the app, has been copied to a database file since it
 * last changed: the session's own, and any that a script attached as ':memory:'. DuckDB does not say when a database
 * changed, so it is told from the statements that ran: one that may have changed it counts as one that did, as being
 * asked about what is saved already costs less than losing what is not.
 */
import { StatementType } from '@duckdb/node-api'
import type { DuckDBConnection } from '@duckdb/node-api'
import { foldName, sameName, unquotedName } from '../shared/names'
import { firstWord } from '../shared/plans'
import { scanSql } from '../shared/tokens'
import { droppable } from './statements'

/** The statements that change nothing in a database. An EXECUTE of a prepared one may, but preparing it does not. */
const CHANGES_NOTHING = new Set<StatementType>([
  StatementType.SET,
  StatementType.VARIABLE_SET,
  StatementType.PREPARE,
  StatementType.ATTACH,
  StatementType.DETACH,
  StatementType.LOAD,
  StatementType.EXTENSION,
  StatementType.UPDATE_EXTENSIONS
])

/**
 * The words a query starts with, or none for a bracket. DuckDB gives a statement with a PIVOT that has no IN list
 * a kind of its own, whatever it does: `CREATE TABLE p AS PIVOT ...` has the same as a query.
 */
const QUERY_WORDS = new Set(['', 'select', 'from', 'with', 'pivot', 'pivot_wider', 'unpivot', 'pivot_longer', 'values', 'table'])

/** A statement that has run: its kind, its text where that is known, and the database its window was in. */
export interface RanStatement {
  type: StatementType
  text: string | undefined
  database: string
}

/** Whether a statement may change what is in the database `home`. Not asked of one that starts or ends a transaction. */
export function mayChangeHome({ type, text, database }: RanStatement, home: string): boolean {
  if (CHANGES_NOTHING.has(type)) return false
  if (droppable(type, text) && (type === StatementType.SELECT || QUERY_WORDS.has(firstWord(text ?? '')))) return false
  // What it prepares was written in another statement, which may have named any database.
  if (type === StatementType.EXECUTE || text === undefined) return true
  if (sameName(database, home)) return true
  // A quote in a name is written twice in SQL.
  return [home, home.replaceAll('"', '""')].some((name) => text.toLowerCase().includes(name.toLowerCase()))
}

/** The database that a statement copies all of, and the one it copies it to; undefined for any other statement. */
export function databaseCopy(text: string | undefined): { from: string; to: string } | undefined {
  if (text === undefined) return undefined
  const { tokens } = scanSql(text)
  // Not with (SCHEMA) after it, which copies no rows.
  if (tokens.length !== 6 || tokens.slice(0, 3).join(' ') !== 'copy from database' || tokens[4] !== 'to') return undefined
  return { from: unquotedName(tokens[3]), to: unquotedName(tokens[5]) }
}

/** What is known of one database in memory, `home`. */
class HomeSaved {
  private changes = 0
  /** How many changes there had been when the copy in a file was begun. */
  private savedAt = -1
  /** The connections that may have changed it in a transaction of theirs, which counts again as that is committed. */
  private readonly changed = new WeakSet<DuckDBConnection>()

  /** The connections whose search path was set, by which a name alone may be one of a table in it from any database. */
  private readonly reaching = new WeakSet<DuckDBConnection>()

  constructor(readonly home: string) {}

  /** Whether a file has all that is in it. */
  get saved(): boolean {
    return this.savedAt === this.changes
  }

  /** To be called before a statement runs. What it returns is to be given to `copied`. */
  mark(): number {
    return this.changes
  }

  /** Notes a statement that has run, or, where `whole` is false, failed or was stopped part-way. */
  ran(connection: DuckDBConnection, statement: RanStatement, whole: boolean): void {
    const { type, text = '' } = statement
    if (type === StatementType.SET && /search_path/i.test(text)) this.reaching.add(connection)
    if (type === StatementType.TRANSACTION) {
      // What it changed before a transaction of its own begins was committed, and counted, as it was made.
      if (whole && ['begin', 'start'].includes(firstWord(text))) this.changed.delete(connection)
      // Others see what it changed, and a copy has it, only from the commit on.
      else if (this.changed.delete(connection)) this.changes++
    } else if (mayChangeHome(this.reaching.has(connection) ? { ...statement, database: this.home } : statement, this.home)) {
      this.changed.add(connection)
      this.changes++
    }
  }

  /** Notes that all of it was copied to a file, by a statement begun at `mark`. What changed since is not in the file. */
  copied(mark: number): void {
    this.savedAt = mark
  }
}

/** The same of every database in memory, by its name. */
export class MemorySaved {
  private readonly databases = new Map<string, HomeSaved>()

  /**
   * Has these databases watched from here on. To be told of one before anything is made in it, or a transaction that
   * changed it and is committed only after a copy would go unnoticed. One that is detached goes on being watched: it
   * is little to keep, and another attached under its name is as unsaved as the first change in it says.
   */
  watch(names: string[]): void {
    for (const name of names) {
      if (!this.databases.has(foldName(name))) this.databases.set(foldName(name), new HomeSaved(name))
    }
  }

  /** Whether a file has all that is in the database. */
  saved(name: string): boolean {
    return this.databases.get(foldName(name))?.saved ?? false
  }

  /** To be called before a statement that copies the database runs. What it returns is to be given to `copied`. */
  mark(name: string): number {
    return this.databases.get(foldName(name))?.mark() ?? 0
  }

  /** Notes a statement that has run, as `HomeSaved` does. One that copied all of the database `copied` left that as it was. */
  ran(connection: DuckDBConnection, statement: RanStatement, whole: boolean, copied?: string): void {
    for (const database of this.databases.values()) {
      if (copied === undefined || !sameName(database.home, copied)) database.ran(connection, statement, whole)
    }
  }

  /** Notes that all of the database was copied to a file, by a statement begun at `mark`. */
  copied(name: string, mark: number): void {
    this.databases.get(foldName(name))?.copied(mark)
  }
}
