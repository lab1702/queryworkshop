/** How a data file can be read that DuckDB does not read as it is, or not all of. */
import { existsSync, statSync } from 'node:fs'
import type { DuckDBConnection } from '@duckdb/node-api'
import { PREVIEW_ROWS, fileKind, literalPattern, onOneLine, oneColumnOnly, readerCall, rowsCutOff } from '../shared/files'
import { quotedName } from '../shared/names'
import type { FileKeeping, FilePreview, FileReading } from '../shared/protocol'
import { errorText, plural } from '../shared/text'
import { NOT_LATIN1, NOT_SNIFFED, NOT_UTF8, SNIFFED_FILE, UNKNOWN_ENCODING, UNREAD_CELL, utf16Of } from './sqlServerHints'
import { delimiter, firstRowNote, ofLines, otherSeparator, readSkippedRows, sniff } from './skippedRows'
import type { Sniffed } from './skippedRows'
import { literal } from './text'
import { ODD_NUMBER, columnName, readCells } from './workbookCells'
import type { ColumnCells, SheetCells } from './workbookCells'

/** How often a file is tried again with one more option. No file needs all of them, but one with ever longer rows could go on. */
const MAX_TRIES = 12

/** The largest file of which DuckDB is had look at all rows here: it does so in one go, which no interrupt stops. */
const MOST_SAMPLED = 256 * 1024 * 1024
/** How much larger a compressed file is taken to be than it is on the disk: few with rows of data have less in them. */
const UNPACKED = 8
const isLarge = (path: string): boolean => statSync(path).size * (/\.(?:gz|zst)$/i.test(path) ? UNPACKED : 1) > MOST_SAMPLED

/** The most lines above the names of the columns that are taken for a title. */
const MOST_OF_TITLE = 100

/** The options found so far, each with its value as SQL has it, in the order they were found in. */
type Options = Map<string, string>

interface Read {
  names: string[]
  rows: unknown[][]
}

const written = (options: Options): string[] => [...options].map(([name, value]) => `${name} = ${value}`)

/**
 * The options with which DuckDB finds the names of the columns as it does for the preview. Looking at all rows for the
 * types, it takes the first one for names in a file without them in which a column of numbers has a text far down.
 */
const forNames = (options: Options): string[] => written(new Map([...options].filter(([name]) => !['types', 'sample_size'].includes(name))))

/** Has DuckDB look at all rows for the types of the columns, and still take the first one for what the preview takes it for. */
async function allForTypes(connection: DuckDBConnection, path: string, options: Options): Promise<[string, string][]> {
  const { header } = await sniff(connection, path, forNames(options))
  return [['sample_size', '-1'], ['header', String(header)]]
}

/**
 * The names of at least `count` columns as the options have them: those DuckDB has for them, and for the others what it
 * would call them. The line with CREATE TABLE is a comment, in which a name cannot have a line break: without that it can
 * be the name of another, which DuckDB tells no more by capitals than by anything else.
 */
function namesInOptions(columns: readonly { name: string }[], count = columns.length): string[] {
  const names: string[] = []
  const taken = new Set<string>()
  for (let at = 0; at < Math.max(count, columns.length); at++) {
    let name = onOneLine(columns[at]?.name ?? `column${at}`)
    while (taken.has(name.toLowerCase())) name += '_1'
    taken.add(name.toLowerCase())
    names.push(name)
  }
  return names
}

/** Gives the columns these names, which are either in the first row or not in the file, as `header` says. */
const named = (names: string[], header: boolean): [string, string][] => [
  ['names', `[${names.map(literal).join(', ')}]`],
  ['header', String(header)]
]

/** Has DuckDB read a column as one of another type, besides those that it is told of already. */
function asType(options: Options, column: string, type = 'VARCHAR'): void {
  const types = options.get('types')
  const more = `${literal(column)}: '${type}'`
  options.set('types', types === undefined ? `{${more}}` : `${types.slice(0, -1)}, ${more}}`)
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
  // Which it is not where it is in UTF-16: see `findCsvReading`.
  if (NOT_UTF8.test(error) && !options.has('encoding')) return [['encoding', "'latin-1'"]]
  if (NOT_LATIN1.test(error)) return [['encoding', "'windows-1252'"]]
  const padded = options.has('null_padding')
  if (NOT_SNIFFED.test(error)) {
    if (!padded) return [['null_padding', 'true']]
    if (options.has('new_line')) return null
    // In a file from Excel, the rows end as lines do in Windows, and the lines in the names of the columns do not.
    options.delete('null_padding')
    return [['new_line', "'\\r\\n'"]]
  }
  // Several threads cannot tell where a row begins in a file with line breaks in its values.
  if (padded && /does not support null_padding in conjunction with quoted new lines/.test(error)) return [['parallel', 'false']]
  const [, expected, found] = /\nExpected Number of Columns: (\d+) Found: (\d+)/.exec(error) ?? []
  if (found !== undefined) {
    if (!padded) return [['null_padding', 'true']]
    if (Number(found) <= Number(expected)) return null
    // As many rows as are looked at for the names have fewer.
    const { columns, header } = await sniff(connection, path, forNames(options))
    return named(namesInOptions(columns, Number(found)), header)
  }
  if (!error.startsWith('Conversion Error: CSV Error')) return null
  if (!options.has('sample_size')) return allForTypes(connection, path, options)
  // Of a row that DuckDB looked at as one it has no columns for, it did not take the types.
  const column = /\nError when converting column "([^\n]*)"\. Could not convert/.exec(error)?.[1]
  if (column === undefined || options.get('types')?.includes(`${literal(column)}: `)) return options.has('all_varchar') ? null : [['all_varchar', 'true']]
  asType(options, column)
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
      return { names: reader.columnNames(), rows: reader.getRows() }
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

/** That any of the values is as `condition` says, which has them all read as text. */
const ifAny = (condition: string): string => `CASE WHEN bool_or(${condition}) THEN 'VARCHAR' END`
/** What comes after a time with a zone, of which DuckDB keeps no more than the time. */
const WITH_ZONE = ':\\d+(\\.\\d+)?\\s*([-+]\\d|Z|UTC|[A-Za-z_]+/)'
/** More decimals of a second than the six it has, but for zeros, as datetime2 of SQL Server can have. */
const MORE_DECIMALS = ':\\d+\\.\\d{6}\\d*[1-9]'

/**
 * What type a column needs that DuckDB takes for one of a type, or null where it needs none, going by its values as they
 * are in the file: DuckDB rounds a decimal in a column of whole numbers, and cuts off the time of a date, the zeros before
 * a number and the zone of a time, without an error.
 */
const NEEDED: [type: RegExp, (value: string) => string][] = [
  [/INT|^BIGNUM/, (value) => ifAny(`NOT regexp_full_match(${value}, '\\s*-?(0|[1-9]\\d*)\\s*')`)],
  [
    /^DOUBLE$/,
    (value) =>
      ifAny(
        `regexp_matches(${value}, '^\\s*(\\+|-?0[\\dxX])|_') OR ` +
          // From 2^53 on, it does not have every whole number.
          `(regexp_full_match(${value}, '\\s*-?\\d{16,}\\s*') AND abs(TRY_CAST(${value} AS DOUBLE)) >= 9007199254740992)`
      )
  ],
  [/^BOOLEAN$/, (value) => ifAny(`NOT regexp_full_match(${value}, '\\s*[A-Za-z]+\\s*')`)],
  [/^DATE$/, (value) => ifAny(`regexp_matches(${value}, ':|^\\s*\\d+-\\d+-\\d+[ T]+\\d')`)],
  [/^TIME$/, (value) => ifAny(`NOT regexp_full_match(${value}, '[\\d:.\\s]+') OR regexp_matches(${value}, '${MORE_DECIMALS}')`)],
  [
    /^TIMESTAMP$/,
    (value) =>
      `CASE WHEN bool_or(regexp_matches(${value}, '${WITH_ZONE}')) THEN 'VARCHAR' WHEN bool_or(regexp_matches(${value}, '${MORE_DECIMALS}')) THEN ` +
      // Which has nine decimals, but not all years.
      `CASE WHEN bool_or((${value} IS NOT NULL AND TRY_CAST(${value} AS TIMESTAMP_NS) IS NULL) OR regexp_matches(${value}, '\\.\\d{10}')) THEN 'VARCHAR' ELSE 'TIMESTAMP_NS' END END`
  ],
  // One without a zone would get that of this computer.
  [/^TIMESTAMP WITH TIME ZONE$/, (value) => ifAny(`NOT regexp_matches(${value}, '${WITH_ZONE}') OR regexp_matches(${value}, '${MORE_DECIMALS}')`)]
]

/** The columns of a CSV file with values that DuckDB would change to have them in the types it found: the types they need, by their places. */
async function neededTypes(connection: DuckDBConnection, path: string, options: Options, { separator, quote, escape, comment, skipped, header, columns }: Sniffed): Promise<Map<number, string>> {
  const checks = columns.flatMap(({ type }, index) => {
    const needed = NEEDED.find(([types]) => types.test(type))?.[1]
    return needed ? [{ index, sql: needed(`c${index}`) }] : []
  })
  if (checks.length === 0) return new Map()
  // Told all of it, DuckDB does not find out anew how to split the file, which it cannot always with some of it told.
  const asIs: Options = new Map([
    ...[...options].filter(([name]) => !['names', 'types', 'sample_size'].includes(name)),
    ['auto_detect', 'false'],
    ['delim', literal(separator)],
    ['quote', literal(quote)],
    ['escape', literal(escape)],
    ['comment', literal(comment)],
    ['skip', String(skipped)],
    ['header', String(header)],
    ['columns', `{${columns.map((_column, index) => `'c${index}': 'VARCHAR'`).join(', ')}}`]
  ])
  const reader = await connection.runAndReadAll(`SELECT ${checks.map(({ sql }) => sql).join(', ')} FROM ${readerCall(path, written(asIs))}`)
  const [row] = reader.getRows()
  return new Map(checks.flatMap(({ index }, at) => (row[at] === null ? [] : [[index, String(row[at])] as const])))
}

/** Has columns read in the types that they need, by their names, or by other ones where a name cannot be in the options. */
function inNeededTypes(options: Options, { columns, header }: Sniffed, needed: Map<number, string>): void {
  const names = namesInOptions(columns)
  if (!options.has('names') && [...needed.keys()].some((place) => names[place] !== columns[place].name)) {
    for (const [name, value] of named(names, header)) options.set(name, value)
  }
  for (const [place, type] of needed) asType(options, names[place], type)
}

/**
 * Has DuckDB take the first lines of a CSV file for what it took them for in `shown`, where it would not with these options:
 * it finds that out anew with each of them. Gives how it then reads the file.
 */
async function asShown(connection: DuckDBConnection, path: string, options: Options, shown: Sniffed): Promise<Sniffed> {
  const pinned = ({ separator, comment, skipped, header }: Sniffed): [string, string][] => [
    ['delim', delimiter(separator)],
    ['comment', literal(comment)],
    ['skip', String(skipped)],
    ['header', String(header)]
  ]
  const now = await sniff(connection, path, written(options))
  const others = pinned(now)
  const differing = pinned(shown).filter(([, value], at) => value !== others[at][1])
  if (differing.length === 0) return now
  // With some options together, DuckDB finds no way to split the file.
  const then = await sniff(connection, path, written(new Map([...options, ...differing]))).catch(() => null)
  if (then === null) return now
  for (const [name, value] of differing) options.set(name, value)
  return then
}

/** How many rows a file was read to have, by the options as they are written. */
type Counts = Map<string, number>

/**
 * How many lines of a CSV file are in none of the rows that DuckDB reads with these options, or null where the statement
 * with them fails. A line can be a row, or the names, or go on with a value of the one before it. A title is not counted,
 * nor are comments, unless they are rows. `shown` is how the preview is read.
 *
 * What is found one option after the other can have DuckDB take the file for something else once all are together, as it
 * finds out anew with each of them how to read it. So this is asked of those that are offered in the end. Where there is no
 * more time for it, none are known to be lost.
 */
async function linesLost(connection: DuckDBConnection, path: string, options: Options, counts: Counts, shown: Sniffed, stopped: () => boolean): Promise<number | null> {
  const large = isLarge(path)
  // In a large file, the first rows with its types as they are given, but not found from all rows.
  const from = readerCall(path, written(large ? new Map([...options].filter(([name]) => name !== 'sample_size')) : options))
  let rows = counts.get(written(options).join())
  if (rows === undefined) {
    try {
      const reader = await connection.runAndReadAll(large ? `SELECT * FROM ${from} LIMIT ${PREVIEW_ROWS}` : `SELECT count(COLUMNS(*)), count(*) FROM ${from}`)
      rows = large ? 0 : Number(reader.getRows()[0].at(-1))
    } catch (error) {
      // It is right for all that is known, where DuckDB could not get what it needs for the encoding.
      return stopped() || UNKNOWN_ENCODING.test(errorText(error)) ? 0 : null
    }
  }
  // All of a large file is not read once more for this.
  if (large) return 0
  const sniffed = await sniff(connection, path, forNames(options)).catch(() => null)
  if (sniffed === null) return 0
  const { separator, comment, skipped, header, columns } = sniffed
  // Told the names of the columns, DuckDB has as many of them also where it does not split the rows.
  if (options.has('names') && separator !== shown.separator && shown.columns.length > 1) return null
  const begins = comment === '' ? 'false' : `coalesce(starts_with(line, ${literal(comment)}), false)`
  const splits = `contains(line, ${literal(separator)})`
  // A title can have several cells: it is told from rows as it is for the preview.
  const left = skipped === 0 ? null : await readSkippedRows(connection, path, forNames(options)).catch(() => null)
  const cut = left !== null && rowsCutOff(left, { columns, rows: { length: Math.min(rows, PREVIEW_ROWS) } })
  const [filled, marked, split, above] = (await ofLines(
    connection,
    path,
    sniffed,
    (lines) =>
      `SELECT count(line)::INTEGER, count(*) FILTER (${begins})::INTEGER, count(*) FILTER (${begins} AND ${splits})::INTEGER, ` +
      `(SELECT count(line) FILTER (NOT ${begins}${cut ? ` AND NOT ${splits}` : ''})::INTEGER FROM (SELECT line FROM ${lines} LIMIT ${skipped})) FROM ${lines}`,
    written(options)
  ).catch(() => [0, 0, 0, 0])) as [number, number, number, number]
  const lost = filled - above - (areRows(split, marked) ? 0 : marked) - (header ? 1 : 0) - rows
  if (lost <= 0) return 0
  const breaks = await connection
    .runAndReadAll(`SELECT sum(length(COLUMNS(*)::VARCHAR) - length(replace(COLUMNS(*)::VARCHAR, chr(10), ''))) FROM ${from}`)
    .then((reader) => reader.getRows()[0].reduce<number>((all, some) => all + Number(some ?? 0), 0))
  // Those in the options have no line breaks.
  const names = options.has('names') ? shown.columns : columns
  return Math.max(0, lost - breaks - (header ? names.reduce((all, { name }) => all + name.split('\n').length - 1, 0) : 0))
}

/** Whether lines that begin with what DuckDB takes for the start of a comment are rows: most have what separates values in them. */
const areRows = (separated: number, all: number): boolean => separated * 2 > all

/** Whether a value begins with a quote, which is then a part of it. */
const QUOTED = `'^"'`

/**
 * With `options`, what else it takes to read all of a CSV file whose preview is read with them, as in `shown`, or null
 * where that is not known. That was `stopped` for taking too long: it is then taken to do, with what is safe whatever comes further down.
 * Tells `failed` of each error, and `changed` of the columns that DuckDB would read other values in than the file has.
 * How many rows there were with which options is kept in `counts`.
 */
async function readWhole(
  connection: DuckDBConnection,
  path: string,
  options: Options,
  shown: Sniffed,
  stopped: () => boolean,
  { failed, changed, counts }: { failed?: (error: string) => void; changed?: (columns: string[]) => void; counts?: Counts } = {}
): Promise<Options | null> {
  const header = String(shown.header)
  const all = (some: string[]): string => `SELECT count(COLUMNS(*)), bool_or(regexp_matches(COLUMNS(*)::VARCHAR, ${QUOTED})), count(*) FROM ${readerCall(path, some)}`
  const large = isLarge(path)
  /** Whether that is as far as it is gone into, with these options. */
  const enough = (some: Options): boolean => stopped() || (large && some.has('sample_size'))
  let whole = new Map(options)
  let read = await readWith(connection, path, whole, all, () => enough(whole), failed)
  // Quotes that come only after the rows DuckDB looks at are taken for a part of the values, and what separates values in
  // them for that. That they are none is told only where the file is not read with them for what they are.
  if (!enough(whole) && !whole.has('quote') && (read === null || read.rows.some((row) => row.includes(true)))) {
    const quoted = new Map([...options, ['quote', `'"'`], ['header', header]])
    const anew = await readWith(connection, path, quoted, all, () => enough(quoted))
    // There are two for each column, and one for all. A quote that is none can leave the rows as they are, in a single one.
    if (anew && !stopped() && anew.names.length > shown.columns.length * 2) [whole, read] = [quoted, anew]
  }
  if (read && read.rows.length > 0) counts?.set(written(whole).join(), Number(read.rows[0].at(-1)))
  // With these, DuckDB takes the first lines for something else. In another encoding, they are not what they were.
  const more = ['encoding', 'null_padding', 'new_line'].filter((name) => whole.has(name) && !options.has(name))
  if (more.length > 0 && !stopped()) {
    const start: Options = new Map([...options, ...more.map((name): [string, string] => [name, whole.get(name)!])])
    const anew = more.includes('encoding') ? await sniff(connection, path, written(start)) : await asShown(connection, path, start, shown)
    return readWhole(connection, path, start, anew, stopped, { failed, changed, counts })
  }
  if (read === null && !enough(whole)) return null
  // What the first rows are of, all others are read as: what that changes is no error. Where it cannot be told, it is taken
  // to be so. There is no row where DuckDB lacks what it needs for the encoding.
  const looked = whole.has('sample_size')
  if (!stopped() && (large || !looked) && read?.names.length !== 0) {
    // As it is shown, but for what was found on the way.
    const first = whole.size === options.size ? shown : await sniff(connection, path, forNames(whole)).catch(() => shown)
    const needed = await neededTypes(connection, path, whole, first).catch(() => null)
    // Another type than text is one that keeps the values. In place of text there may be one too, which DuckDB finds from all rows.
    const kept = needed !== null && [...needed.values()].every((type) => type !== 'VARCHAR')
    if (!kept) whole.set('sample_size', '-1').set('header', header)
    if (needed !== null && needed.size > 0) {
      if (!looked) changed?.([...needed.keys()].map((place) => first.columns[place].name))
      // In a large file, that is not looked for.
      if (large || kept) inNeededTypes(whole, first, needed)
    }
  }
  if (enough(whole)) {
    if (!whole.has('sample_size')) whole.set('sample_size', '-1')
    if (!whole.has('header')) whole.set('header', header)
    if (!whole.has('comment')) whole.set('comment', literal(shown.comment))
    if (shown.skipped > 0) whole.set('skip', String(shown.skipped))
    return whole
  }
  if (!whole.has('sample_size')) return whole
  // What DuckDB takes for a comment or a title, it finds out from as many rows as the types.
  const then = await asShown(connection, path, whole, shown).catch(() => null)
  if (then === null) return whole
  // Not all that is changed has DuckDB find another type, as a time with a zone among others without one.
  inNeededTypes(whole, then, await neededTypes(connection, path, whole, then).catch(() => new Map<number, string>()))
  return whole
}

/** What DuckDB leaves out of a CSV file as comments, or null for nothing. `lost` says that it is more than comments: rows, or parts of values. */
async function readComments(connection: DuckDBConnection, path: string, options: Options, sniffed: Sniffed): Promise<{ mark: string; said: string; lost: boolean } | null> {
  const { comment, separator, quote } = sniffed
  if (comment === '') return null
  const mark = literal(comment)
  // What is in quotes is no comment.
  const bare = quote === '' ? 'line' : `regexp_replace(line, ${literal(`${quote}[^${quote}]*${quote}`)}, '', 'g')`
  const [whole, separated, cut] = (await ofLines(
    connection,
    path,
    sniffed,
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
  return { mark: comment, said: `DuckDB took ${comment} for the start of a comment, and left out ${left.join(' and ')}.`, lost: cut > 0 || areRows(separated, whole ?? 0) }
}

const AS_ROWS = "With comment = '' and null_padding = true, it reads them as rows."

/**
 * How many lines are above the names of the columns, as a title, in a CSV file that is read with its short rows filled:
 * DuckDB then takes the title for the first of the names. None where they could be rows, as with nothing but texts below.
 */
async function linesOfTitle(connection: DuckDBConnection, path: string, options: Options): Promise<number> {
  const sniffed = await sniff(connection, path, forNames(options))
  if (sniffed.skipped > 0) return 0
  const [lines] = (await ofLines(connection, path, sniffed, (all) => `SELECT list(line) FROM (SELECT line FROM ${all} LIMIT ${MOST_OF_TITLE + 1})`, written(options))) as [{ items: (string | null)[] }]
  const above = lines.items.findIndex((line) => line?.includes(sniffed.separator))
  // What is in quotes can go on in the next line, as a name with a line break in it.
  if (above <= 0 || lines.items.slice(0, above).some((line) => line?.includes('"'))) return 0
  const below = await sniff(connection, path, forNames(new Map([...options, ['skip', String(above)]])))
  return below.header && firstRowNote(below).length === 0 ? above : 0
}

/**
 * Whether DuckDB splits the rows of a CSV file at what is in the quotes, which it may where one of them differs in length, as
 * they all have as much of that. It then takes one of them for the names.
 */
async function splitsQuoted(connection: DuckDBConnection, path: string, options: Options, { columns }: Sniffed): Promise<boolean> {
  if (!columns.some(({ name }) => name.includes('"'))) return false
  const quoted = await sniff(connection, path, written(new Map([...options, ['null_padding', 'true'], ['quote', `'"'`]]))).catch(() => null)
  return quoted !== null && quoted.columns.length > columns.length
}

/** The options with which a CSV file is read, starting from these: see `findReading`. */
async function findCsvReading(connection: DuckDBConnection, path: string, start: Options, stopped: () => boolean): Promise<FileReading | null> {
  // Told by how the file begins: DuckDB can read it as if it were in UTF-8, and any file as if it were in latin-1.
  const wide = utf16Of(path)
  if (wide === 'other') return null
  let options: Options = new Map([...start, ...(wide === null ? [] : [['encoding', "'utf-16'"] as const])])
  const preview = (some: string[]): string => `SELECT * FROM ${readerCall(path, some)} LIMIT ${PREVIEW_ROWS}`
  let read = await readWith(connection, path, options, preview, stopped)
  // One with a single column still was not split. One that is read without any option had nothing in its way.
  if (read === null || (start.has('null_padding') && read.names.length === 1) || options.size === 0) return null
  // The names are not known where DuckDB lacks what it needs for the encoding.
  if (read.names.length === 0) return { options: written(options), whole: true }
  /** The options before each one that was added, to go back to where all of them together do not do. */
  const before: Options[] = []
  /** Reads it with one more option, unless that does not do. What it took to read it so far, it still takes. */
  const also = async (name: string, value: string, better: (anew: Read) => boolean): Promise<void> => {
    const more = new Map([...options, [name, value]])
    const anew = await readWith(connection, path, more, preview, stopped)
    if (!anew || !better(anew) || [...options.keys()].some((each) => !more.has(each))) return
    before.unshift(options)
    ;[options, read] = [more, anew]
  }
  const sniffed = (some = options): Promise<Sniffed | null> => sniff(connection, path, forNames(some)).catch(() => null)
  const comments = new Map<string, ReturnType<typeof readComments>>()
  /** What is left out as comments with these options, for which all lines are looked at, once. */
  const commentsWith = (some: Options): ReturnType<typeof readComments> => {
    const known = comments.get(forNames(some).join())
    if (known) return known
    const asked = some.has('comment') ? Promise.resolve(null) : sniffed(some).then((shown) => shown && readComments(connection, path, some, shown)).catch(() => null)
    comments.set(forNames(some).join(), asked)
    return asked
  }
  // What was in the way of reading it need not be all: once it is read, rows can be missing from it, or not be split.
  if ((await commentsWith(options))?.lost) await also('comment', "''", () => true)
  const found = options.size
  const shown = await sniffed()
  const separator = shown && (await otherSeparator(connection, path, forNames(options), shown).catch(() => null))
  if (separator !== null) {
    if (!options.has('null_padding')) await also('null_padding', 'true', (anew) => anew.names.length > 1)
    await also('delim', delimiter(separator), (anew) => anew.names.length > 1)
  }
  if (!options.has('null_padding')) {
    const { names, rows } = read
    const left = await readSkippedRows(connection, path, written(options)).catch(() => null)
    const cut = oneColumnOnly(names, rows) || (left !== null && rowsCutOff(left, { columns: names, rows }))
    if (cut || (await sniffed().then((shown) => shown !== null && splitsQuoted(connection, path, options, shown)).catch(() => false))) await also('null_padding', 'true', (anew) => anew.names.length > 1)
  }
  if (options.has('null_padding')) {
    const { names } = read
    const above = await linesOfTitle(connection, path, options).catch(() => 0)
    if (above > 0) await also('skip', String(above), (anew) => anew.names.length >= names.length)
  }
  // Filling the rows, DuckDB may take the quotes around values for a part of them, and the line breaks in them for the ends
  // of rows.
  if (options.has('null_padding') && !options.has('quote')) {
    const { names, rows } = read
    const have = (is: (text: string) => boolean): boolean => [names, ...rows].some((row) => row.some((value) => typeof value === 'string' && is(value)))
    const around = have((text) => text.startsWith('"'))
    // Or it splits the values in them.
    if (around || have((text) => text.includes('"'))) await also('quote', `'"'`, (anew) => (around ? anew.names.length >= names.length : anew.names.length > names.length))
  }
  // With these, DuckDB may take a row for a comment that it did not before.
  if (options.size > found && (await commentsWith(options))?.lost) {
    const { names } = read
    await also('comment', "''", (anew) => anew.names.length >= names.length)
  }
  const counts: Counts = new Map()
  /** What there is to know of how it is read with these options. */
  const notesOf = async (some: Options): Promise<string[]> => {
    const left = await readSkippedRows(connection, path, forNames(some)).catch(() => null)
    const asComments = await commentsWith(some)
    return [...(asComments ? [`${asComments.said} ${AS_ROWS}`] : []), ...(left?.notes ?? [])]
  }
  // Asked for first, as there may be no time for it later.
  let notes = await notesOf(options)
  let whole: Options | null = null
  let fewest = Infinity
  // With all of them, and where that fails or loses lines, with those before.
  for (const some of [options, ...before, ...(options.has('null_padding') ? [] : [new Map([...options, ['null_padding', 'true']])])]) {
    const shown = await sniffed(some)
    const all = (shown && (await readWhole(connection, path, some, shown, stopped, { counts }).catch(() => null))) ?? (stopped() ? some : null)
    const lost = stopped() ? 0 : all && (await linesLost(connection, path, all, counts, shown!, stopped).catch(() => 0))
    if (all === null || lost === null || lost >= fewest) continue
    ;[whole, fewest] = [all, lost]
    if (lost === 0) break
  }
  // The comments are of the options that are given.
  if (whole !== null && !stopped() && forNames(whole).join() !== forNames(options).join()) notes = await notesOf(whole)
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

/** What separates values, as it is called in a sentence. */
const NAMED_SEPARATORS: Record<string, string> = { ',': 'commas', ';': 'semicolons', '\t': 'tabs' }

/** What a CSV file that DuckDB reads has that is not in its preview: see `FileKeeping`. */
async function findInCsv(connection: DuckDBConnection, path: string, stopped: () => boolean): Promise<FileKeeping | null> {
  const notes: string[] = []
  if (utf16Of(path) !== null) {
    return { notes: [], lacks: 'it is in UTF-16, and was read as if it were not', reading: await findCsvReading(connection, path, new Map(), stopped) }
  }
  const shown = await sniff(connection, path)
  const comments = await readComments(connection, path, new Map(), shown)
  if (comments?.lost) {
    const plain: Options = new Map([['comment', "''"]])
    const names = await connection.runAndReadAll(`SELECT * FROM ${readerCall(path, written(plain))} LIMIT 0`).then(
      (reader) => reader.columnCount,
      () => 1
    )
    const reading = await findCsvReading(connection, path, names > 1 ? plain : new Map([...plain, ['null_padding', 'true']]), stopped)
    const kept = reading?.whole && reading.options.includes("comment = ''") ? ["With comment = '', as in the line with CREATE TABLE, it reads them."] : []
    return { notes: [comments.said, ...kept], lacks: `what comes after a ${comments.mark} was left out, as if it were a comment`, reading }
  }
  if (comments) notes.push(`${comments.said} ${AS_ROWS}`)
  if (await splitsQuoted(connection, path, new Map(), shown)) {
    return { notes, lacks: 'its rows were split inside of quotes, as they differ in length', reading: await findCsvReading(connection, path, new Map([['null_padding', 'true']]), stopped) }
  }
  const separator = await otherSeparator(connection, path, [], shown).catch(() => null)
  if (separator !== null) {
    const split: Options = new Map([['delim', delimiter(separator)]])
    // Where one is enough, no row that DuckDB looks at is longer or shorter.
    const even = await sniff(connection, path, written(split)).then(({ skipped, columns }) => skipped === 0 && columns.length > 1, () => false)
    const reading = await findCsvReading(connection, path, even ? split : new Map([['null_padding', 'true'], ...split]), stopped)
    if (reading !== null) return { notes, lacks: `its rows were split at ${NAMED_SEPARATORS[shown.separator] ?? shown.separator}, and not at ${NAMED_SEPARATORS[separator] ?? separator}`, reading }
  }
  let odd: string | undefined
  let changedColumns: string[] = []
  const counts: Counts = new Map()
  let whole = await readWhole(connection, path, new Map(), shown, stopped, {
    failed: (error) => {
      odd ??= /^Invalid Input Error: CSV Error on Line: (\d+)\n[^]*\nExpected Number of Columns: \d+ Found: \d+/.exec(error)?.[1]
    },
    changed: (columns) => (changedColumns = columns),
    counts
  })
  // As it is offered, it has to have as much as without any options, where that reads all of it.
  if (whole !== null && whole.size > 0 && !stopped()) {
    const lost = await linesLost(connection, path, whole, counts, shown, stopped).catch(() => 0)
    const plain: Options = new Map()
    if (lost !== 0 && counts.has('')) {
      const without = await linesLost(connection, path, plain, counts, shown, stopped).catch(() => 0)
      if (lost === null || (!stopped() && without !== null && without < lost)) whole = plain
    } else if (lost === null) whole = null
  }
  if (changedColumns.length > 0) {
    notes.push(
      `DuckDB changes values in ${inColumns(changedColumns)} to fit the type it takes the ${changedColumns.length === 1 ? 'column' : 'columns'} for, as it rounds decimals that come after whole numbers.` +
        (whole === null || whole.size === 0 ? '' : ' To read all of the file with the query, give it the options of the line with CREATE TABLE.')
    )
  }
  if (whole === null) return odd === undefined && notes.length === 0 ? null : { notes: [...notes, ...(odd === undefined ? [] : [`Line ${odd} has more or fewer values than those before it, so all of the file is not read as it is.`])] }
  if (whole.has('null_padding') && odd !== undefined) {
    notes.push(`Line ${odd} has more or fewer values than those before it. With null_padding = true, as in the line with CREATE TABLE, short rows are filled with NULL.`)
  }
  if (whole.size === 0) return notes.length === 0 ? null : { notes }
  return { notes, reading: { options: written(whole), whole: true } }
}

const allTexts = (cells: SheetCells['head'][number]['cells']): boolean => [...cells.values()].every(({ kind }) => kind === 'text')
/** Whether a row of a sheet has names for columns: nothing but texts, and more than the one of a title. */
const hasNames = (cells: SheetCells['head'][number]['cells']): boolean => cells.size > 1 && allTexts(cells)

/** The part of a sheet that has all its cells, but for a title above a table, and whether it begins with names for the columns. */
function allCells({ head, left, right, lastRow }: SheetCells): { range: string; from: number; header: boolean; above: number } {
  // A row that goes as far as any, of names, with nothing but a single cell in each of those above it.
  const names = head.findIndex(({ cells }) => hasNames(cells) && cells.has(left) && cells.has(right))
  // Under them is a table: a note beside one of the texts of a single column is not the name of anything. A table has more
  // than texts, or more than one cell in most of its rows, or in as many as there are lines above it where many are empty.
  const below = head.slice(names + 1)
  const wide = below.filter(({ cells }) => cells.size > 1).length
  const isTable = below.some(({ cells }) => !allTexts(cells)) || (wide > 0 && (wide * 2 >= below.length || wide >= names))
  const start = names > 0 && isTable && head.slice(0, names).every(({ cells }) => cells.size === 1) ? names : 0
  const { row, cells } = head[start]
  return { range: `${columnName(left)}${row}:${columnName(right)}${lastRow}`, from: row, header: allTexts(cells) && (start > 0 || lastRow > row), above: start }
}

/** The day that Excel counts the days from, and the one it does in a workbook that has them from 1904, as those of Excel for Mac once did. */
const FIRST_DAY = '1899-12-30'
const FIRST_DAY_1904 = '1904-01-01'
/** How many days are between them. */
const DAYS_TO_1904 = 1462

/**
 * What a column is turned into that has dates which DuckDB gives as numbers, where all numbers in it are dates, or one with
 * nothing but TRUE and FALSE, or one of dates that DuckDB counts from the wrong day, which it does not where they are
 * written as dates. Null where there is nothing to turn, or that would turn something else too. `column` is how SQL calls it.
 */
function turned(column: string, type: string, cells: ColumnCells, from1904: boolean): string | null {
  const { number, day, moment, other, early, written: asDates, text, boolean } = cells
  if (type === 'DATE') return from1904 && asDates === 0 ? `${column} + ${DAYS_TO_1904}` : null
  if (type.startsWith('TIMESTAMP')) return from1904 && asDates === 0 ? `${column} + to_days(${DAYS_TO_1904})` : null
  if (day + moment > 0 && number + other + early + boolean === 0 && type !== 'TIME') {
    const first = from1904 ? FIRST_DAY_1904 : FIRST_DAY
    const value = type === 'VARCHAR' ? `TRY_CAST(${column} AS DOUBLE)` : column
    const date = moment > 0 ? `TIMESTAMP '${first}' + to_seconds(round(${value} * 86400))` : `DATE '${first}' + ${value}::INTEGER`
    return text + asDates > 0 ? `coalesce((${date})::VARCHAR, ${column})` : date
  }
  return boolean > 0 && number + day + moment + other + early + asDates + text === 0 && type !== 'BOOLEAN' ? `${column}::INTEGER = 1` : null
}

/** A column of a workbook by its place among those that are read, and its cells below the names of the columns. */
interface Counted {
  place: number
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
  counts: Counted[]
): Promise<string[]> {
  const checks = counts.flatMap(({ place, count: { number, day, moment, other, early, boolean, text, odd } }) => {
    const { name, type } = columns[place]
    if (text === 0 || !/^(?:DOUBLE|DATE|TIME)/.test(type)) return []
    if (type === 'DOUBLE') return [{ name, sql: `regexp_matches(${quotedName(name)}, ${literal(ODD_NUMBER.source)})`, numbers: odd }]
    return [{ name, sql: `TRY_CAST(${quotedName(name)} AS DOUBLE) IS NOT NULL`, numbers: number + day + moment + other + early + boolean }]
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
  // Without names, DuckDB calls the columns by their first cells, or by their letters alone where it is told that there are none.
  const header = options.get('header')
  const rows = (header === undefined ? columns[0]?.name === `${columnName(first)}${from}` : header === 'false') ? from : from + 1
  const counts: Counted[] = [...(cells?.columnsFrom(rows) ?? [])].flatMap(([column, count]) => {
    const place = column - first
    return columns[place] === undefined ? [] : [{ place, count }]
  })
  // Texts in the first row can be names or not, also where it is told here that they are.
  if (header === 'true') notes.push(...firstRowNote({ header: true, columns }))
  if (cells && !options.has('all_varchar')) {
    const asNumbers = await textsAsNumbers(connection, path, options, columns, counts).catch(() => [])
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
  const from1900: string[] = []
  const tooEarly: string[] = []
  const someTooEarly: string[] = []
  for (const { place, count } of counts) {
    const { name, type } = columns[place]
    const dated = /^(?:DATE|TIME)/.test(type)
    const dates = count.day + count.moment > 0 && !dated
    if (dated && count.number > 0) days.push(name)
    if (type === 'DATE' && count.moment + count.other > 0) times.push(name)
    if (type === 'TIME' && count.day + count.moment > 0) timesOnly.push(name)
    if (count.early > 0 && type !== 'TIME') from1900.push(name)
    let change = turned(quotedName(name), type, count, from1904)
    if (change !== null && dated) tooEarly.push(name)
    else if (from1904 && dated && type !== 'TIME' && count.day + count.moment > 0) someTooEarly.push(name)
    // A text that looks like a number would be turned too.
    if (change !== null && dates && count.text > 0) {
      const like = await connection
        .runAndReadAll(`SELECT count(TRY_CAST(${quotedName(name)} AS DOUBLE))::INTEGER FROM ${readerCall(path, written(options))}`)
        .then((reader) => reader.getRows()[0][0], () => null)
      if (like !== count.day + count.moment) change = null
    }
    if (change !== null) select.set(place, change)
    if (dates) (change === null ? numbers : turnedDates).push(name)
    else if (count.other + count.early > 0 && !dated) numbers.push(name)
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
    ...(tooEarly.length > 0 ? [`This workbook counts its days from 1904, which DuckDB does not know: REPLACE makes the dates in ${inColumns(tooEarly)} four years later, as they are in Excel.`] : []),
    ...(someTooEarly.length > 0
      ? [`This workbook counts its days from 1904, which DuckDB does not know: some of the dates in ${inColumns(someTooEarly)} are four years too early. Those that are not stored as numbers are right.`]
      : []),
    ...(from1900.length > 0 ? [`Dates before 1 March 1900 in ${inColumns(from1900)} are a day earlier than in Excel, which has a 29 February 1900.`] : []),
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
    lacks = turnedDates.length > 0 ? 'dates in it were read as numbers' : tooEarly.length > 0 ? 'dates in it were read four years too early' : 'TRUE and FALSE in it were read as 1 and 0'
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
