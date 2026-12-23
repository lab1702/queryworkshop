/** How a data file can be read that DuckDB does not read as it is, or not all of. */
import { existsSync, statSync } from 'node:fs'
import type { DuckDBConnection } from '@duckdb/node-api'
import { PREVIEW_ROWS, fileKind, literalPattern, onOneLine, oneColumnOnly, readerCall, rowsCutOff } from '../shared/files'
import { quotedName } from '../shared/names'
import type { FileKeeping, FilePreview, FileReading } from '../shared/protocol'
import { errorText } from './errors'
import { NOT_LATIN1, NOT_SNIFFED, NOT_UTF8, SNIFFED_FILE, UNKNOWN_ENCODING, UNREAD_CELL, inUtf16 } from './sqlServerHints'
import { firstRowNote, ofLines, readSkippedRows, sniff } from './skippedRows'
import type { Sniffed } from './skippedRows'
import { literal, plural } from './text'
import { ODD_NUMBER, columnName, readCells } from './workbookCells'
import type { ColumnCells, SheetCells } from './workbookCells'

/** How often a file is tried again with one more option. No file needs all of them, but one with ever longer rows could go on. */
const MAX_TRIES = 12

/** How many rows DuckDB looks at to find the types of the columns, where it is not told otherwise. */
const SAMPLE_ROWS = 20_480
/** The largest file of which DuckDB is had look at all rows here: it does so in one go, which no interrupt stops. */
const MOST_SAMPLED = 256 * 1024 * 1024

/** The options found so far, each with its value as SQL has it, in the order they were found in. */
type Options = Map<string, string>

interface Read {
  names: string[]
  rows: unknown[][]
}

const written = (options: Options): string[] => [...options].map(([name, value]) => `${name} = ${value}`)

/**
 * The options with which DuckDB finds the names of the columns as it does for the preview. Given names, it takes the first
 * row for one of names whether or not it is. Looking at all rows for the types, it does so for a file without names in
 * which a column of numbers has a text far down.
 */
const forNames = (options: Options): string[] =>
  written(new Map([...options].filter(([name]) => !['names', 'header', 'types', 'sample_size'].includes(name))))

/** Has DuckDB look at all rows for the types of the columns, and still take the first one for what the preview takes it for. */
async function allForTypes(connection: DuckDBConnection, path: string, options: Options): Promise<[string, string][]> {
  const { header } = await sniff(connection, path, forNames(options))
  return [['sample_size', '-1'], ['header', String(header)]]
}

/**
 * What says how a CSV file is to be read that has rows with more values than the first ones, which DuckDB does not make
 * room for: the names of all its columns, as DuckDB would name those that have none. `count` is how many are known to be.
 */
async function namesFor(connection: DuckDBConnection, path: string, options: Options, count: number): Promise<[string, string][]> {
  const plain = forNames(options)
  const reader = await connection.runAndReadAll(`SELECT * FROM ${readerCall(path, plain)} LIMIT 0`)
  // The line with CREATE TABLE is a comment, in which a name cannot have a line break.
  const names = reader.columnNames().map(onOneLine)
  const { header } = await sniff(connection, path, plain)
  while (names.length < count) {
    let name = `column${names.length}`
    while (names.includes(name)) name += '_1'
    names.push(name)
  }
  return [
    ['names', `[${names.map(literal).join(', ')}]`],
    ['header', String(header)]
  ]
}

/** Has DuckDB read a column as text, besides those that it is told to already. */
function asText(options: Options, column: string): void {
  const types = options.get('types')
  const type = `${literal(column)}: 'VARCHAR'`
  options.set('types', types === undefined ? `{${type}}` : `${types.slice(0, -1)}, ${type}}`)
}

/** The options that may do about an error what the ones so far did not, or null when there are none. */
async function remedy(connection: DuckDBConnection, path: string, error: string, options: Options): Promise<[string, string][] | null> {
  if (fileKind(path) === 'excel') {
    if (!UNREAD_CELL.test(error)) return null
    // Text comes in a column whose first cell is empty, which is taken for one of numbers, or in one of numbers.
    if (!options.has('empty_as_varchar') && !options.has('all_varchar')) return [['empty_as_varchar', 'true']]
    if (options.has('all_varchar')) return null
    options.delete('empty_as_varchar')
    return [['all_varchar', 'true']]
  }
  if (NOT_UTF8.test(error) && !options.has('encoding')) {
    const wide = inUtf16(error)
    return wide === 'other' ? null : [['encoding', wide === 'little' ? "'utf-16'" : "'latin-1'"]]
  }
  if (NOT_LATIN1.test(error)) return [['encoding', "'windows-1252'"]]
  const padded = options.has('null_padding')
  if (NOT_SNIFFED.test(error) && !options.has('encoding')) {
    const wide = inUtf16(error)
    if (wide !== null) return wide === 'other' ? null : [['encoding', "'utf-16'"]]
  }
  if (NOT_SNIFFED.test(error)) return padded ? null : [['null_padding', 'true']]
  // Several threads cannot tell where a row begins in a file with line breaks in its values.
  if (padded && /does not support null_padding in conjunction with quoted new lines/.test(error)) return [['parallel', 'false']]
  const [, expected, found] = /\nExpected Number of Columns: (\d+) Found: (\d+)/.exec(error) ?? []
  if (found !== undefined) {
    if (!padded) return [['null_padding', 'true']]
    return Number(found) > Number(expected) ? namesFor(connection, path, options, Number(found)) : null
  }
  if (!error.startsWith('Conversion Error: CSV Error')) return null
  if (!options.has('sample_size')) return allForTypes(connection, path, options)
  // Of a row that DuckDB looked at as one it has no columns for, it did not take the types.
  const column = /\nError when converting column "([^\n]*)"\. Could not convert/.exec(error)?.[1]
  if (column === undefined || options.get('types')?.includes(`${literal(column)}: 'VARCHAR'`)) return null
  asText(options, column)
  return []
}

/**
 * Runs what `query` gives for the options, with more of them for as long as it fails for something that one does something
 * about. Gives what was read, or null when it could not be. Adds what it found to `options`, and tells `failed` of each error.
 */
async function readWith(
  connection: DuckDBConnection,
  path: string,
  options: Options,
  query: (options: string[]) => string,
  stopped: () => boolean,
  failed: (error: string) => void = () => undefined
): Promise<Read | null> {
  for (let tries = 0; tries < MAX_TRIES && !stopped(); tries++) {
    let more: [string, string][] | null
    try {
      const reader = await connection.runAndReadAll(query(written(options)))
      const names = reader.columnNames()
      // Any file can be read as latin-1. One in UTF-16 then begins with the mark of that, or has a zero byte in its names.
      if (options.get('encoding') !== "'latin-1'" || !/^\u00ff\u00fe|^\u00fe\u00ff|\0/.test(names[0] ?? '')) return { names, rows: reader.getRows() }
      if (names[0].startsWith('\u00fe\u00ff')) return null
      more = [['encoding', "'utf-16'"]]
    } catch (error) {
      const text = errorText(error)
      failed(text)
      // The encoding is the right one, though DuckDB could not get what it needs for it.
      if (UNKNOWN_ENCODING.test(text) && options.has('encoding')) return { names: [], rows: [] }
      if (stopped()) return null
      more = await remedy(connection, path, text, options).catch(() => null)
    }
    if (more === null) return null
    for (const [name, value] of more) options.set(name, value)
  }
  return null
}

/**
 * What tells that a value, as it is in the file, is another one in a column of a type: DuckDB rounds a decimal in a column
 * of whole numbers, and cuts off the time of a date, the zeros before a number and the zone of a time, without an error.
 */
const CHANGED: [type: RegExp, (value: string) => string][] = [
  [/INT|^BIGNUM/, (value) => `NOT regexp_full_match(${value}, '\\s*-?(0|[1-9]\\d*)\\s*')`],
  [
    /^DOUBLE$/,
    (value) =>
      `regexp_matches(${value}, '^\\s*(\\+|-?0[\\dxX])|_') OR ` +
      // From 2^53 on, it does not have every whole number.
      `(regexp_full_match(${value}, '\\s*-?\\d{16,}\\s*') AND abs(TRY_CAST(${value} AS DOUBLE)) >= 9007199254740992)`
  ],
  [/^BOOLEAN$/, (value) => `NOT regexp_full_match(${value}, '\\s*[A-Za-z]+\\s*')`],
  [/^DATE$/, (value) => `regexp_matches(${value}, ':|^\\s*\\d+-\\d+-\\d+[ T]+\\d')`],
  [/^TIME$/, (value) => `NOT regexp_full_match(${value}, '[\\d:.\\s]+')`],
  [/^TIMESTAMP$/, (value) => `regexp_matches(${value}, ':\\d+(\\.\\d+)?\\s*([-+]\\d|Z|[A-Za-z_]+/)')`]
]

/** The columns of a CSV file with values that DuckDB would change to have them in the types it found, by their places. */
async function changedColumns(connection: DuckDBConnection, path: string, options: Options, { separator, quote, comment, skipped, header, columns }: Sniffed): Promise<number[]> {
  const checks = columns.flatMap(({ type }, index) => {
    const changed = CHANGED.find(([types]) => types.test(type))?.[1]
    return changed ? [{ index, sql: `bool_or(${changed(`c${index}`)})` }] : []
  })
  if (checks.length === 0) return []
  const asIs: Options = new Map([['delim', literal(separator)], ['quote', literal(quote)], ['comment', literal(comment)], ['skip', String(skipped)], ...options, ['header', String(header)], ['all_varchar', 'true']])
  asIs.delete('types')
  asIs.delete('sample_size')
  const reader = await connection.runAndReadAll(`SELECT ${checks.map(({ sql }) => sql).join(', ')} FROM ${readerCall(path, written(asIs))} AS t(${columns.map((_column, index) => `c${index}`).join(', ')})`)
  const [row] = reader.getRows()
  return checks.filter((_check, at) => row[at] === true).map(({ index }) => index)
}

/** Whether a value begins with a quote, which is then a part of it. */
const QUOTED = `'^"'`

/**
 * With `options`, what else it takes to read all of a CSV file whose preview is read with them, or null where that is not
 * known. That was `stopped` for taking too long: it is then taken to do, with what is safe whatever comes further down.
 * Tells `failed` of each error, and `changed` of the columns that DuckDB would read other values in than the file has.
 */
async function readWhole(
  connection: DuckDBConnection,
  path: string,
  options: Options,
  stopped: () => boolean,
  { failed, changed }: { failed?: (error: string) => void; changed?: (columns: string[]) => void } = {}
): Promise<Options | null> {
  // Known before there is no more time for it.
  const shown = await sniff(connection, path, forNames(options))
  const header = String(shown.header)
  const all = (some: string[]): string => `SELECT count(COLUMNS(*)), bool_or(regexp_matches(COLUMNS(*)::VARCHAR, ${QUOTED})), count(*) FROM ${readerCall(path, some)}`
  const large = statSync(path).size > MOST_SAMPLED
  /** Whether that is as far as it is gone into, with these options. */
  const enough = (some: Options): boolean => stopped() || (large && some.has('sample_size'))
  let whole = new Map(options)
  let read = await readWith(connection, path, whole, all, () => enough(whole), failed)
  // Quotes that come only after the rows DuckDB looks at are taken for a part of the values, and what separates values in
  // them for that. That they are none is told only where the file is not read with them for what they are.
  if (!enough(whole) && !whole.has('quote') && (read === null || read.rows.some((row) => row.includes(true)))) {
    const quoted = new Map([...options, ['quote', `'"'`], ['header', header]])
    const anew = await readWith(connection, path, quoted, all, () => enough(quoted))
    // Two for each column. A quote that is none can leave the rows as they are, in a single one.
    if (anew && !stopped() && anew.names.length > shown.columns.length * 2) [whole, read] = [quoted, anew]
  }
  // What the first rows are of, all others are read as: what that changes is no error.
  // There is no row where DuckDB lacks what it needs for the encoding.
  if (read !== null && !whole.has('sample_size') && read.rows.some((row) => Number(row.at(-1)) > SAMPLE_ROWS)) {
    const { columns } = await sniff(connection, path, forNames(whole))
    // Where it cannot be told, it is taken to be so.
    const places = await changedColumns(connection, path, whole, { ...shown, columns }).catch(() => null)
    if (places === null || places.length > 0) whole.set('sample_size', '-1').set('header', header)
    if (places !== null && places.length > 0) changed?.(places.map((place) => columns[place].name))
  }
  if (enough(whole)) {
    if (!whole.has('sample_size')) whole.set('sample_size', '-1')
    if (!whole.has('header')) whole.set('header', header)
    if (!whole.has('comment')) whole.set('comment', literal(shown.comment))
    if (shown.skipped > 0) whole.set('skip', String(shown.skipped))
    return whole
  }
  if (read === null) return null
  if (!whole.has('sample_size')) return whole
  // What DuckDB takes for a comment or a title, it finds out from as many rows as the types.
  const kept = await sniff(connection, path, written(whole)).catch(() => null)
  if (kept === null) return whole
  if (kept.comment !== shown.comment) whole.set('comment', literal(shown.comment))
  if (kept.skipped !== shown.skipped) whole.set('skip', String(shown.skipped))
  // Not all that is changed has DuckDB find another type, as a time with a zone among others without one.
  const places = await changedColumns(connection, path, whole, { ...shown, columns: kept.columns }).catch(() => [])
  if (places.length > 0 && !whole.has('names') && places.some((place) => onOneLine(kept.columns[place].name) !== kept.columns[place].name)) {
    for (const [name, value] of await namesFor(connection, path, whole, kept.columns.length)) whole.set(name, value)
  }
  for (const place of places) asText(whole, onOneLine(kept.columns[place].name))
  return whole
}

/** What DuckDB leaves out of a CSV file as comments, or null for nothing. `lost` says that it is more than comments: rows, or parts of values. */
async function readComments(connection: DuckDBConnection, path: string, options: Options): Promise<{ mark: string; said: string; lost: boolean } | null> {
  const { comment, separator, quote } = await sniff(connection, path, written(options))
  if (comment === '') return null
  const mark = literal(comment)
  // What is in quotes is no comment.
  const bare = quote === '' ? 'line' : `regexp_replace(line, ${literal(`${quote}[^${quote}]*${quote}`)}, '', 'g')`
  const [whole, separated, cut] = (await ofLines(
    connection,
    path,
    (lines) =>
      `SELECT count(*) FILTER (starts_with(line, ${mark}))::INTEGER, count(*) FILTER (starts_with(line, ${mark}) AND contains(line, ${literal(separator)}))::INTEGER, ` +
      `count(*) FILTER (NOT starts_with(line, ${mark}) AND contains(${bare}, ${mark}))::INTEGER FROM ${lines}`,
    written(options)
  ).catch(() => [null, 0, 0])) as [number | null, number, number]
  const left = [
    ...(whole === null ? ['the lines that begin with it'] : whole > 0 ? [`the ${plural(whole, 'line')} that ${whole === 1 ? 'begins' : 'begin'} with it`] : []),
    ...(cut > 0 ? [`what comes after it in ${plural(cut, 'other line')}`] : [])
  ]
  if (left.length === 0) return null
  return { mark: comment, said: `DuckDB took ${comment} for the start of a comment, and left out ${left.join(' and ')}.`, lost: cut > 0 || separated * 2 > (whole ?? 0) }
}

const AS_ROWS = "With comment = '' and null_padding = true, it reads them as rows."

/** The options with which a CSV file is read, starting from these: see `findReading`. */
async function findCsvReading(connection: DuckDBConnection, path: string, start: Options, stopped: () => boolean): Promise<FileReading | null> {
  let options = new Map(start)
  const preview = (some: string[]): string => `SELECT * FROM ${readerCall(path, some)} LIMIT ${PREVIEW_ROWS}`
  let read = await readWith(connection, path, options, preview, stopped)
  // One with a single column still was not split. One that is read without any option had nothing in its way.
  if (read === null || (start.has('null_padding') && read.names.length === 1) || options.size === 0) return null
  // The names are not known where DuckDB lacks what it needs for the encoding.
  if (read.names.length === 0) return { options: written(options), whole: true }
  /** Reads it with one more option, unless that does not do. */
  const also = async (name: string, value: string, better: (anew: Read) => boolean): Promise<void> => {
    const more = new Map([...options, [name, value]])
    const anew = await readWith(connection, path, more, preview, stopped)
    if (anew && better(anew)) [options, read] = [more, anew]
  }
  // What was in the way of reading it need not be all: once it is read, rows can be missing from it, or not be split.
  const notes: string[] = []
  if (!options.has('comment')) {
    const comments = await readComments(connection, path, options).catch(() => null)
    if (comments?.lost) await also('comment', "''", () => true)
    else if (comments) notes.push(`${comments.said} ${AS_ROWS}`)
  }
  if (!options.has('null_padding')) {
    const { names, rows } = read
    const left = await readSkippedRows(connection, path, written(options)).catch(() => null)
    if (oneColumnOnly(names, rows) || (left && rowsCutOff(left, { columns: names, rows }))) await also('null_padding', 'true', (anew) => anew.names.length > 1)
  }
  // Filling the rows, DuckDB may take the quotes around values for a part of them, and the line breaks in them for the ends
  // of rows.
  if (options.has('null_padding') && read.rows.some((row) => row.some((value) => typeof value === 'string' && value.startsWith('"')))) {
    const { names } = read
    await also('quote', `'"'`, (anew) => anew.names.length >= names.length)
  }
  const left = await readSkippedRows(connection, path, forNames(options)).catch(() => null)
  notes.push(...(left?.notes ?? []))
  const whole = await readWhole(connection, path, options, stopped).catch(() => (stopped() ? options : null))
  return { options: written(whole ?? options), whole: whole !== null, ...(notes.length > 0 ? { notes } : {}) }
}

/**
 * The options with which a file is read that is not without them, or null when none are known. `padded` says that it was
 * read, but its rows not split, or some left out, as they differ in length: that they are filled is where it then starts.
 *
 * They are tried on the file, first for the rows of a preview and then for all of it, as what is in the way of keeping
 * it as a table may come later. `stopped` says whether that was given up for taking too long: they are then taken to do.
 */
export async function findReading(connection: DuckDBConnection, path: string, padded: boolean, stopped: () => boolean): Promise<FileReading | null> {
  if (fileKind(path) !== 'excel') return findCsvReading(connection, path, new Map(padded ? [['null_padding', 'true']] : []), stopped)
  // Without anything in its way, what it lacks is told once it has been read.
  const failed = await connection.runAndReadAll(`SELECT count(COLUMNS(*)) FROM ${readerCall(path)}`).then(
    () => false,
    () => true
  )
  return failed ? ((await findInWorkbook(connection, path, stopped))?.reading ?? null) : null
}

const inColumns = (names: string[]): string => `${names.length === 1 ? 'column' : 'columns'} ${names.join(', ')}`

/** What a CSV file that DuckDB reads has that is not in its preview: see `FileKeeping`. */
async function findInCsv(connection: DuckDBConnection, path: string, stopped: () => boolean): Promise<FileKeeping | null> {
  const notes: string[] = []
  const comments = await readComments(connection, path, new Map())
  if (comments?.lost) {
    const plain: Options = new Map([['comment', "''"]])
    const names = await connection.runAndReadAll(`SELECT * FROM ${readerCall(path, written(plain))} LIMIT 0`).then(
      (reader) => reader.columnCount,
      () => 1
    )
    const reading = await findCsvReading(connection, path, names > 1 ? plain : new Map([...plain, ['null_padding', 'true']]), stopped)
    const kept = reading?.whole ? ["With comment = '', as in the line with CREATE TABLE, it reads them."] : []
    return { notes: [comments.said, ...kept], lacks: `what comes after a ${comments.mark} was left out, as if it were a comment`, reading }
  }
  if (comments) notes.push(`${comments.said} ${AS_ROWS}`)
  let odd: string | undefined
  const whole = await readWhole(connection, path, new Map(), stopped, {
    failed: (error) => {
      odd ??= /^Invalid Input Error: CSV Error on Line: (\d+)\n[^]*\nExpected Number of Columns: \d+ Found: \d+/.exec(error)?.[1]
    },
    changed: (columns) =>
      notes.push(
        `Further down, ${inColumns(columns)} ${columns.length === 1 ? 'has' : 'have'} values that DuckDB changes to the type of the first ones, as it rounds decimals after whole numbers. ` +
          'To read all of the file with the query, give it the options of the line with CREATE TABLE.'
      )
  })
  if (whole === null) return odd === undefined && notes.length === 0 ? null : { notes: [...notes, ...(odd === undefined ? [] : [`Line ${odd} has more or fewer values than those before it, so all of the file is not read as it is.`])] }
  if (whole.has('null_padding') && odd !== undefined) {
    notes.push(`Line ${odd} has more or fewer values than those before it. With null_padding = true, as in the line with CREATE TABLE, short rows are filled with NULL.`)
  }
  if (whole.size === 0) return notes.length === 0 ? null : { notes }
  return { notes, reading: { options: written(whole), whole: true } }
}

/** Whether a row of a sheet has names for columns: nothing but texts, and more than the one of a title. */
const hasNames = (cells: Map<number, unknown>): boolean => cells.size > 1 && [...cells.values()].every((kind) => kind === 'text')

/** The part of a sheet that has all its cells, but for a title above a table, and whether it begins with names for the columns. */
function allCells({ head, left, right, lastRow }: SheetCells): { range: string; from: number; header: boolean; above: number } {
  // A row that goes as far as any, of names, with nothing but a single cell in each of those above it.
  const names = head.findIndex(({ cells }) => hasNames(cells) && cells.has(left) && cells.has(right))
  const start = names > 0 && head.slice(0, names).every(({ cells }) => cells.size === 1) ? names : 0
  const { row, cells } = head[start]
  return { range: `${columnName(left)}${row}:${columnName(right)}${lastRow}`, from: row, header: [...cells.values()].every((kind) => kind === 'text') && (start > 0 || lastRow > row), above: start }
}

/** The day that Excel counts the days from, and the one it does in a workbook that has them from 1904, as those of Excel for Mac once did. */
const FIRST_DAY = '1899-12-30'
const FIRST_DAY_1904 = '1904-01-01'
/** How many days are between them. */
const DAYS_TO_1904 = 1462

/**
 * What a column is turned into that has dates which DuckDB gives as numbers, where all numbers in it are dates, or one with
 * nothing but TRUE and FALSE, or one of dates that DuckDB counts from the wrong day. Null where there is nothing to turn, or
 * that would turn something else too. `column` is how SQL calls it.
 */
function turned(column: string, type: string, cells: ColumnCells, from1904: boolean): string | null {
  const { number, day, moment, other, text, boolean } = cells
  if (type === 'DATE') return from1904 ? `${column} + ${DAYS_TO_1904}` : null
  if (type.startsWith('TIMESTAMP')) return from1904 ? `${column} + to_days(${DAYS_TO_1904})` : null
  if (day + moment > 0 && number + other + boolean === 0 && type !== 'TIME') {
    const first = from1904 ? FIRST_DAY_1904 : FIRST_DAY
    const value = type === 'VARCHAR' ? `TRY_CAST(${column} AS DOUBLE)` : column
    const date = moment > 0 ? `TIMESTAMP '${first}' + to_seconds(round(${value} * 86400))` : `DATE '${first}' + ${value}::INTEGER`
    return text > 0 ? `coalesce((${date})::VARCHAR, ${column})` : date
  }
  return boolean > 0 && number + day + moment + other + text === 0 && type !== 'BOOLEAN' ? `${column}::INTEGER = 1` : null
}

/** A column of a workbook by its place among those that are read, and its cells below the first row. */
interface Counted {
  place: number
  column: number
  count: ColumnCells
}

/**
 * The columns of a workbook with texts that DuckDB makes numbers or dates of, as the first row has one there, which are not
 * what they were: `00123`, or more digits than a number has. They are told from the numbers beside them by how many there are.
 */
async function textsAsNumbers(
  connection: DuckDBConnection,
  path: string,
  options: Options,
  columns: { name: string; type: string }[],
  counts: Counted[],
  { oddNumbers, columnsFrom }: SheetCells,
  from: number
): Promise<string[]> {
  const all = columnsFrom(from)
  const checks = counts.flatMap(({ place, column, count }) => {
    const { name, type } = columns[place]
    if (count.text === 0 || !/^(?:DOUBLE|DATE|TIME)/.test(type)) return []
    if (type === 'DOUBLE') return [{ name, sql: `regexp_matches(${quotedName(name)}, ${literal(ODD_NUMBER.source)})`, numbers: oddNumbers.get(column) ?? 0 }]
    const { number, day, moment, other, boolean } = all.get(column)!
    return [{ name, sql: `TRY_CAST(${quotedName(name)} AS DOUBLE) IS NOT NULL`, numbers: number + day + moment + other + boolean }]
  })
  if (checks.length === 0) return []
  const texts = new Map([...options].filter(([name]) => name !== 'empty_as_varchar')).set('all_varchar', 'true')
  const reader = await connection.runAndReadAll(`SELECT ${checks.map(({ sql }) => `count(*) FILTER (${sql})`).join(', ')} FROM ${readerCall(path, written(texts))}`)
  const [row] = reader.getRows()
  return checks.filter(({ numbers }, at) => Number(row[at]) > numbers).map(({ name }) => name)
}

/** What is in the first sheet of a workbook that DuckDB does not read as it is: see `FileKeeping`. */
async function findInWorkbook(connection: DuckDBConnection, path: string, stopped: () => boolean): Promise<FileKeeping | null> {
  const described = async (options: Options): Promise<{ name: string; type: string }[]> => {
    const reader = await connection.runAndReadAll(`SELECT * FROM ${readerCall(path, written(options))} LIMIT 0`)
    return reader.columnNames().map((name, index) => ({ name, type: String(reader.columnType(index)) }))
  }
  const options: Options = new Map()
  const plain = await described(options)
  const cells = await readCells(path, stopped).catch(() => null)
  const about: string[] = []
  const notes: string[] = []
  let lacks: string | undefined
  let [first, from] = [1, 1]
  if (cells) {
    first = Math.min(...cells.head[0].cells.keys())
    from = cells.head[0].row
    const last = first + plain.length - 1
    if (cells.left < first || cells.right > last) {
      const { range, header, above, ...rest } = allCells(cells)
      options.set('range', literal(range)).set('header', String(header))
      const spans = first === last ? `column ${columnName(first)}` : `columns ${columnName(first)} to ${columnName(last)}`
      about.push(`DuckDB reads the columns that the first row with something in it has, here ${spans}: the cells beside them are left out.`)
      lacks = 'cells beside the columns of its first row were left out'
      notes.push(`range = '${range}' has all cells of the sheet${above === 0 ? '' : ` but ${above === 1 ? 'the title' : `the ${above} lines`} above row ${rest.from}`}. Change it when rows are added.`)
      first = cells.left
      from = rest.from
    }
  } else about.push('It could not be told whether it has cells beside the columns of its first row, which DuckDB leaves out, or dates that are shown as numbers.')
  const read = await readWith(connection, path, options, (some) => `SELECT count(COLUMNS(*)) FROM ${readerCall(path, some)}`, stopped)
  // A hint is in the error where nothing is known that reads it.
  if (read === null && !stopped()) return about.length === 0 ? null : { notes: about, ...(lacks === undefined ? {} : { lacks, reading: null }) }
  if (stopped()) return about.length === 0 ? null : { notes: about, ...(lacks === undefined ? {} : { lacks, reading: { options: written(options), whole: true, notes } }) }
  let columns = await described(options)
  const counts: Counted[] = [...(cells?.columnsFrom(from + 1) ?? [])].flatMap(([column, count]) => {
    const place = column - first
    return columns[place] === undefined ? [] : [{ place, column, count }]
  })
  if (cells && !options.has('all_varchar')) {
    const asNumbers = await textsAsNumbers(connection, path, options, columns, counts, cells, from).catch(() => [])
    if (asNumbers.length > 0) {
      options.delete('empty_as_varchar')
      options.set('all_varchar', 'true')
      columns = await described(options)
      about.push(`DuckDB reads texts in ${inColumns(asNumbers)} as numbers or dates, as the first row has one there, and so without the zeros they begin with or their last digits.`)
      lacks ??= 'texts in it were read as numbers'
      notes.push('With all_varchar = true, every column is read as text, as it is in the workbook.')
    }
  }
  const from1904 = cells?.from1904 ?? false
  const select = new Map<number, string>()
  const numbers: string[] = []
  const turnedDates: string[] = []
  const switches: string[] = []
  const days: string[] = []
  const times: string[] = []
  const timesOnly: string[] = []
  const early: string[] = []
  for (const { place, count } of counts) {
    const { name, type } = columns[place]
    const dated = /^(?:DATE|TIME)/.test(type)
    const dates = count.day + count.moment > 0 && !dated
    if (dated && count.number > 0) days.push(name)
    if (type === 'DATE' && count.moment + count.other > 0) times.push(name)
    if (type === 'TIME' && count.day + count.moment > 0) timesOnly.push(name)
    let change = turned(quotedName(name), type, count, from1904)
    if (change !== null && dated) early.push(name)
    // A text that looks like a number would be turned too.
    if (change !== null && dates && count.text > 0) {
      const like = await connection
        .runAndReadAll(`SELECT count(TRY_CAST(${quotedName(name)} AS DOUBLE))::INTEGER FROM ${readerCall(path, written(options))}`)
        .then((reader) => reader.getRows()[0][0], () => null)
      if (like !== count.day + count.moment) change = null
    }
    if (change !== null) select.set(place, change)
    if (dates) (change === null ? numbers : turnedDates).push(name)
    else if (count.other > 0 && !dated) numbers.push(name)
    if (count.boolean > 0 && type !== 'BOOLEAN' && change === null) switches.push(name)
  }
  const firstDay = from1904 ? FIRST_DAY_1904 : FIRST_DAY
  // The line with CREATE TABLE is a comment, in which a name cannot have a line break: there the columns are listed instead.
  const broken = [...select.keys()].filter((place) => onOneLine(columns[place].name) !== columns[place].name)
  const inComment = (name: string): string => quotedName(onOneLine(name))
  const listed = columns.map(({ name, type }, place) => {
    const change = select.get(place)
    if (onOneLine(name) === name) return change === undefined ? quotedName(name) : `${change} AS ${quotedName(name)}`
    // By its place, as its name cannot be written.
    const count = counts.find((each) => each.place === place)?.count
    return `${change === undefined ? `#${place + 1}` : turned(`#${place + 1}`, type, count!, from1904)} AS ${inComment(name)}`
  })
  const nowRead = [
    ...(turnedDates.length > 0 ? [`DuckDB gives the dates in ${inColumns(turnedDates)} as numbers, the days since ${firstDay}: REPLACE makes dates of them again.`] : []),
    ...(numbers.length > 0
      ? [`Dates or times in ${inColumns(numbers)} are given as numbers, the days since ${firstDay}: DATE '${firstDay}' + n::INTEGER is the date of n.`]
      : []),
    ...(early.length > 0 ? [`This workbook counts its days from 1904, which DuckDB does not know: REPLACE makes the dates in ${inColumns(early)} four years later, as they are in Excel.`] : []),
    ...(broken.length > 0 ? ['The line with CREATE TABLE lists the columns in place of REPLACE, as a comment cannot have the line breaks that are in names of them: they are spaces there.'] : []),
    ...(days.length > 0 ? [`Numbers in ${inColumns(days)} are given as dates, as the first row has a date there.`] : []),
    ...(times.length > 0 ? [`The times of day in ${inColumns(times)} are left out, as the first row has a date without one there.`] : []),
    ...(timesOnly.length > 0 ? [`The dates in ${inColumns(timesOnly)} are left out, as the first row has only a time of day there.`] : []),
    ...(switches.length > 0 ? [`TRUE and FALSE in ${inColumns(switches)} are given as 1 and 0.`] : [])
  ]
  if (options.size === 0 && cells && nowRead.length === 0 && select.size === 0) {
    const names = firstRowNote({ header: cells.head[0].cells.size === plain.length && hasNames(cells.head[0].cells) && plain[0].name !== `${columnName(first)}${from}`, columns: plain })
    return names.length === 0 ? null : { notes: names }
  }
  const reading: FileReading = {
    options: written(options),
    whole: true,
    ...(select.size > 0 ? { select: `* REPLACE (${[...select].map(([place, change]) => `${change} AS ${quotedName(columns[place].name)}`).join(', ')})` } : {}),
    ...(broken.length > 0 ? { keptSelect: listed.join(', ') } : {}),
    ...(notes.length + nowRead.length > 0 ? { notes: [...notes, ...nowRead] } : {})
  }
  if (lacks === undefined && select.size > 0) {
    lacks = turnedDates.length > 0 ? 'dates in it were read as numbers' : early.length > 0 ? 'dates in it were read four years too early' : 'TRUE and FALSE in it were read as 1 and 0'
  }
  // Without anything that is better, there is only what to know of it.
  if (options.size === 0 && select.size === 0) return { notes: [...about, ...nowRead] }
  return { notes: about, ...(lacks === undefined ? {} : { lacks }), reading }
}

/** What a data file has that its preview does not show, though it did not fail, or that a table made of it would lack. */
export const findKeeping = (connection: DuckDBConnection, path: string, stopped: () => boolean): Promise<FileKeeping | null> =>
  fileKind(path) === 'excel' ? findInWorkbook(connection, path, stopped) : findInCsv(connection, path, stopped)

/** The first rows of a data file, as its preview would show them. */
export async function readPreview(connection: DuckDBConnection, path: string): Promise<FilePreview> {
  const reader = await connection.runAndReadAll(`SELECT * FROM ${readerCall(path)} LIMIT ${PREVIEW_ROWS}`)
  const columns = reader.columnNames()
  return { columns, rows: reader.getRows().map((row) => (columns.length === 1 ? [typeof row[0] === 'string' ? row[0] : ''] : [])) }
}

/**
 * The first line of a CSV file that has another number of values than those DuckDB splits it into, going by the error that
 * it could not be split. Null where that cannot be told, or the file is not on this computer.
 */
export async function oddLine(connection: DuckDBConnection, error: string): Promise<{ line: number; expected: number; found: number } | null> {
  const path = SNIFFED_FILE.exec(error)?.[1]
  if (path === undefined || !existsSync(path)) return null
  const options = [literal(literalPattern(path)), 'null_padding = true'].join(', ')
  const reader = await connection.runAndReadAll(`SELECT Prompt FROM system.main.sniff_csv(${options})`)
  // How it reads the file with short rows filled, as a query, and then without that.
  const query = String(reader.getRows()[0][0]).replace(/^FROM read_csv/, 'FROM system.main.read_csv').replace(/, null_padding=true\);$/, ')')
  try {
    await connection.runAndReadAll(`SELECT count(*) ${query}`)
    return null
  } catch (failed) {
    const [, line, expected, found] = /CSV Error on Line: (\d+)\n[^]*\nExpected Number of Columns: (\d+) Found: (\d+)/.exec(errorText(failed)) ?? []
    return line === undefined ? null : { line: Number(line), expected: Number(expected), found: Number(found) }
  }
}

/** Whether there is nothing in a text file but blanks, or nothing at all. It is read only as far as the first line with more. */
export async function isBlank(connection: DuckDBConnection, path: string): Promise<boolean> {
  const reader = await connection.runAndReadAll(
    `SELECT 1 FROM system.main.read_csv(${literal(literalPattern(path))}, auto_detect = false, header = false, columns = {'line': 'VARCHAR'}, ` +
      `delim = e'\\x1f', quote = '', escape = '') WHERE regexp_matches(line, '\\S') LIMIT 1`
  )
  return reader.currentRowCount === 0
}
