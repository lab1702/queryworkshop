/** How a data file can be read that DuckDB does not read as it is, or not all of. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { PREVIEW_ROWS, fileKind, literalPattern, readerCall, wholeReaderCall } from '../shared/files'
import type { FileReading } from '../shared/protocol'
import { errorText } from './errors'
import { NOT_LATIN1, NOT_SNIFFED, NOT_UTF8, UNKNOWN_ENCODING, UNREAD_CELL, inUtf16 } from './sqlServerHints'
import { literal } from './text'

/** How often a file is tried again with one more option. No file needs all of them, but one with ever longer rows could go on. */
const MAX_TRIES = 12

/** The options found so far, each with its value as SQL has it, in the order they were found in. */
type Options = Map<string, string>

interface Read {
  names: string[]
  rows: unknown[][]
}

const written = (options: Options): string[] => [...options].map(([name, value]) => `${name} = ${value}`)

/**
 * What says how a CSV file is to be read that has rows with more values than the first ones, which DuckDB does not make
 * room for: the names of all its columns, as DuckDB would name those that have none. `count` is how many are known to be.
 */
async function namesFor(connection: DuckDBConnection, path: string, options: Options, count: number): Promise<[string, string][]> {
  const plain = new Map([...options].filter(([name]) => name !== 'names' && name !== 'header'))
  const reader = await connection.runAndReadAll(`SELECT * FROM ${readerCall(path, written(plain))} LIMIT 0`)
  const names = reader.columnNames()
  const sniffed = await connection.runAndReadAll(
    `SELECT HasHeader FROM system.main.sniff_csv(${[literal(literalPattern(path)), ...written(plain)].join(', ')})`
  )
  while (names.length < count) {
    let name = `column${names.length}`
    while (names.includes(name)) name += '_1'
    names.push(name)
  }
  // Given names, DuckDB takes the first row for one of names whether or not it is.
  return [
    ['names', `[${names.map(literal).join(', ')}]`],
    ['header', String((sniffed.getRows() as [[boolean]])[0][0])]
  ]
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
  if (NOT_SNIFFED.test(error)) return padded ? null : [['null_padding', 'true']]
  // Several threads cannot tell where a row begins in a file with line breaks in its values.
  if (padded && /does not support null_padding in conjunction with quoted new lines/.test(error)) return [['parallel', 'false']]
  const [, expected, found] = /\nExpected Number of Columns: (\d+) Found: (\d+)/.exec(error) ?? []
  if (found !== undefined) {
    if (!padded) return [['null_padding', 'true']]
    return Number(found) > Number(expected) ? namesFor(connection, path, options, Number(found)) : null
  }
  if (!error.startsWith('Conversion Error: CSV Error')) return null
  // Only for the preview: all of the file is always read so.
  if (!options.has('sample_size')) return [['sample_size', '-1']]
  // Of a row that DuckDB looked at as one it has no columns for, it did not take the types.
  const column = /\nError when converting column "([^\n]*)"\. Could not convert/.exec(error)?.[1]
  const type = column === undefined ? '' : `${literal(column)}: 'VARCHAR'`
  const types = options.get('types')
  if (type === '' || types?.includes(type)) return null
  return [['types', types === undefined ? `{${type}}` : `${types.slice(0, -1)}, ${type}}`]]
}

/**
 * Runs what `query` gives for the options, with more of them for as long as it fails for something that one does something
 * about. Gives what was read, or null when it could not be. Adds what it found to `options`.
 */
async function readWith(
  connection: DuckDBConnection,
  path: string,
  options: Options,
  query: (options: string[]) => string,
  stopped: () => boolean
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
 * The options with which a file is read that is not without them, or null when none are known. `padded` says that it was
 * read, but its rows not split, or some left out, as they differ in length: that they are filled is where it then starts.
 *
 * They are tried on the file, first for the rows of a preview and then for all of it, as what is in the way of keeping
 * it as a table may come later. `stopped` says whether that was given up for taking too long: they are then taken to do.
 */
export async function findReading(connection: DuckDBConnection, path: string, padded: boolean, stopped: () => boolean): Promise<FileReading | null> {
  let options: Options = new Map(padded ? [['null_padding', 'true']] : [])
  const preview = (some: string[]): string => `SELECT * FROM ${readerCall(path, some)} LIMIT ${PREVIEW_ROWS}`
  const read = await readWith(connection, path, options, preview, stopped)
  // One with a single column still was not split. One that is read without any option had nothing in its way.
  if (read === null || (padded && read.names.length === 1) || options.size === 0) return null
  // Filling the rows, DuckDB may take the quotes around values for a part of them, and the line breaks in them for the ends
  // of rows. That they are none is told only where the file is not read with them for what they are.
  if (options.has('null_padding') && read.rows.some((row) => row.some((value) => typeof value === 'string' && value.startsWith('"')))) {
    const quoted = new Map([...options, ['quote', `'"'`]])
    const anew = await readWith(connection, path, quoted, preview, stopped)
    if (anew && anew.names.length >= read.names.length) options = quoted
  }
  const forPreview = written(options)
  const all = (some: string[]): string => `SELECT count(COLUMNS(*)) FROM ${wholeReaderCall(path, some)}`
  // A copy: what was found last may not do either.
  const forAll = new Map(options)
  const whole = (await readWith(connection, path, forAll, all, stopped)) !== null || stopped()
  return whole ? { options: written(forAll), whole } : { options: forPreview, whole }
}

/** Whether there is nothing in a text file but blanks, or nothing at all. It is read only as far as the first line with more. */
export async function isBlank(connection: DuckDBConnection, path: string): Promise<boolean> {
  const reader = await connection.runAndReadAll(
    `SELECT 1 FROM system.main.read_csv(${literal(literalPattern(path))}, auto_detect = false, header = false, columns = {'line': 'VARCHAR'}, ` +
      `delim = e'\\x1f', quote = '', escape = '') WHERE regexp_matches(line, '\\S') LIMIT 1`
  )
  return reader.currentRowCount === 0
}
