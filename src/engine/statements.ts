/** What kind of statement one is, and what running it may change, told from DuckDB's type for it and its text. */
import { DuckDBTypeId, ResultReturnType, StatementType } from '@duckdb/node-api'
import type { DuckDBResult } from '@duckdb/node-api'
import { sameName } from '../shared/names'
import { firstWord, leadingWords, splitStatements } from '../shared/plans'
import { scanSql } from '../shared/tokens'
import { attachOptions, attachedName } from './attachOptions'

/**
 * The statements that change data and can hand rows back of it, with RETURNING.
 * An EXECUTE is among them because it may be of one: DuckDB does not say of which.
 */
export const CHANGING = new Set<StatementType>([
  StatementType.INSERT,
  StatementType.UPDATE,
  StatementType.DELETE,
  StatementType.MERGE_INTO,
  StatementType.EXECUTE
])

/** The words a query that changes data has in it, as `WITH added AS (INSERT INTO t ... RETURNING *) SELECT * FROM added` does. */
const CHANGING_WORDS = new Set(['insert', 'update', 'delete', 'merge', 'truncate'])

/**
 * Whether what is left of a statement's result can be thrown away unread. Not so where the statement may
 * change data: DuckDB takes back what a query changes when its result is closed before its last row is read.
 * Where the text is not known, or the statement is of another kind than a query, it may. A query does so only in
 * a WITH, where the word comes first in its brackets or after a WITH of its own; elsewhere it is a name.
 */
export function droppable(type: StatementType, text: string | undefined): boolean {
  // MULTI is a statement with a PIVOT in it that has no IN list.
  if (type !== StatementType.SELECT && type !== StatementType.MULTI) return false
  if (text === undefined) return false
  const { tokens } = scanSql(text)
  return !tokens.some((token, index) => CHANGING_WORDS.has(token) && (tokens[index - 1] === '(' || tokens[index - 1] === ')'))
}

/** Whether a query takes the next number of a sequence, as far as its own text says. */
export function takesFromSequence(text: string): boolean {
  if (!/nextval/i.test(text)) return false
  const { tokens } = scanSql(text)
  return tokens.some((token, index) => token === 'nextval' && tokens[index + 1] === '(')
}

/**
 * Whether a result that DuckDB says is of changed rows has a query's own rows. It says so of a query whose
 * first changing WITH has no RETURNING, as `WITH gone AS (DELETE FROM t) SELECT x FROM sales`, and of an EXECUTE
 * of one. What it changed is not counted then: the rows are the query's, all of them there, and the change is made.
 * An EXECUTE is told by its columns, as DuckDB does not say of what it is: a count is one BIGINT called Count.
 */
export function queryThatChanged(type: StatementType, result: DuckDBResult): boolean {
  if (result.returnType !== ResultReturnType.CHANGED_ROWS) return false
  if (type === StatementType.SELECT) return true
  if (type !== StatementType.EXECUTE) return false
  return !(result.columnCount === 1 && result.columnName(0) === 'Count' && result.columnTypeId(0) === DuckDBTypeId.BIGINT)
}

/**
 * Whether a statement of a query window's own may put another database under `database`, the name of the one
 * the window is in, and leave the window in it. Only an ATTACH OR REPLACE of that name can: an ATTACH of a name
 * that is taken fails, or does nothing IF NOT EXISTS, and DuckDB will not DETACH a connection's own database.
 * A USE or a SET of the schema or search path to another name is taken for the window's choice whatever is
 * said here, and to the same name changes nothing. Where the statement's text, or the name it attaches under,
 * is not known, it may.
 */
export function mayReplace(type: StatementType, text: string | undefined, database: string): boolean {
  if (type !== StatementType.ATTACH) return false
  if (text === undefined) return true
  const found = attachOptions(text)
  if (!found?.replace) return false
  const name = found.alias ?? (found.path === undefined ? undefined : attachedName(found.path))
  return name === undefined || sameName(name, database)
}

/**
 * The statements that cannot make, replace or drop a temporary macro. Any other may, an EXECUTE
 * or an EXPLAIN ANALYZE of one say, and a ROLLBACK takes back one made in its transaction.
 */
const KEEPS_TEMPORARY_MACROS = new Set<StatementType>([
  StatementType.SELECT,
  StatementType.INSERT,
  StatementType.UPDATE,
  StatementType.DELETE,
  StatementType.MERGE_INTO,
  StatementType.COPY,
  StatementType.SET,
  StatementType.VARIABLE_SET,
  StatementType.ANALYZE,
  StatementType.VACUUM,
  StatementType.PREPARE,
  StatementType.ATTACH,
  StatementType.DETACH
])

/** The words that may come between CREATE, DROP or ALTER and the kind of object it is of. */
const BEFORE_KIND = new Set(['create', 'drop', 'alter', 'or', 'replace', 'temp', 'temporary', 'unique', 'persistent'])

/**
 * The kinds of object a CREATE, DROP or ALTER of which cannot make, replace or drop a macro. A CREATE
 * SCHEMA makes an empty one. Not a DROP SCHEMA ... CASCADE, which drops the macros in it: DuckDB makes
 * no schema in the temporary catalog but its main, which cannot be dropped, but that may change.
 */
const NOT_MACROS: Partial<Record<StatementType, Set<string>>> = {
  [StatementType.CREATE]: new Set(['table', 'view', 'sequence', 'index', 'type', 'secret', 'schema']),
  [StatementType.DROP]: new Set(['table', 'view', 'sequence', 'index', 'type', 'secret']),
  [StatementType.ALTER]: new Set(['table', 'view', 'sequence'])
}

/**
 * Whether a statement may make, replace or drop a temporary macro, or take one back. A CREATE TABLE
 * has the same type as a CREATE MACRO, so for a CREATE, a DROP or an ALTER its text says which kind
 * of object it is of; a BEGIN only starts a transaction, and an EXPLAIN runs nothing unless it is an
 * EXPLAIN ANALYZE. Where the text is not known, or does not read as one of those, it may.
 */
export function mayChangeTemporaryMacros(type: StatementType, text: string | undefined): boolean {
  if (KEEPS_TEMPORARY_MACROS.has(type)) return false
  if (text === undefined) return true
  const words = leadingWords(text, 6)
  const kinds = NOT_MACROS[type]
  if (kinds !== undefined) {
    const kind = words.find((word) => !BEFORE_KIND.has(word))
    return kind === undefined || !kinds.has(kind)
  }
  if (type === StatementType.TRANSACTION) return words[0] !== 'begin' && words[0] !== 'start'
  if (type === StatementType.EXPLAIN) return /analy[sz]e/i.test(text)
  return true
}

/**
 * Whether a statement may change the profiling settings of its connection: a SET or RESET of one, a
 * PRAGMA such as enable_profiling, which DuckDB calls a SET, or the same called with CALL. DuckDB will
 * not prepare any of those, so an EXECUTE cannot be one; and none of them can be set for every connection.
 */
export function mayChangeProfiling(type: StatementType, text: string | undefined): boolean {
  const kind = type === StatementType.SET || type === StatementType.PRAGMA || type === StatementType.CALL
  return kind && (text === undefined || /profil/i.test(text))
}

/**
 * The error a statement of the script failed with, as the user's own statement would give it.
 * Each is run as a prepared statement, and DuckDB names the EXECUTE of it, and not the statement,
 * when it refuses to write to a database attached read-only. Any other error is left as it is.
 */
export function asStatementError(error: unknown, type: StatementType): unknown {
  if (type === StatementType.EXECUTE || !(error instanceof Error)) return error
  const wording = /^([A-Za-z ]*Error: Cannot execute statement of type )"EXECUTE"(?= on database ")/
  if (!wording.test(error.message)) return error
  return new Error(error.message.replace(wording, `$1"${StatementType[type]}"`))
}

/** Words that start a statement that ends a transaction, and does nothing else. */
const TRANSACTION_ENDS = new Set(['commit', 'rollback', 'abort', 'end'])

/** Words that start a statement that commits a transaction. */
export const TRANSACTION_COMMITS = new Set(['commit', 'end'])

/** Whether a script has statements, and each of them ends a transaction. */
export function endsTransactionOnly(batches: { sql: string }[]): boolean {
  const statements = batches.flatMap((batch) => splitStatements(batch.sql))
  return statements.length > 0 && statements.every((statement) => TRANSACTION_ENDS.has(firstWord(statement)))
}
