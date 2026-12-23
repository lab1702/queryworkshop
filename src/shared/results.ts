/**
 * Result rows as text: for the clipboard, and for the files Save Results As
 * writes. Works on the values the grid holds, so what is copied or saved is
 * what the grid shows.
 */
import type { CellValue, ColumnInfo, ExportResult, NumberShape, ResultNumber } from './protocol'
import { plural } from './text'

/** The formats written as text, from the rows in the grid. `ndjson` is JSON with one row to a line and nothing around them. */
export type TextFormat = 'csv' | 'tsv' | 'json' | 'ndjson'
/** Parquet is written by DuckDB itself. */
export type ExportFormat = TextFormat | 'parquet'

/** A rectangle of cells; all four edges are inside it. */
export interface CellRange {
  top: number
  bottom: number
  left: number
  right: number
}

/** True for a list, struct or map: a value with values inside it. */
export function isNested(value: CellValue): value is CellValue[] | { [key: string]: CellValue } {
  return typeof value === 'object' && value !== null
}

/**
 * Negative zero, as DuckDB writes it. JavaScript writes it as `0`, which loses
 * the sign. With its decimal point it is valid JSON, and DuckDB reads it back
 * from a file as the DOUBLE it was, where it takes `-0` for the whole number 0.
 */
const NEGATIVE_ZERO = '-0.0'

function hasNegativeZero(value: CellValue): boolean {
  if (!isNested(value)) return Object.is(value, -0)
  return (Array.isArray(value) ? value : Object.values(value)).some(hasNegativeZero)
}

/** A value as JSON on one line: what JSON.stringify gives, but for a negative zero. */
function jsonText(value: CellValue): string {
  // Nearly every value has none, and is then left to JSON.stringify, which is much the faster.
  if (!hasNegativeZero(value)) return JSON.stringify(value)
  if (!isNested(value)) return NEGATIVE_ZERO
  if (Array.isArray(value)) return '[' + value.map(jsonText).join(',') + ']'
  return '{' + Object.entries(value).map(([key, member]) => JSON.stringify(key) + ':' + jsonText(member)).join(',') + '}'
}

const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/

/**
 * A FLOAT or DOUBLE that is not a finite number arrives as this text. In a
 * number's place in a saved file it is written bare, as DuckDB's own JSON
 * writer writes it, so DuckDB reads the column back as numbers, as it does the
 * same rows saved as CSV. In quotes it would be a string, and the whole column
 * would come back as JSON. Strict JSON has no way to write these at all, so a
 * reader other than DuckDB may refuse the file; null would lose the value. The
 * grid and the clipboard keep them in quotes, so that what is shown and copied
 * is JSON any program takes.
 */
const NON_FINITE = new Set(['Infinity', '-Infinity', 'NaN'])

/**
 * The text of a number, to write where `shape` says a number belongs; null for
 * text that is not one. One that is not finite is bare only when `saving`, and
 * otherwise quoted; never the null JSON.stringify would make of it.
 */
function numberText(value: CellValue, saving: boolean): string | null {
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return null
    return saving ? String(value) : JSON.stringify(String(value))
  }
  if (typeof value !== 'string') return null
  return JSON_NUMBER.test(value) || (saving && NON_FINITE.has(value)) ? value : null
}

/**
 * A value as JSON: on one line when `indent` is null, and otherwise over
 * several, each level two spaces further in than `indent`. Large integers and
 * decimals arrive as text; where `shape` says a number belongs, they are
 * written as numbers again, and where it says JSON belongs, as the JSON the
 * text holds. So a BIGINT list is [1,2], as DuckDB writes it, and not the
 * ["1","2"] of a VARCHAR list. `saving` is for a file being saved, where a
 * number that is not finite is written bare (see NON_FINITE).
 */
function jsonOf(value: CellValue, shape: NumberShape | undefined, indent: string | null, saving = false): string {
  if (shape === undefined || value === null) {
    if (indent === null) return jsonText(value)
    // Nearly every value has no negative zero, and is then left to JSON.stringify, which is much the faster.
    if (!hasNegativeZero(value)) return JSON.stringify(value, null, 2).replaceAll('\n', '\n' + indent)
  }
  if (!isNested(value)) {
    if (shape === 'number') {
      const number = numberText(value, saving)
      if (number !== null) return number
    }
    if (shape === 'json' && typeof value === 'string') return embeddedJson(value, saving)
    return jsonText(value)
  }
  const inner = indent === null ? null : indent + '  '
  const nested = typeof shape === 'object' ? shape : undefined
  const write = (member: CellValue, memberShape: NumberShape | undefined): string => jsonOf(member, memberShape, inner, saving)
  let parts: string[]
  if (Array.isArray(value)) {
    let itemShape: (place: number) => NumberShape | undefined = () => undefined
    if (nested && 'list' in nested) itemShape = () => nested.list
    // A struct whose fields have no names arrives as a list of them, and its numbers are listed by their place.
    else if (nested && 'struct' in nested) itemShape = (place) => (Object.hasOwn(nested.struct, place) ? nested.struct[place] : undefined)
    else if (nested && 'map' in nested) {
      // A map arrives as a list of {key, value}, which is a struct of those two.
      const fields: { [field: string]: NumberShape } = {}
      if (nested.map.key) fields.key = nested.map.key
      if (nested.map.value) fields.value = nested.map.value
      itemShape = () => ({ struct: fields })
    }
    parts = value.map((item, place) => write(item, itemShape(place)))
  } else {
    let memberShape: (key: string) => NumberShape | undefined = () => undefined
    if (nested && 'struct' in nested) memberShape = (key) => (Object.hasOwn(nested.struct, key) ? nested.struct[key] : undefined)
    else if (nested && 'union' in nested && typeof value.tag === 'string') {
      const members = nested.union
      const member = Object.hasOwn(members, value.tag) ? members[value.tag] : undefined
      memberShape = (key) => (key === 'value' ? member : undefined)
    }
    const colon = inner === null ? ':' : ': '
    parts = Object.entries(value).map(([key, member]) => JSON.stringify(key) + colon + write(member, memberShape(key)))
  }
  const [open, close] = Array.isArray(value) ? '[]' : '{}'
  if (inner === null) return open + parts.join(',') + close
  if (parts.length === 0) return open + close
  return `${open}\n${parts.map((part) => inner + part).join(',\n')}\n${indent}${close}`
}

/**
 * A nested value as JSON over several lines, each level two spaces in: what
 * JSON.stringify gives, but for a negative zero, and for the numbers and JSON
 * `shape` (its column's `numbers`) says are in it.
 */
export function indentedJson(value: CellValue, shape?: NumberShape): string {
  return jsonOf(value, shape, '')
}

/**
 * The whole of a value as text. A nested value is written as JSON, with the
 * numbers and JSON `shape` (its column's `numbers`) says are in it written as such.
 */
export function cellText(value: CellValue, shape?: NumberShape): string {
  if (value === null) return 'NULL'
  if (typeof value === 'string') return value
  if (isNested(value)) return jsonOf(value, shape, null)
  return Object.is(value, -0) ? NEGATIVE_ZERO : String(value)
}

/**
 * Text as it can go on the clipboard. Windows ends the clipboard's text at the
 * first NUL character, so a paste would silently lose all that comes after it:
 * each is replaced by `␀`, which shows where it was.
 */
export function pasteText(text: string): string {
  return text.replaceAll('\0', '\u2400')
}

/** One range for each of the rows or columns the ranges are of, by where it starts. */
function distinct(ranges: readonly CellRange[], start: 'top' | 'left'): CellRange[] {
  return [...new Map(ranges.map((range) => [range[start], range])).values()]
}

/**
 * The cells of `selected` as tab-separated lines, the way a spreadsheet pastes
 * them. Several ranges are whole rows, or whole columns, in the order of the
 * grid and none overlapping: their rows come one after the other, and their
 * columns side by side. One cell on its own is copied as it is; in a block, a value that would
 * break the layout is put in double quotes. NUL characters are replaced in both
 * (see pasteText).
 */
export function clipboardText(
  columns: ColumnInfo[],
  rows: CellValue[][],
  selected: CellRange | readonly CellRange[] | null,
  headers: boolean,
  eol: string
): string {
  const ranges: readonly CellRange[] = selected === null ? [] : 'top' in selected ? [selected] : selected
  const across = selected === null ? [{ left: 0, right: columns.length - 1 }] : distinct(ranges, 'left')
  const lines: string[] = []
  const [range] = ranges
  const single = ranges.length === 1 && !headers && range.top === range.bottom && range.left === range.right
  if (single) return pasteText(cellText(rows[range.top]?.[range.left] ?? null, columns[range.left]?.numbers))

  const field = (text: string): string =>
    /[\t\r\n]/.test(text) || text.startsWith('"') ? '"' + text.replaceAll('"', '""') + '"' : text
  if (headers) {
    const names: string[] = []
    for (const { left, right } of across) for (let c = left; c <= right; c++) names.push(field(columns[c].name))
    lines.push(names.join('\t'))
  }
  for (const { top, bottom } of distinct(ranges, 'top')) {
    for (let r = top; r <= Math.min(bottom, rows.length - 1); r++) {
      const row = rows[r]
      const fields: string[] = []
      for (const { left, right } of across) {
        for (let c = left; c <= right; c++) fields.push(field(cellText(row[c], columns[c].numbers)))
      }
      lines.push(fields.join('\t'))
    }
  }
  return pasteText(lines.join(eol))
}

/**
 * The format a file gets, going by its name. `.tsv`, `.tab` and `.txt` are
 * tab-separated; anything unknown is CSV. Throws for a name that says the file
 * is compressed (`.gz`, `.zst`): rows are written as plain text, and DuckDB
 * reads a file of that name as compressed, so it could not be read back. An
 * Excel name (`.xlsx`, `.xls`) is refused too: Excel would not open CSV under it.
 */
export function formatOf(path: string): ExportFormat {
  const extension = /\.([^.\\/]+)$/.exec(path)?.[1].toLowerCase()
  if (extension === 'gz' || extension === 'zst') {
    throw new Error('Query Workshop does not write compressed files. Save the results under a name without .gz or .zst.')
  }
  if (extension === 'xlsx' || extension === 'xls') {
    throw new Error('Query Workshop does not write Excel workbooks. Save the results under a name that ends in .csv, which Excel opens.')
  }
  if (extension === 'json') return 'json'
  // Dropped on the window, these are read as JSON; written as CSV they could not be read back.
  if (extension === 'jsonl' || extension === 'ndjson') return 'ndjson'
  // Dropped on the window, a .parq file is read as Parquet too.
  if (extension === 'parquet' || extension === 'parq') return 'parquet'
  if (extension === 'tsv' || extension === 'tab' || extension === 'txt') return 'tsv'
  return 'csv'
}

/** Column names made distinct, so each can be a key of one JSON object. */
export function uniqueNames(columns: ColumnInfo[]): string[] {
  const taken = new Set(columns.map((column) => column.name))
  const seen = new Set<string>()
  return columns.map(({ name }) => {
    if (!seen.has(name)) {
      seen.add(name)
      return name
    }
    let n = 1
    while (taken.has(`${name}_${n}`)) n++
    const unique = `${name}_${n}`
    taken.add(unique)
    seen.add(unique)
    return unique
  })
}

function delimited(text: string, delimiter: string): string {
  // An empty string is quoted to keep it apart from NULL, which is written as nothing.
  // So is a #, as DuckDB does it: reading the file, DuckDB may take a bare one for the start of a
  // comment, and then leaves out values and whole rows without a word.
  if (text === '' || text.includes(delimiter) || /["#\r\n]/.test(text)) return '"' + text.replaceAll('"', '""') + '"'
  return text
}

/**
 * A number that is not finite in JSON text, in any of the ways DuckDB reads
 * one: nan, inf or infinity in capitals or not, after a minus or not. DuckDB
 * keeps each as it was written, so '{"x":nan}'::JSON and a JSON column read
 * from a file can hold -NaN or inf as well as the NaN to_json writes. A letter,
 * digit or underscore straight after it makes it some other word.
 */
const NON_FINITE_JSON = /-?(?:nan|inf(?:inity)?)(?![A-Za-z0-9_])/iy

/** Which of NON_FINITE a match of NON_FINITE_JSON is. A NaN after a minus is still NaN. */
function nonFiniteWord(match: string): string {
  if (/nan/i.test(match)) return 'NaN'
  return match.startsWith('-') ? '-Infinity' : 'Infinity'
}

/**
 * JSON as DuckDB writes it, rewritten on one line in a form other programs
 * read too. DuckDB's JSON goes beyond strict JSON in two ways: a number that
 * is not finite is written NaN, Infinity or -Infinity, as to_json writes a
 * DOUBLE that is one, or in another way DuckDB reads (see NON_FINITE_JSON),
 * and a list or object may end in a comma, as in '[1,2,]'::JSON. The comma is
 * dropped, as DuckDB drops it when it reads the text. A number that is not
 * finite is written as NON_FINITE spells it, however it was spelled: bare
 * when `saving`, so DuckDB reads it back as the number it is, and otherwise
 * in quotes, as NON_FINITE says. Line breaks outside a string mean nothing
 * and go, with the indentation that follows them; DuckDB allows none inside
 * one. Walked by hand: a pattern that matches a whole string fails on a very
 * long one.
 */
function rewrittenJson(text: string, saving: boolean): string {
  const kept: string[] = []
  let from = 0
  /** Keeps the text up to `to`, puts `put` in place of what is left out, and goes on from `next`. */
  const keep = (to: number, next: number, put = ''): void => {
    kept.push(text.slice(from, to), put)
    from = next
  }
  for (let at = 0; at < text.length; ) {
    const char = text[at]
    if (char === '"') {
      // On to the quote that closes the string; one after a backslash is part of it.
      for (at++; at < text.length && text[at] !== '"'; at++) if (text[at] === '\\') at++
      at++
    } else if (char === '\r' || char === '\n') {
      const to = at
      while (text[at] === '\r' || text[at] === '\n') at++
      while (text[at] === ' ' || text[at] === '\t') at++
      keep(to, at)
    } else if (char === ',') {
      let next = at + 1
      while (text[next] === ' ' || text[next] === '\t' || text[next] === '\r' || text[next] === '\n') next++
      if (text[next] === ']' || text[next] === '}') keep(at, at + 1)
      at++
    } else if (char === 'n' || char === 'N' || char === 'i' || char === 'I' || char === '-') {
      // Outside a string, nothing else that is JSON starts with I, or with a minus and a letter;
      // null starts with n but is not taken for a nan. A minus before a digit is left as it is.
      NON_FINITE_JSON.lastIndex = at
      const match = NON_FINITE_JSON.exec(text)?.[0]
      if (match === undefined) at++
      else {
        // Spelled as NON_FINITE spells it even when saving: other readers that take NaN refuse -NaN or inf.
        const word = nonFiniteWord(match)
        keep(at, at + match.length, saving ? word : JSON.stringify(word))
        at += match.length
      }
    } else at++
  }
  kept.push(text.slice(from))
  return kept.join('').trim()
}

/**
 * DuckDB's JSON text as strict JSON, which JavaScript's own parser reads: a
 * number that is not finite in quotes, and no comma at the end of a list or
 * an object. Text that is not JSON stays text that is not.
 */
export function strictJson(text: string): string {
  return rewrittenJson(text, false)
}

/**
 * The text of a JSON value, to put into JSON as the value it describes. It is
 * kept as written, which keeps numbers exact, but for what rewrittenJson
 * changes. Text that is not JSON after all is put in as a string.
 */
function embeddedJson(text: string, saving: boolean): string {
  // Nearly every value is strict JSON on one line already, and is then kept as it is.
  if (!/[\r\n]/.test(text)) {
    try {
      JSON.parse(text)
      return text.trim()
    } catch {
      // On to what DuckDB writes beyond strict JSON.
    }
  }
  // Checked with the numbers that are not finite in quotes, which is how strict JSON holds them.
  const strict = rewrittenJson(text, false)
  try {
    JSON.parse(strict)
  } catch {
    return JSON.stringify(text)
  }
  return saving ? rewrittenJson(text, true) : strict
}

/** What a file starts with, before any row. */
export function exportStart(format: TextFormat, columns: ColumnInfo[]): string {
  if (format === 'json') return '['
  if (format === 'ndjson') return ''
  const delimiter = format === 'csv' ? ',' : '\t'
  const names = columns.map((column) => delimited(column.name, delimiter)).join(delimiter)
  // The mark at the start tells Excel the file is UTF-8; without it, accented letters come out wrong, in tab-separated text too.
  // Not before a name in quotes: DuckDB then does not see that the quotes open a field, and reads
  // the file with its columns run together or broken up.
  const mark = !names.startsWith('"') ? '\uFEFF' : ''
  return mark + names + '\n'
}

/** Rows `from` up to but not including `to`, as they are written to a file. */
export function exportRows(
  format: TextFormat,
  columns: ColumnInfo[],
  rows: CellValue[][],
  from: number,
  to: number
): string {
  const out: string[] = []
  if (format === 'json' || format === 'ndjson') {
    const keys = uniqueNames(columns).map((name) => JSON.stringify(name))
    for (let r = from; r < to; r++) {
      const row = rows[r]
      const members = columns.map((column, c) => {
        const value = row[c]
        // A JSON column from an engine that does not say so in `numbers` is still known by its type.
        const shape = column.numbers ?? (column.type === 'JSON' ? 'json' : undefined)
        const json = jsonOf(value, shape, null, true)
        return keys[c] + ':' + json
      })
      const object = '{' + members.join(',') + '}'
      out.push(format === 'ndjson' ? object + '\n' : (r === 0 ? '\n' : ',\n') + object)
    }
    return out.join('')
  }
  const delimiter = format === 'csv' ? ',' : '\t'
  for (let r = from; r < to; r++) {
    const row = rows[r]
    const fields = columns.map((column, c) => (row[c] === null ? '' : delimited(cellText(row[c], column.numbers), delimiter)))
    out.push(fields.join(delimiter) + '\n')
  }
  return out.join('')
}

/** What a file ends with, after the last row. */
export function exportEnd(format: TextFormat): string {
  return format === 'json' ? '\n]\n' : ''
}

/** Why a result was cut off that was not at the row limit: see `ResultMemory` of the engine. */
export const MEMORY_FULL = 'the results in all query windows together take all the memory there is for them'
/** What makes room for more of it. */
export const MEMORY_ROOM = 'Close query windows whose results are no longer needed, or select fewer columns, and run it again.'
/** What is said in place of that of a statement that changes data, which run again would make its change twice. */
export const ONLY_ROWS_SHOWN = 'Only the rows shown are cut off, and not what the statement changes: running it again would change it again.'

/**
 * What the status bar says once rows from the grid are in a file. A result
 * that is not all there is said to be so: `truncated` when it was cut off at a
 * limit, `partial` when its query was stopped while rows were arriving.
 * `which` names it where there were several.
 */
export function savedNotice(rowCount: number, path: string, short?: 'truncated' | 'partial', which?: string): string {
  const of = which ? ` of ${which}` : ''
  const count = plural(rowCount, 'row')
  if (short === 'truncated') {
    return `Saved the first ${count}${of} to ${path}. The result was cut off there, so the file is not all of it.`
  }
  if (short === 'partial') {
    return `Saved the ${count}${of} that had arrived to ${path}. The query was stopped before the rest came, so the file is not all of its result.`
  }
  return `Saved ${which ? `${which} (${count})` : count} to ${path}.`
}

/** The name of one of several results in a text: "result 2 of 3", or "result 2" while there may be more to come. */
export const resultText = ({ number, count }: ResultNumber): string => `result ${number}${count === undefined ? '' : ` of ${count}`}`

/**
 * What the status bar says once DuckDB has written a result to a Parquet file.
 * A column of a type Parquet lacks is in the file as the nearest type it has,
 * which is said, since whoever reads the file gets that type and not the result's.
 * `which` is as in `savedNotice`.
 */
export function parquetNotice(saved: ExportResult, path: string, which?: string): string {
  if (saved.cancelled) return `Saving ${which ?? 'the results'} was cancelled.`
  const count = plural(saved.rows, 'row')
  const text = `Ran the query again and saved ${which ? `${which} (${count})` : count} to ${path}.`
  if (!saved.retyped || saved.retyped.length === 0) return text
  const retyped = saved.retyped.map(({ column, from, to }) => `${column} ${from} as ${to}`).join(', ')
  return `${text} Saved as another type, which Parquet lacks: ${retyped}.`
}
