/**
 * More of the hints of sqlServerHints.ts: for the statements, and the parts of one, that SQL Server has and DuckDB does not,
 * or has in other words. As there, each is only given where both the error and the script are what the habit makes.
 */
import { scanSql } from '../shared/tokens'
import { isName, ofStatement } from './hintTokens'
import type { At } from './hintTokens'
import { aliasHint } from './targetAgain'

export const STORED_PROCEDURES =
  'DuckDB has no stored procedures. A query with parameters can be kept as a macro: CREATE MACRO name(a, b) AS TABLE SELECT ...'

const words = (list: string): Set<string> => new Set(list.split(' '))
const isSyntaxError = (error: string): boolean => error.startsWith('Parser Error: syntax error at or near "')

/** Where the name of a table that starts the tokens is over, with those of its schema and database. */
function pastName(tokens: string[]): number {
  let index = 1
  while (tokens[index] === '.' && isName(tokens[index + 1])) index += 2
  return index
}

/** The settings that the scripts of SQL Server set and that say nothing about what a script gives. */
const LEFT_OUT = words('nocount ansi_nulls ansi_padding ansi_warnings ansi_null_dflt_on quoted_identifier xact_abort arithabort concat_null_yields_null numeric_roundabort identity_insert')

/** Whether the tokens after a SET are of a setting that only SQL Server has. */
export const setsForSqlServer = ([name]: string[]): boolean => LEFT_OUT.has(name)

function setOption({ error, before, after }: At): string | null {
  if (!isSyntaxError(error)) return null
  const statement = ofStatement(before)
  if (statement[0] !== 'set') return null
  if (statement.length === 2 && statement[1] === 'transaction' && after[0] === 'isolation') {
    return 'DuckDB has no isolation levels: leave this out. A transaction sees the data as it was when it began, whatever others change meanwhile.'
  }
  const option = statement[1]
  if (statement.length !== 2 || !LEFT_OUT.has(option)) return null
  const next = option === 'identity_insert' ? isName(after[0]) : after[0] === 'on' || after[0] === 'off' || after[0] === ','
  return next ? `DuckDB has no SET ${option.toUpperCase()}, and needs none: leave it out.` : null
}

const TABLE_HINTS = words('nolock readuncommitted readcommitted repeatableread serializable snapshot holdlock updlock xlock rowlock paglock tablock tablockx readpast nowait')

function tableHint({ error, sql, at, before, after }: At): string | null {
  // DuckDB is at the WITH, or after INSERT INTO at its bracket; or takes `orders (nolock)` for a function.
  const isFunction = /^Catalog Error: Table Function with name /.test(error)
  if (!isFunction && !isSyntaxError(error)) return null
  const tokens = before.at(-1) === 'with' && !isFunction ? ['with', ...after] : after
  const open = isFunction ? pastName(tokens) : 1
  if ((!isFunction && tokens[0] !== 'with') || tokens[open] !== '(') return null
  const close = tokens.indexOf(')', open)
  const hints = tokens.slice(open + 1, close === -1 ? open + 1 : close).filter((token) => token !== ',')
  if (hints.length === 0 || !hints.every((hint) => TABLE_HINTS.has(hint))) return null
  const from = /\([^()]*\)/.exec(sql.slice(at))?.[0].toUpperCase() ?? ''
  const reads = hints.every((hint) => hint === 'nolock' || hint === 'readuncommitted')
  return `DuckDB has no ${isFunction ? '' : 'WITH '}${from}, and needs none: leave it out.${reads ? ' Reading never waits for a change that is under way.' : ''}`
}

function identity({ error, before }: At): string | null {
  if (!/^Parser Error: syntax error at or near "identity"/i.test(error)) return null
  const statement = ofStatement(before)
  // Behind the type of a column, and not where the name of one stands.
  if ((statement[0] !== 'create' && statement[0] !== 'alter') || !statement.includes('table') || ['(', ',', '.', 'table'].includes(statement.at(-1)!)) return null
  return "DuckDB has no IDENTITY: run CREATE SEQUENCE ids first, and write DEFAULT nextval('ids') where IDENTITY stands."
}

/** Whether what comes next begins a statement, as far as DuckDB has read. */
const begins = (before: string[]): boolean => ofStatement(before).length === 0

function controlFlow({ error, before, after }: At): string | null {
  if (!isSyntaxError(error)) return null
  if (after[0] === 'try' && ofStatement(before).join() === 'begin') return 'DuckDB has no TRY and CATCH: a script stops at its first error.'
  if (!begins(before) || after[1] === undefined) return null
  if (after[0] === 'if') {
    return 'DuckDB has no IF for statements: a script runs all of them, one after the other. DROP TABLE IF EXISTS and CREATE TABLE IF NOT EXISTS do without it.'
  }
  if (after[0] === 'while') return 'DuckDB has no WHILE: a script runs each of its statements once.'
  if (after[0] === 'print') return 'DuckDB has no PRINT: write SELECT in its place, which shows the value in Results.'
  if (after[0] === 'bulk' && after[1] === 'insert') {
    return "DuckDB has no BULK INSERT: write COPY name FROM 'file.csv', or INSERT INTO name SELECT * FROM read_csv('file.csv')."
  }
  return null
}

/** What the name after an INSERT or a DELETE is not. */
const NO_TABLE = words('top bulk into from or overwrite values select default with set where using returning')

function leftOutWord({ error, sql, at, before, after }: At): string | null {
  const statement = ofStatement(before)
  if (!isSyntaxError(error) || statement.length !== 1 || !isName(after[0]) || NO_TABLE.has(after[0])) return null
  const past = pastName(after)
  const next = after[past]
  const starts: number[] = []
  scanSql(sql.slice(at), starts)
  const name = sql.slice(at, at + starts[past - 1] + after[past - 1].length)
  if (statement[0] === 'insert' && (next === '(' || next === 'values' || next === 'select' || next === 'default')) {
    return `DuckDB needs INTO after INSERT: INSERT INTO ${name} ...`
  }
  if (statement[0] !== 'delete' || !(next === undefined || next === ';' || next === 'where')) return null
  return `DuckDB needs FROM after DELETE: DELETE FROM ${name}${next === 'where' ? ' WHERE ...' : ''}`
}

function output({ error, before, after }: At): string | null {
  if (!isSyntaxError(error)) return null
  // DuckDB takes the word for another name of the table where it can.
  const tokens = before.at(-1) === 'output' ? after : after[0] === 'output' ? after.slice(1) : []
  const statement = ofStatement(before)[0]
  if (!['insert', 'update', 'delete', 'merge', 'with'].includes(statement) || !['inserted', 'deleted'].includes(tokens[0]) || tokens[1] !== '.') return null
  const old = statement === 'update' && tokens.some((token, index) => token === 'deleted' && tokens[index + 1] === '.')
  return (
    `DuckDB has no OUTPUT: end the statement with RETURNING and the columns, without ${tokens[0]}. before their names.` +
    (old ? ' Those of an UPDATE have the values they were given, and not those before.' : '')
  )
}

function create({ error, before, after }: At): string | null {
  if (!isSyntaxError(error)) return null
  const statement = ofStatement(before)
  if (statement[0] !== 'create') return null
  const procedure = (token: string): boolean => token === 'procedure' || token === 'proc'
  if (statement.length === 1 && procedure(after[0])) return STORED_PROCEDURES
  if (statement.join(' ') === 'create or' && after[0] === 'alter') {
    if (procedure(after[1])) return STORED_PROCEDURES
    return after[1] === 'view' ? 'DuckDB has no CREATE OR ALTER: write CREATE OR REPLACE VIEW.' : null
  }
  if (after[0] === '@' && statement.at(-1) === '(' && ['function', 'or'].includes(statement[1])) {
    return 'DuckDB keeps an expression as a macro, with no @ or types for what it is given: CREATE MACRO name(a, b) AS a + b.'
  }
  return null
}

function indexKind({ error, before, after }: At): string | null {
  if (!isSyntaxError(error)) return null
  const statement = ofStatement(before)
  const word = after[0]
  const made = statement[0] === 'create' || statement[0] === 'alter'
  if (!made) return null
  if ((word === 'clustered' || word === 'nonclustered') && ['create', 'unique', 'key'].includes(statement.at(-1)!)) {
    return `DuckDB has no ${word.toUpperCase()}: leave it out, as it has one kind of index.`
  }
  return word === 'include' && after[1] === '(' && statement.includes('index') && statement.at(-1) === ')'
    ? 'DuckDB has no INCLUDE for an index: leave it out.'
    : null
}

function alterColumn({ error, sql, at, before, after }: At): string | null {
  if (!isSyntaxError(error) || !isName(after[0])) return null
  const statement = ofStatement(before)
  if (statement[0] !== 'alter' || statement[1] !== 'table' || statement.at(-3) !== 'alter' || statement.at(-2) !== 'column') return null
  const starts: number[] = []
  scanSql(sql.slice(0, at), starts)
  const column = sql.slice(starts.at(-1), at).slice(0, statement.at(-1)!.length)
  // SET, DROP and TYPE are DuckDB's own, and another thing is wrong there.
  if (!isName(column) || ['set', 'drop', 'type', 'add', 'reset'].includes(after[0])) return null
  const placed: number[] = []
  scanSql(sql.slice(at), placed)
  const end = after.findIndex((token) => token === ';' || token === 'not' || token === 'null')
  const type = sql.slice(at, end === -1 ? undefined : at + placed[end]).trim()
  const notNull = after[end] === 'not' && after[end + 1] === 'null'
  return (
    `DuckDB has TYPE before the new type: ALTER COLUMN ${column} TYPE ${type}.` +
    (notNull ? ` NOT NULL is another ALTER TABLE, with ALTER COLUMN ${column} SET NOT NULL.` : '')
  )
}

function forJson({ error, after }: At): string | null {
  if (!/^Parser Error: syntax error at or near "for"/i.test(error)) return null
  if (after[1] === 'json') return 'DuckDB has no FOR JSON: SELECT to_json(q) FROM (SELECT ...) q gives each row as JSON, and json_group_array(to_json(q)) all of them together.'
  return after[1] === 'xml' ? "DuckDB has no FOR XML. To join the texts of several rows, use string_agg(text, ',')." : null
}

function updateAlias({ error, sql, before, after }: At): string | null {
  const statement = ofStatement(before)
  const unknown = statement.at(-1) === 'update' && /^Catalog Error: Table with name [^\n]* does not exist!/.test(error)
  const extra = isSyntaxError(error) && statement[0] === 'delete' && (statement.length === 1 || after[0] === 'from')
  if (!unknown && !extra) return null
  const starts: number[] = []
  scanSql(sql, starts)
  return aliasHint(sql.slice(starts[before.length - statement.length]))
}

/** What gives what a global variable of SQL Server does. */
const GLOBALS: Record<string, string> = {
  rowcount: 'Messages has how many rows each statement changed or gave.',
  identity: 'end the INSERT with RETURNING and the name of the column.',
  version: 'use version().'
}

function globalVariable({ error, after }: At): string | null {
  if (!/^Catalog Error: Scalar Function with name @@ does not exist!/.test(error) || after[0] !== '@' || after[1] !== '@') return null
  return Object.hasOwn(GLOBALS, after[2] ?? '') ? `DuckDB has no @@${after[2].toUpperCase()}: ${GLOBALS[after[2]]}` : null
}

const NUMBERS = /^(?:U?(?:TINY|SMALL|BIG|HUGE)INT|U?INTEGER)$/

function format({ error, after }: At): string | null {
  const [, type, decimal] = /^Binder Error: No function matches the given name and argument types 'format\(((DECIMAL\(\d+,\d+\)|DOUBLE|FLOAT)|[A-Z ]+), STRING_LITERAL(?:, STRING_LITERAL)?\)'/.exec(error) ?? []
  if (type === undefined || after[0] !== 'format' || after[1] !== '(') return null
  if (type === 'DATE' || type.startsWith('TIMESTAMP')) return "DuckDB's format is for numbers and text: use strftime(value, '%d/%m/%Y') to write a date in a form of its own."
  if (decimal === undefined && !NUMBERS.test(type)) return null
  return `DuckDB's format has another way to say the form, and has it first: format('${decimal === undefined ? '{:,}' : '{:,.2f}'}', value).`
}

export const STATEMENT_HINTS = [
  setOption,
  tableHint,
  identity,
  controlFlow,
  updateAlias,
  leftOutWord,
  output,
  create,
  indexKind,
  alterColumn,
  forJson,
  globalVariable,
  format
]

/** The types of SQL Server that DuckDB does not have, and what holds the same. */
const TYPES: Record<string, string> = {
  datetime2: 'TIMESTAMP',
  smalldatetime: 'TIMESTAMP',
  datetimeoffset: 'TIMESTAMPTZ',
  money: 'DECIMAL(19, 4)',
  smallmoney: 'DECIMAL(10, 4)',
  uniqueidentifier: 'UUID',
  ntext: 'VARCHAR',
  xml: 'VARCHAR',
  image: 'BLOB'
}

/** Where what the views of the schema sys list is. */
const LISTS: Record<string, string> = {
  tables: 'information_schema.tables, or SHOW ALL TABLES',
  objects: 'information_schema.tables, or SHOW ALL TABLES',
  views: 'information_schema.tables, or SHOW ALL TABLES',
  columns: 'information_schema.columns',
  all_columns: 'information_schema.columns',
  schemas: 'information_schema.schemata',
  databases: 'duckdb_databases()',
  indexes: 'duckdb_indexes()',
  sequences: 'duckdb_sequences()'
}

/** The hint for one of these errors that says by itself what is wrong, `sql` being the text it is somewhere in. */
export function hintOfWords(error: string, sql: string): string | null {
  const type = /^Catalog Error: Type with name (\w+) does not exist!/.exec(error)?.[1].toLowerCase()
  if (type !== undefined && Object.hasOwn(TYPES, type)) return `DuckDB has no type ${type}: use ${TYPES[type]}.`
  const sized = /^Binder Error: Type "((?:var)?binary)" does not take any type parameters/i.exec(error)?.[1]
  if (sized !== undefined) return `DuckDB has no length for ${sized}: leave it out.`
  if (error.startsWith('Parser Error: Expected a constant as type modifier')) {
    const long = /(?<![\w$.@#])(n?varchar|varbinary)\s*\(\s*max\s*\)/i.exec(sql)?.[1]
    return long === undefined ? null : `DuckDB has no (max): leave it out, as ${long.toUpperCase()} alone has no limit to its length.`
  }
  if (error.startsWith('Parser Error: Unknown ordered aggregate "string_agg"')) {
    return "DuckDB has the order of string_agg in its brackets, with no WITHIN GROUP: string_agg(text, ',' ORDER BY text)."
  }
  if (error.startsWith('Parser Error: Qualified column names in UPDATE .. SET not supported')) {
    return 'in SET, write the name of the column alone, without its table or an alias before it: SET city = ..., and not SET o.city = ...'
  }
  const view = /^Catalog Error: Table with name "sys\.([^"\n]*)" does not exist because schema "sys" does not exist\./i.exec(error)?.[1].toLowerCase()
  if (view !== undefined) return Object.hasOwn(LISTS, view) ? `DuckDB has no schema sys: use ${LISTS[view]}.` : null
  if (!/^Binder Error: Ambiguous reference to table "[^\n]*" \(duplicate alias /.test(error)) return null
  return aliasHint(sql)
}
