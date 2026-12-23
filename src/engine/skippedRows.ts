/** The rows at the start of a CSV file that DuckDB leaves out without a word. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { SEPARATORS, literalPattern } from '../shared/files'
import type { SkippedRows } from '../shared/protocol'
import { errorText, plural } from '../shared/text'
import { NOT_LATIN1, NOT_UTF8 } from './sqlServerHints'
import { literal } from './text'

/** What is given to the reader for the lines of a file in an encoding that is not known: each is tried where the one before does not do. */
const LINE_ENCODINGS = [
  '',
  ", encoding = 'latin-1'",
  ", encoding = 'windows-1252'",
  // Without the extension for that, the lines with letters that are not ASCII are missing, and the others are there.
  ', ignore_errors = true'
]

/**
 * What a query gives for the lines of a text file, each read whole into `line`. A file with the separator given for that in
 * it, which is no text, is not one of rows. DuckDB reads some of a file that is not in UTF-8 without the option for it,
 * where the letters in question are in rows that it leaves out. The encoding is taken from the options where it is there.
 * Not all lines need end as the rows do: those in the values of a file from Excel do not.
 */
export async function ofLines(connection: DuckDBConnection, path: string, { lineEnd }: Pick<Sniffed, 'lineEnd'>, query: (lines: string) => string, options: readonly string[] = []): Promise<unknown[]> {
  const known = options.find((option) => option.startsWith('encoding'))
  const encodings = known === undefined ? LINE_ENCODINGS : [`, ${known}`]
  for (const [at, encoding] of encodings.entries()) {
    const lines =
      `system.main.read_csv(${literal(literalPattern(path))}, auto_detect = false, header = false, columns = {'line': 'VARCHAR'}, ` +
      `delim = e'\\x1f', quote = '', escape = '', strict_mode = false, new_line = ${literal(lineEnd)}${encoding})`
    try {
      return (await connection.runAndReadAll(query(lines))).getRows()[0]
    } catch (error) {
      const text = errorText(error)
      if (at === encodings.length - 1 || (at < 2 && !NOT_UTF8.test(text) && !NOT_LATIN1.test(text))) throw error
    }
  }
  return []
}

/** How DuckDB reads a CSV file, as it finds out by itself. */
export interface Sniffed {
  separator: string
  /** The quote around values, what is before a quote in them and the start of comments, each empty where it found none. */
  quote: string
  escape: string
  comment: string
  /** What is at the ends of the rows, as an option of the reader has it. */
  lineEnd: string
  skipped: number
  header: boolean
  columns: { name: string; type: string }[]
}

export async function sniff(connection: DuckDBConnection, path: string, options: readonly string[] = []): Promise<Sniffed> {
  const reader = await connection.runAndReadAll(
    'SELECT Delimiter, Quote, Escape, Comment, NewLineDelimiter, SkipRows::INTEGER, HasHeader, list_transform("Columns", lambda each: each.name)::JSON::VARCHAR, ' +
      `list_transform("Columns", lambda each: each.type)::JSON::VARCHAR FROM system.main.sniff_csv(${[literal(literalPattern(path)), ...options].join(', ')})`
  )
  const [separator, quote, escape, comment, lineEnd, skipped, header, names, types] = reader.getRows()[0] as [string, string, string, string, string, number, boolean, string, string]
  const given = (character: string): string => (character === '(empty)' ? '' : character)
  const kinds = JSON.parse(types) as string[]
  return {
    separator,
    quote: given(quote),
    escape: given(escape),
    comment: given(comment),
    lineEnd,
    skipped,
    header,
    columns: (JSON.parse(names) as string[]).map((name, index) => ({ name, type: kinds[index] }))
  }
}

/** A separator as an option of the reader has it. A tab is written, as the comment with CREATE TABLE has no room for one. */
export const delimiter = (separator: string): string => (separator === '\t' ? "'\\t'" : literal(separator))

/** How many lines at the start of a file are looked at for what separates the values in them. */
const LINES_LOOKED_AT = 1000

/**
 * What separates the values of a CSV file that DuckDB splits at something else, or null where that is not so. DuckDB goes
 * by what all rows have as many of: where some are longer than others, that can be the commas of decimals, as in `1;0,50`.
 * It is told by the names of the columns, which have none of those: DuckDB takes them for a title, or for a single name.
 */
export async function otherSeparator(connection: DuckDBConnection, path: string, options: readonly string[], sniffed: Sniffed): Promise<string | null> {
  const { separator, skipped, header, columns, comment } = sniffed
  // Whether one column is to be split is another question: see `oneColumnOnly`.
  if (columns.length === 1 || options.some((option) => option.startsWith('delim'))) return null
  const others = SEPARATORS.filter((each) => each !== separator)
  // Most files are done with here: nothing is left out, and the names are neither whole lines nor made up after a title.
  const madeUp = columns.slice(1).every(({ name }, at) => name === `column${at + 1}`)
  if (skipped === 0 && !(header && (madeUp || columns.some(({ name }) => others.some((other) => name.includes(other)))))) return null
  const [found] = (await ofLines(connection, path, sniffed, (lines) => `SELECT list(line) FROM (SELECT line FROM ${lines} LIMIT ${skipped + LINES_LOOKED_AT})`, options)) as [{ items: (string | null)[] } | null]
  // What is in quotes separates nothing.
  const lines = (found?.items ?? []).map((line) => line?.replace(/"[^"]*"/g, '""') ?? '')
  const filled = lines.filter((line) => line !== '')
  const above = lines.slice(0, skipped)
  // The names, or the first row, as DuckDB has them. A title that it takes for the names says nothing of what is below it.
  const first = header && madeUp ? undefined : lines.slice(skipped).find((line) => line.includes(separator) && (comment === '' || !line.startsWith(comment)))
  for (const other of others) {
    // DuckDB is right about it then, and the other one is a part of the title and of texts.
    if (first !== undefined && !first.includes(other)) continue
    if (filled.filter((line) => line.includes(other)).length * 2 <= filled.length) continue
    // The names are in the first line that is split at all, or right above what DuckDB begins with.
    const names = [(header ? lines : above).find((line) => line.includes(other) || line.includes(separator)), above.findLast((line) => line !== '')]
    // A tab is hardly ever in a text.
    if (other !== '\t' && !names.some((line) => line?.includes(other) && !line.includes(separator))) continue
    const given = options.filter((option) => !option.startsWith('null_padding'))
    const split = await sniff(connection, path, [...given, 'null_padding = true', `delim = ${delimiter(other)}`]).catch(() => null)
    if (split !== null && split.columns.length >= columns.length) return other
  }
  return null
}

/** A name that a value would be rather than a column: a number, or a date. */
const LIKE_A_VALUE = /^[-+]?[\d.,]*\d(?:e[-+]?\d+)?$|^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}/i

/**
 * Said where the names of the columns may be a row like the others, which is then not among the rows: where all columns are
 * of text, by which DuckDB cannot tell, or a name looks like a value.
 */
export function firstRowNote({ header, columns }: Pick<Sniffed, 'header' | 'columns'>): string[] {
  if (!header || !columns.some(({ name }) => LIKE_A_VALUE.test(name)) && columns.some(({ type }) => type !== 'VARCHAR')) return []
  return ['DuckDB took the first line for the names of the columns, and not for a row. If it is a row, both statements need header = false.']
}

/**
 * How many rows DuckDB leaves out at the start of a CSV file, and whether it found names for the columns after them.
 * It begins at the row from which on all have as many values, which is right where there is a title above them. Where
 * the last row is too long, all rows before it are left out. So those left out are counted only where most have the
 * separator in them that it found, from the first that has it on, as rows have and a title or a comment seldom has: else
 * the answer is 0, and that there is something above the rows is only noted.
 *
 * Only what DuckDB looks at to find out how to read a file is read of it, as for the preview itself.
 */
export async function readSkippedRows(connection: DuckDBConnection, path: string, options: readonly string[] = []): Promise<SkippedRows> {
  const sniffed = await sniff(connection, path, options)
  const { separator, skipped, header, comment } = sniffed
  // What is above the rows is then no title, and what is taken for names are none.
  if ((await otherSeparator(connection, path, options, sniffed)) !== null) return { rows: 0, header }
  // Comments are not among those it says it left out. A blank line, which is NULL here, is.
  const row = comment === '' ? 'true' : `NOT coalesce(starts_with(line, ${literal(comment)}), false)`
  const [separated, filled, read] =
    skipped === 0
      ? [0, 0, 0]
      : ((await ofLines(
          connection,
          path,
          sniffed,
          (lines) =>
            `SELECT count(*) FILTER (separated)::INTEGER, count(*) FILTER (regexp_matches(line, '\\S'))::INTEGER, count(*) FILTER (begun)::INTEGER ` +
            `FROM (SELECT line, separated, bool_or(separated) OVER (ROWS UNBOUNDED PRECEDING) AS begun ` +
            `FROM (SELECT line, contains(line, ${literal(separator)}) AS separated FROM ${lines} WHERE ${row} LIMIT ${skipped}))`,
          options
        )) as [number, number, number])
  const rows = separated * 2 > read ? skipped : 0
  // Said of rows too, which can be taken for a title of several cells: see `rowsCutOff`.
  const skip = options.find((option) => option.startsWith('skip'))
  const above =
    filled === 0 || (rows > 0 && !header)
      ? []
      : [`${skip === undefined ? 'DuckDB left out' : `${skip} leaves out`} what is above the ${header ? 'names of the columns' : 'rows'}, as a title: ${plural(filled, 'line')}.`]
  const notes = [...above, ...firstRowNote(sniffed)]
  return { rows, header, ...(notes.length > 0 ? { notes } : {}) }
}
