/**
 * Hints for the T-SQL that people coming from SQL Server type from habit and DuckDB does not know. Its own error then
 * says little, or names another function. The list is short on purpose, and a hint is only given where both the error
 * and the script at the error's place are what that habit makes: a wrong hint is worse than none.
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { constants, gunzipSync, zstdDecompressSync } from 'node:zlib'
import { NO_EXCEL, withoutExcel } from '../shared/hints'
import { LINE_BLANKS, scanSql } from '../shared/tokens'
import { argumentCount, isName, ofStatement } from './hintTokens'
import type { At } from './hintTokens'
import { STATEMENT_HINTS, STORED_PROCEDURES, hintOfWords } from './sqlServerStatements'
import { variable } from './variableHints'

/** The words of a SELECT that TOP comes after. */
const BEFORE_TOP = new Set(['select', 'distinct', 'all'])
/** What text is compared with or put in, by the last character of the operator, or the word. */
const BEFORE_VALUE = new Set(['=', '<', '>', '|', 'like', 'ilike', 'then', 'else'])
const NUMBER = /^\d+$/
/** A name as SQL Server has it in brackets: words, and not a list or an index. */
const BRACKETED = /^[\p{L}_#@][\p{L}\p{N}_$#@.-]*(?: +[\p{L}\p{N}_$#@.-]+)*$/u

/** A name of one word, as part of a pattern. */
const WORD = '[\\p{L}_][\\p{L}\\p{N}_$#@]*'
/** How much of the script in front of an error, or after it, is looked through for what stands right beside it. */
const NEAR = 300

/** What a list or a query in brackets has in it, and a name hardly ever. */
const NO_NAME = /^(?:select|distinct|not) |^case when | (?:for|as|from|where|and|or|is|in|like) | (?:asc|desc)$/i

const SET_OPERATORS = new Set(['union', 'except', 'intersect'])

/**
 * What is around the SELECT that the TOP at `from` belongs to, going from there one way through the tokens: the word that
 * joins it to another query, and whether it is in brackets of its own. A LIMIT behind the last of the queries that a UNION
 * joins is of all of them together.
 */
function around(tokens: string[], from: number, step: 1 | -1): { joined?: string; bracketed: boolean } {
  const [open, close] = step === 1 ? ['(', ')'] : [')', '(']
  let depth = 0
  for (let index = from; index >= 0 && index < tokens.length && tokens[index] !== ';'; index += step) {
    if (tokens[index] === open) depth++
    else if (tokens[index] === close && --depth < 0) return { bracketed: true }
    else if (depth === 0 && SET_OPERATORS.has(tokens[index])) return { joined: tokens[index].toUpperCase(), bracketed: false }
  }
  return { bracketed: false }
}

/** The LIMIT for the TOP at `at`, whose number is at `index` of the tokens; null for WITH TIES, for which there is none. */
function limit(tokens: string[], at: number, index: number): string | null {
  const past = index + (tokens[index + 1] === ')' ? 2 : 1)
  const [next, following] = tokens.slice(past)
  if (next === 'with' && following === 'ties') return null
  const count = `LIMIT ${tokens[index]}${next === 'percent' ? '%' : ''}`
  const before = around(tokens, at - 1, -1)
  const after = around(tokens, past, 1)
  const joined = after.joined ?? before.joined
  if (joined) {
    return `DuckDB has no TOP: put ${count} at the end of this SELECT, and brackets around the two, as in (SELECT ... ${count}). At the end of the query it would count for all of the ${joined}.`
  }
  if (before.bracketed && after.bracketed) return `DuckDB has no TOP: put ${count} at the end of this SELECT, before the bracket that closes it.`
  return `DuckDB has no TOP: put ${count} at the end of the query.`
}

function top({ error, before, after }: At): string | null {
  const unknown = /^Catalog Error: Scalar Function with name top does not exist!/i.test(error)
  if (!unknown && !error.startsWith('Parser Error: ')) return null
  const tokens = [...before, ...after]
  // DuckDB is at the number, or takes TOP (10) for a function: it is then at that, or at what comes next but one.
  const from = before.length
  for (let index = from; index >= Math.max(1, from - 5); index--) {
    if (tokens[index] !== 'top' || !BEFORE_TOP.has(tokens[index - 1])) continue
    const number = tokens[index + 1] === '(' ? index + 2 : index + 1
    if (!NUMBER.test(tokens[number] ?? '')) return null
    // With no brackets it is the number itself that DuckDB does not take.
    if (number === index + 1 ? from !== number : tokens[number + 1] !== ')') return null
    return limit(tokens, index, number)
  }
  return null
}

function brackets({ error, sql, at }: At): string | null {
  if (!error.startsWith('Parser Error: syntax error')) return null
  const line = sql.slice(0, at + 1).split(/[\r\n]/).at(-1)!
  const found = line.lastIndexOf('[')
  if (found === -1 || line.includes(']', found)) return null
  const open = at + 1 - line.length + found
  const name = /^[^\]\r\n]*(?=\])/.exec(sql.slice(open + 1))?.[0]
  if (name === undefined || !BRACKETED.test(name) || scanSql(sql.slice(0, open)).open) return null
  if (NO_NAME.test(name)) return null
  if (open === at) return `DuckDB has names in double quotes and not in brackets: "${name}".`
  // Inside the brackets DuckDB was reading a list, which two words in a row end: a name, or a comma was left out.
  if (!name.includes(' ')) return null
  return `DuckDB takes [${name}] for a list, which has commas. If it is a name, write it in double quotes: "${name}".`
}

function getDate({ error, after }: At): string | null {
  if (!/^Catalog Error: Scalar Function with name getdate does not exist!/i.test(error)) return null
  return after[0] === 'getdate' && after[1] === '(' ? 'DuckDB has no GETDATE: use now(), or current_date for the date alone.' : null
}

function isNull({ error, after }: At): string | null {
  if (!/^Catalog Error: Scalar Function with name isnull does not exist!/i.test(error)) return null
  if (after[0] !== 'isnull' || after[1] !== '(') return null
  // With one argument, as other databases have it, it is a test and gives no other value.
  let depth = 0
  for (const token of after.slice(1)) {
    if (token === '(' || token === '[' || token === '{') depth++
    else if (token === ')' || token === ']' || token === '}') depth--
    else if (token === ',' && depth === 1) return 'DuckDB has no ISNULL: use coalesce(value, replacement).'
    if (depth === 0) return null
  }
  return null
}

function plus({ error, after }: At): string | null {
  const types = /^Binder Error: (?:No function matches the given name and argument types '|Could not choose a best candidate function for the function call ")\+\((\w+), (\w+)\)/.exec(error)
  const text = new Set(['VARCHAR', 'STRING_LITERAL'])
  // Of text and a number, it may be the number that is meant to be added.
  if (!types || after[0] !== '+' || !text.has(types[1]) || !text.has(types[2])) return null
  return 'DuckDB joins text with || and not with +.'
}

function declare({ error, sql, at }: At): string | null {
  if (!/^Parser Error: syntax error at or near "declare"/i.test(error)) return null
  const [, name, type] = /^declare\s+@(\w+)\s+(?:as\s+)?(\w+)/i.exec(sql.slice(at)) ?? []
  if (name === undefined || type.toLowerCase() === 'table') return null
  return `DuckDB has no DECLARE: write SET VARIABLE ${name} = ..., and getvariable('${name}') where its value is used.`
}

function tran({ error, before }: At): string | null {
  if (!/^Parser Error: syntax error at or near "tran"/i.test(error)) return null
  const word = before.at(-1)?.toUpperCase()
  if (word !== 'BEGIN' && word !== 'COMMIT' && word !== 'ROLLBACK') return null
  return `DuckDB has no TRAN: write ${word} TRANSACTION, or just ${word}.`
}

function doubleQuotes({ error, sql, at, before }: At): string | null {
  const unknown = /^Binder Error: Referenced column "[^\n]*" (not found in FROM clause|was not found because the FROM clause is missing)/.exec(error)
  const name = /^"((?:[^"\r\n]|"")+)"/.exec(sql.slice(at))?.[1]
  if (!unknown || name === undefined) return null
  // In a list of values, what is in front of the list says what it is.
  let index = before.length - 1
  while (before[index] === ',' || /^["']/.test(before[index] ?? '')) index--
  const inList = before[index] === '(' && before[index - 1] === 'in'
  if (!unknown[1].startsWith('was') && !inList && !BEFORE_VALUE.has(before.at(-1) ?? '')) return null
  const text = name.replaceAll('""', '"').replaceAll("'", "''")
  return `DuckDB takes "${name}" for the name of a column. If it is text, write it in single quotes: '${text}'.`
}

const NOW = 'use now(), or current_date for the date alone.'
const UTC = "use now() AT TIME ZONE 'UTC'."

const CONVERT: Record<number, string> = {
  2: 'use CAST(value AS type).',
  3: "use CAST(value AS type), or strftime(value, '%d/%m/%Y') to write a date in a form of its own."
}

/** What to use for a function DuckDB does not have, by its name and how many arguments it has where that matters. */
const FUNCTIONS: Record<string, string | Record<number, string>> = {
  convert: CONVERT,
  try_convert: { 2: 'use TRY_CAST(value AS type).' },
  iif: { 3: 'use if(condition, value, other).' },
  charindex: {
    2: 'use instr(text, search), with what is looked for last.',
    3: 'use instr(text, search), with what is looked for last. It always looks from the start of the text.'
  },
  dateadd: { 3: 'add an interval, as in date + INTERVAL 7 DAY.' },
  eomonth: { 1: 'use last_day(date).' },
  replicate: { 2: 'use repeat(text, count).' },
  newid: { 0: 'use uuid().' },
  sysdatetime: { 0: NOW },
  sysdatetimeoffset: { 0: 'use now().' },
  getutcdate: { 0: UTC },
  sysutcdatetime: { 0: UTC },
  stuff: { 4: 'use left(text, start - 1) || new || substr(text, start + length).' },
  datefromparts: { 3: 'use make_date(year, month, day).' },
  patindex: { 2: 'use instr(text, search), which takes no wildcards. regexp_matches(text, pattern) says whether a pattern is found.' },
  datalength: { 1: 'use strlen(text), which counts the bytes of a text in UTF-8.' },
  isnumeric: { 1: 'use TRY_CAST(text AS DOUBLE) IS NOT NULL.' },
  isdate: { 1: 'use TRY_CAST(text AS TIMESTAMP) IS NOT NULL.' },
  choose: 'use a list and a number from 1 on: [first, second][index].',
  str: 'use CAST(value AS VARCHAR).',
  square: { 1: 'use pow(value, 2).' },
  space: { 1: "use repeat(' ', count)." },
  rand: { 0: 'use random(), which gives every row a number of its own.' },
  atn2: { 2: 'use atan2(y, x).' },
  db_name: { 0: 'use current_database().' },
  newsequentialid: { 0: 'use uuidv7().' },
  scope_identity: { 0: 'end the INSERT with RETURNING and the name of the column.' },
  json_query: { 2: 'use json_extract(json, path).' }
}

function noFunction({ error, sql, at, before, after }: At): string | null {
  const [, name] = /^Catalog Error: Scalar Function with name (\w+) does not exist!/.exec(error) ?? []
  const called = name?.toLowerCase()
  if (called !== undefined && after[0] === called && after[1] === '(' && Object.hasOwn(FUNCTIONS, called)) {
    const hints = FUNCTIONS[called]
    const hint = typeof hints === 'string' ? hints : hints[argumentCount(after) ?? -1]
    return hint === undefined ? null : `DuckDB has no ${called.toUpperCase()}: ${hint}`
  }
  // The length of a type, as in CONVERT(varchar(10), id), has the parser stop at the comma after it.
  if (!error.startsWith('Parser Error: syntax error') || after[0] !== ',' || before.at(-1) !== ')') return null
  const type = /(?<![\w$.@#])(try_)?convert\s*\(\s*\w+\s*\(\s*(?:\d+|max)\s*(?:,\s*\d+\s*)?\)\s*$/i.exec(sql.slice(Math.max(0, at - NEAR), at))
  if (!type) return null
  if (type[1]) return 'DuckDB has no TRY_CONVERT: use TRY_CAST(value AS type).'
  // The type is one argument, and the comma DuckDB stopped at begins those after it.
  const styled = argumentCount(['convert', '(', 'type', ...after]) === 3
  return `DuckDB has no CONVERT: ${CONVERT[styled ? 3 : 2]}`
}

/** DuckDB's names for the parts of a date, by those SQL Server has. Its `m` is of minutes. */
const DATE_PARTS = new Map(
  Object.entries({
    year: 'year yy yyyy',
    quarter: 'quarter qq q',
    month: 'month mm m',
    dayofyear: 'dayofyear dy y',
    day: 'day dd d',
    week: 'week wk ww',
    weekday: 'weekday dw w',
    hour: 'hour hh',
    minute: 'minute mi n',
    second: 'second ss s',
    millisecond: 'millisecond ms',
    microsecond: 'microsecond mcs'
  }).flatMap(([part, names]) => names.split(' ').map((name) => [name, part] as const))
)
const TAKES_DATE_PART = new Set(['datediff', 'datepart', 'datetrunc', 'date_diff', 'date_part', 'date_trunc'])

function datePart({ error, before, after }: At): string | null {
  const unknown = /^Binder Error: Referenced column "[^"\n]*" (?:not found in FROM clause|was not found because the FROM clause is missing)/.test(error)
  const called = before.at(-2) ?? ''
  if (!unknown || before.at(-1) !== '(' || before.at(-3) === '.' || !TAKES_DATE_PART.has(called) || after[1] !== ',') return null
  const part = DATE_PARTS.get(after[0])
  if (part === undefined) return null
  const counts = part === 'weekday' && called.endsWith('part') ? ' It counts the days from 0, for Sunday.' : ''
  return `DuckDB has the part of a date in quotes: ${called}('${part}', ...).${counts}`
}

function dateName({ error, after }: At): string | null {
  if (!/^Catalog Error: Scalar Function with name datename does not exist!/i.test(error)) return null
  if (after[0] !== 'datename' || after[1] !== '(' || argumentCount(after) !== 2) return null
  const part = DATE_PARTS.get(after[2])
  if (part === 'month') return 'DuckDB has no DATENAME: use monthname(date).'
  return part === 'weekday' ? 'DuckDB has no DATENAME: use dayname(date).' : null
}

/** The words that say which part of a statement comes after them. */
const PARTS = new Set(['select', 'insert', 'update', 'delete', 'merge', 'from', 'where', 'set', 'values'])

function selectInto({ error, before, after }: At): string | null {
  if (!/^Parser Error: syntax error at or near "into"/i.test(error)) return null
  const statement = ofStatement(before)
  if ((statement[0] !== 'select' && statement[0] !== 'with') || statement.at(-1) === 'select') return null
  let depth = 0
  let part = ''
  for (const token of statement) {
    if (token === '(') depth++
    else if (token === ')') depth--
    else if (depth === 0 && PARTS.has(token)) part = token
  }
  if (depth !== 0 || part !== 'select') return null
  const temporary = after[1] === '#'
  // A name, with that of its schema or not, and then the FROM or the end.
  let index = temporary ? (after[2] === '#' ? 3 : 2) : 1
  if (!isName(after[index])) return null
  while (after[index + 1] === '.' && isName(after[index + 2])) index += 2
  if (after[index + 1] !== undefined && after[index + 1] !== 'from' && after[index + 1] !== ';') return null
  const made = temporary ? 'CREATE TEMP TABLE name AS in front of the query, with no # in the name,' : 'CREATE TABLE name AS in front of the query'
  return `DuckDB has no SELECT ... INTO: write ${made} and take the INTO out.`
}

/** What the name of a table comes after. */
const BEFORE_TABLE = new Set(['from', 'join', 'into', 'update', 'table', 'exists'])

function temporaryTable({ error, sql, at, before }: At): string | null {
  if (!error.startsWith('Parser Error: syntax error at or near "#"') || !/^##?[\p{L}_]/u.test(sql.slice(at, at + 3))) return null
  if (!BEFORE_TABLE.has(before.at(-1) ?? '')) return null
  return 'DuckDB has no # in the name of a temporary table: it is made with CREATE TEMP TABLE, and has a name like any other.'
}

/** What gives the rows of SQL Server's STRING_SPLIT, in the column it has them in. */
const SPLIT = "SELECT unnest(string_split(text, ',')) AS value"

function apply({ error, before, after }: At): string | null {
  if (!/^Parser Error: syntax error at or near "(?:apply|outer)"/i.test(error)) return null
  const words = [...before.slice(-1), ...after.slice(0, 3)]
  const index = words.indexOf('apply')
  // What is applied is a query in brackets, or a function.
  if (index < 1 || !(words[index + 1] === '(' || isName(words[index + 1]))) return null
  const split = words[index + 1] === 'string_split'
  const parts = `(${SPLIT})`
  if (words[index - 1] === 'cross') {
    return split
      ? `DuckDB has no CROSS APPLY, and its string_split gives a list: write CROSS JOIN LATERAL ${parts} s in its place.`
      : 'DuckDB has no CROSS APPLY: write CROSS JOIN LATERAL in its place.'
  }
  if (words[index - 1] !== 'outer') return null
  if (split) return `DuckDB has no OUTER APPLY, and its string_split gives a list: write LEFT JOIN LATERAL ${parts} s ON true in its place.`
  return 'DuckDB has no OUTER APPLY: write LEFT JOIN LATERAL in its place, and ON true after the name it is given.'
}

function procedure({ error, before, after }: At): string | null {
  if (!/^Parser Error: syntax error at or near "/.test(error)) return null
  const words = [...ofStatement(before), ...after]
  const starts = ofStatement(before).length === 0
  const help = words[0] === 'exec' || words[0] === 'execute' ? 1 : 0
  if (words[help] === 'sp_help' && (starts || (help === 1 && before.at(-1) === 'sp_help'))) {
    return words[help + 1] === undefined || words[help + 1] === ';'
      ? 'DuckDB has no sp_help: SHOW TABLES lists the tables.'
      : 'DuckDB has no sp_help: use DESCRIBE and the name of the table, without quotes.'
  }
  // What the system's own procedures do is another matter for each.
  if (!starts || words[0] !== 'exec' || !isName(words[1]) || words[1].startsWith('sp_')) return null
  return STORED_PROCEDURES
}

/** What a comparison comes after. */
const COMPARISON = '(?:\\b(?:where|and|or|not|on|having|when)|\\()\\s*'
const OPERATOR = '\\s*(?:=|<>|!=|[<>]=?)\\s*'
const NAMED = `\\[\\s*(${WORD})\\s*\\]`
/** A name in brackets with an operator after it that DuckDB found a single value behind, up to that value. */
const BEFORE_COMPARED = new RegExp(`${COMPARISON}${NAMED}(?:${OPERATOR}|\\s*(?:not\\s+)?in\\s*\\(\\s*)$`, 'iu')
const COMPARED = new RegExp(`^${NAMED}\\s*[<>=!]`, 'iu')
const BEFORE_LIKE = new RegExp(`${COMPARISON}${NAMED}\\s*(?:not\\s+)?$`, 'iu')
/** The same from the value on. */
const COMPARED_LAST = new RegExp(`^(?:'(?:[^']|'')*'|[\\d.]+)${OPERATOR}${NAMED}`, 'iu')

function bracketedValue({ error, sql, at }: At): string | null {
  const toList =
    /^Conversion Error: (?:Type \w+ with value '[^]*' can't be cast to the destination type [^\n]*\[\]|Unimplemented type for cast \([^\n]* -> [^\n]*\[\]\))/.test(error)
  const compares =
    /^Binder Error: (?:Cannot compare values of type [^\n]*\[\]|No function matches the given name and argument types '!?~~\*?\([^\n]*\[\], (?:VARCHAR|STRING_LITERAL)\))/.test(error)
  if (!toList && !compares) return null
  const before = sql.slice(Math.max(0, at - NEAR), at)
  const from = sql.slice(at, at + NEAR)
  // DuckDB marks the start of a comparison, or the LIKE in one.
  const found =
    (toList && BEFORE_COMPARED.exec(before)) ||
    COMPARED_LAST.exec(from) ||
    (compares && (COMPARED.exec(from) ?? (/^i?like\b/i.test(from) && BEFORE_LIKE.exec(before))))
  const name = found ? found[1] : undefined
  if (name === undefined || /^(?:null|true|false)$/i.test(name)) return null
  return `DuckDB takes [${name}] for a list of one value. If it is a name, write it in double quotes: "${name}".`
}

/** A GO that is to run its batch several times stands alone on its line, as every GO does. */
const COUNTED_GO = new RegExp(`^[${LINE_BLANKS}]*go[${LINE_BLANKS}]+\\d+[${LINE_BLANKS}]*;?[${LINE_BLANKS}]*(?:--.*)?$`, 'i')

function countedGo({ error, sql, at }: At): string | null {
  if (!error.startsWith('Parser Error: syntax error')) return null
  const start = Math.max(sql.lastIndexOf('\n', at - 1), sql.lastIndexOf('\r', at - 1)) + 1
  const line = sql.slice(at === 0 ? 0 : start).split(/[\r\n]/, 1)[0]
  return COUNTED_GO.test(line) ? 'GO takes no number here: write GO alone, which runs its batch once.' : null
}

const HINTS = [
  top,
  brackets,
  getDate,
  isNull,
  plus,
  declare,
  tran,
  doubleQuotes,
  noFunction,
  datePart,
  dateName,
  selectInto,
  temporaryTable,
  apply,
  procedure,
  bracketedValue,
  countedGo,
  ...STATEMENT_HINTS,
  variable
]

/** The hint for an error DuckDB gives at character `at` of `sql`, or null when it is not surely one of these. */
export function sqlServerHint(error: string, sql: string, at: number): string | null {
  const before = scanSql(sql.slice(0, at))
  if (before.open) return null
  const place = { error, sql, at, before: before.tokens, after: scanSql(sql.slice(at)).tokens }
  for (const hint of HINTS) {
    const found = hint(place)
    if (found !== null) return found
  }
  return null
}

const NO_DBO = /^Catalog Error: (?:Table with name "[^\n]*" does not exist because schema "dbo" does not exist\.|Schema with name dbo does not exist!)/i
export const NOT_UTF8 = /\nInvalid unicode \(byte sequence mismatch\) detected\. This file is not utf-8 encoded\.(?=\n)/
/** Of a file read as latin-1, as the hint for one that is not in UTF-8 says to. It names neither the file nor a line. */
export const NOT_LATIN1 = /^Invalid Input Error: File is not latin-1 encoded/
/** Of a CSV file that DuckDB found no way to split into columns, as where a row far down has more or fewer values than the others. */
export const NOT_SNIFFED = /^Invalid Input Error: Error when sniffing file /
/** The path of that file. */
export const SNIFFED_FILE = /^[^\n]*Error when sniffing file "([^\n]*)"/
/** Of an encoding that DuckDB downloads an extension for, where it could not. */
export const UNKNOWN_ENCODING = /^Invalid Input Error: The CSV Reader does not support the encoding: "windows-1252"/
/** Of a cell of a workbook that is of another type than the first of its column, by which DuckDB goes. */
export const UNREAD_CELL = /^Invalid Input Error: read_xlsx: Failed to parse cell '/

/**
 * Whether the CSV file that an error is of is in UTF-16, as Windows programs write it for "Unicode": any of it can be read
 * as latin-1 too, but gives nonsense. DuckDB reads the one with the low byte first, and not the 'other'. Null where it is
 * not in UTF-16, or that cannot be told, as of a file on the web.
 */
export function inUtf16(error: string): 'little' | 'other' | null {
  // DuckDB shows the zero bytes between the letters like this, where it shows the line.
  if (/\nOriginal Line: [^\\\n]\\0/.test(error)) return 'little'
  // Where it could not even split the file, for the line breaks of Windows, it names it another way.
  const path = /\n {2}file = ([^\r\n]+)/.exec(error)?.[1] ?? SNIFFED_FILE.exec(error)?.[1]
  return path === undefined ? null : utf16Of(path)
}

/** How much is read of a file to see how it begins: a block of zstd is not unpacked without all of it. */
const START_OF_FILE = 140_000
/** The most that is unpacked of it. */
const MOST_UNPACKED = 16 * 1024 * 1024

/** The first bytes of what is in a file, unpacked where that is compressed. Fails where they cannot be read. */
function startOf(path: string): Buffer {
  // Of anything but a file, such as a pipe, a read could wait for ever.
  if (!statSync(path).isFile()) throw new Error('No file')
  const file = openSync(path, 'r')
  const buffer = Buffer.alloc(START_OF_FILE)
  let start: Buffer
  try {
    start = buffer.subarray(0, readSync(file, buffer, 0, START_OF_FILE, 0))
  } finally {
    closeSync(file)
  }
  const kind = start.toString('hex', 0, 4)
  // What is unpacked ends before the file does.
  if (kind.startsWith('1f8b')) return unpacked(start, (some) => gunzipSync(some, { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: MOST_UNPACKED }))
  if (kind === '28b52ffd') return unpacked(start, (some) => zstdDecompressSync(some, { finishFlush: constants.ZSTD_e_flush, maxOutputLength: MOST_UNPACKED }))
  return start
}

/** The start of a file unpacked, or less of it where too much would come of that, as of rows that are nearly all the same. */
function unpacked(start: Buffer, unpack: (some: Buffer) => Buffer): Buffer {
  for (let some = start; ; some = some.subarray(0, some.length / 2)) {
    try {
      return unpack(some)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE' || some.length < 2) throw error
    }
  }
}

/** The same going by how the file at a path begins. */
export function utf16Of(path: string): 'little' | 'other' | null {
  let start: Buffer
  try {
    start = startOf(path).subarray(0, 4)
  } catch {
    return null
  }
  const mark = start.toString('hex', 0, 2)
  if (mark === 'fffe') return 'little'
  if (mark === 'feff') return 'other'
  // Without the mark, its first two letters are told by the zero bytes after them, or before.
  const zeros = [...start].map((byte) => byte === 0).join()
  return zeros === 'false,true,false,true' ? 'little' : zeros === 'true,false,true,false' ? 'other' : null
}

/** Of a path that is only a part of one. Not of one on the web, or in the home folder, which DuckDB knows as ~. */
export const isRelativePath = (path: string): boolean => !isAbsolute(path) && !/^(?:~|[a-z][\w+.-]+:)/i.test(path)

/** Where DuckDB looked for a file it did not find, for one whose folder is not said: it is not that of the script, as is easily thought. */
function notFound(error: string): string | null {
  const path = /^IO Error: No files found that match the pattern "([^\r\n]+)"/.exec(error)?.[1]
  if (path === undefined || !isRelativePath(path)) return null
  return `DuckDB looked for ${resolve(path)}. A path that is not whole starts from ${process.cwd()}, and not from the folder of the script.`
}

const hintOfUtf16 = (kind: 'little' | 'other'): string =>
  kind === 'other'
    ? 'this file is in UTF-16 with the high byte first, which DuckDB does not read, whatever encoding it is given: save it as UTF-8, or as Unicode text (UTF-16 LE).'
    : "this file is in UTF-16: give its encoding, as in read_csv('...', encoding = 'utf-16')."

/** What the hint for a file DuckDB could not split begins with, where it is not known which row is in the way. */
const UNEVEN = 'a row may have more or fewer values than the others: '

/** An error with that hint, with the line that is in the way in it: see `oddLine`. */
export const withOddLine = (text: string, { line, expected, found }: { line: number; expected: number; found: number }): string =>
  text.replace(`Hint: ${UNEVEN}`, `Hint: line ${line} of the file has ${found} ${found === 1 ? 'value' : 'values'} and not ${expected}: `)

/**
 * The hint for an error that says by itself what is wrong, also where it names no place in the script. `sql` is the text
 * it is somewhere in.
 */
export function hintOfText(error: string, sql: string): string | null {
  if (NO_DBO.test(error)) return 'DuckDB has no schema dbo: its own is called main, and can be left out.'
  if (NOT_LATIN1.test(error)) {
    return (
      "the file has characters that latin-1 has not, such as € or curly quotes: read_csv('...', encoding = 'windows-1252'). " +
      'DuckDB downloads an extension for that encoding the first time.'
    )
  }
  if (UNKNOWN_ENCODING.test(error)) {
    return 'DuckDB reads that encoding with its extension encodings, which it could not download or load. Try again with a connection to the internet, or save the file as UTF-8.'
  }
  if (withoutExcel(error)) return `${NO_EXCEL} Try again with a connection to the internet, or save the workbook as .csv.`
  if (UNREAD_CELL.test(error)) {
    return "a column gets its type from the first row of the sheet, and a cell further down does not fit it: read_xlsx('...', all_varchar = true) reads every column as text."
  }
  if (error.startsWith('Binder Error: No rows found in xlsx file')) {
    return "the sheet has nothing in it, and the first one is read where none is named: read_xlsx('...', sheet = 'Name') reads another."
  }
  if (/^IO Error: Failed to open zip for reading/.test(error)) {
    return 'this is not a workbook DuckDB can read: it may be empty, have a password, or be an .xls file under another name. Save it as .xlsx or .csv in Excel.'
  }
  if (NOT_SNIFFED.test(error)) {
    const wide = inUtf16(error)
    if (wide !== null) return hintOfUtf16(wide)
    return (
      `${UNEVEN}read_csv('...', null_padding = true) fills short rows with NULL, ` +
      'and with ignore_errors = true instead, the rows that do not fit are left out.'
    )
  }
  if (/^Catalog Error: Table Function with name string_split does not exist!/i.test(error)) {
    return `in DuckDB string_split gives a list: write (${SPLIT}) in its place, for a row for each part.`
  }
  const found = notFound(error) ?? hintOfWords(error, sql)
  if (found !== null) return found
  if (!error.startsWith('Invalid Input Error: CSV Error') || !NOT_UTF8.test(error)) return null
  const wide = inUtf16(error)
  if (wide !== null) return hintOfUtf16(wide)
  // Not windows-1252, for which DuckDB has to download an extension: it is said where latin-1 turns out not to do.
  return "if the file comes from Excel or another Windows program, give its encoding: read_csv('...', encoding = 'latin-1')."
}
