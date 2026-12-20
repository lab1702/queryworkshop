/**
 * Result rows as text: for the clipboard, and for the files Save Results As
 * writes. Works on the values the grid holds, so what is copied or saved is
 * what the grid shows.
 */
import type { CellValue, ColumnInfo, ExportResult, NumberShape } from './protocol'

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

/** A nested value as JSON over several lines, each level two spaces in: what JSON.stringify gives, but for a negative zero. */
export function indentedJson(value: CellValue, indent = ''): string {
  if (!hasNegativeZero(value)) return JSON.stringify(value, null, 2).replaceAll('\n', '\n' + indent)
  if (!isNested(value)) return NEGATIVE_ZERO
  const inner = indent + '  '
  const lines = Array.isArray(value)
    ? value.map((item) => indentedJson(item, inner))
    : Object.entries(value).map(([key, member]) => JSON.stringify(key) + ': ' + indentedJson(member, inner))
  const [open, close] = Array.isArray(value) ? '[]' : '{}'
  return `${open}\n${lines.map((line) => inner + line).join(',\n')}\n${indent}${close}`
}

/** The whole of a value as text. A nested value is written as JSON. */
export function cellText(value: CellValue): string {
  if (value === null) return 'NULL'
  if (typeof value === 'string') return value
  if (isNested(value)) return jsonText(value)
  return Object.is(value, -0) ? NEGATIVE_ZERO : String(value)
}

/**
 * The cells of `range` as tab-separated lines, the way a spreadsheet pastes
 * them. One cell on its own is copied exactly as it is; in a block, a value
 * that would break the layout is put in double quotes.
 */
export function clipboardText(
  columns: ColumnInfo[],
  rows: CellValue[][],
  range: CellRange | null,
  headers: boolean,
  eol: string
): string {
  const left = range ? range.left : 0
  const right = range ? range.right : columns.length - 1
  const lines: string[] = []
  const single = range !== null && !headers && range.top === range.bottom && left === right
  if (single) return cellText(rows[range.top]?.[left] ?? null)

  const field = (text: string): string =>
    /[\t\r\n]/.test(text) || text.startsWith('"') ? '"' + text.replaceAll('"', '""') + '"' : text
  if (headers) {
    const names: string[] = []
    for (let c = left; c <= right; c++) names.push(field(columns[c].name))
    lines.push(names.join('\t'))
  }
  if (range) {
    const bottom = Math.min(range.bottom, rows.length - 1)
    for (let r = range.top; r <= bottom; r++) {
      const row = rows[r]
      const fields: string[] = []
      for (let c = left; c <= right; c++) fields.push(field(cellText(row[c])))
      lines.push(fields.join('\t'))
    }
  }
  return lines.join(eol)
}

/** The format a file gets, going by its name. `.tsv`, `.tab` and `.txt` are tab-separated; anything unknown is CSV. */
export function formatOf(path: string): ExportFormat {
  const extension = /\.([^.\\/]+)$/.exec(path)?.[1].toLowerCase()
  if (extension === 'json') return 'json'
  // Dropped on the window, these are read as JSON; written as CSV they could not be read back.
  if (extension === 'jsonl' || extension === 'ndjson') return 'ndjson'
  if (extension === 'parquet') return 'parquet'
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
  if (text === '' || text.includes(delimiter) || /["\r\n]/.test(text)) return '"' + text.replaceAll('"', '""') + '"'
  return text
}

const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/

/**
 * A value as JSON. Large integers and decimals arrive as text; where `numbers`
 * says a number belongs, they are written as numbers again.
 */
function jsonValue(value: CellValue, numbers: NumberShape | undefined): string {
  if (numbers === undefined || value === null) return jsonText(value)
  if (numbers === 'number') return typeof value === 'string' && JSON_NUMBER.test(value) ? value : jsonText(value)
  if (Array.isArray(value)) {
    if ('list' in numbers) return '[' + value.map((item) => jsonValue(item, numbers.list)).join(',') + ']'
    // A struct whose fields have no names arrives as a list of them, and its numbers are listed by their place.
    if ('struct' in numbers) {
      const fields = numbers.struct
      return '[' + value.map((item, place) => jsonValue(item, Object.hasOwn(fields, place) ? fields[place] : undefined)).join(',') + ']'
    }
    if ('map' in numbers) {
      const entry = (item: CellValue): string =>
        isNested(item) && !Array.isArray(item)
          ? '{"key":' + jsonValue(item.key ?? null, numbers.map.key) + ',"value":' + jsonValue(item.value ?? null, numbers.map.value) + '}'
          : jsonText(item)
      return '[' + value.map(entry).join(',') + ']'
    }
    return jsonText(value)
  }
  if (typeof value === 'object' && 'struct' in numbers) {
    const fields = numbers.struct
    const members = Object.entries(value).map(
      ([key, member]) => JSON.stringify(key) + ':' + jsonValue(member, Object.hasOwn(fields, key) ? fields[key] : undefined)
    )
    return '{' + members.join(',') + '}'
  }
  if (typeof value === 'object' && !Array.isArray(value) && 'union' in numbers && typeof value.tag === 'string') {
    const members = numbers.union
    const member = Object.hasOwn(members, value.tag) ? members[value.tag] : undefined
    return '{"tag":' + JSON.stringify(value.tag) + ',"value":' + jsonValue(value.value ?? null, member) + '}'
  }
  return jsonText(value)
}

/**
 * Valid JSON without its line breaks and the indentation that follows them.
 * Outside a string they mean nothing, and valid JSON has none inside a string.
 * Walked by hand: a pattern that matches a whole string fails on a very long one.
 */
function onOneLine(json: string): string {
  const kept: string[] = []
  let from = 0
  for (let at = 0; at < json.length; ) {
    const char = json[at]
    if (char === '"') {
      // On to the quote that closes the string; one after a backslash is part of it.
      for (at++; at < json.length && json[at] !== '"'; at++) if (json[at] === '\\') at++
      at++
    } else if (char === '\r' || char === '\n') {
      kept.push(json.slice(from, at))
      while (json[at] === '\r' || json[at] === '\n') at++
      while (json[at] === ' ' || json[at] === '\t') at++
      from = at
    } else at++
  }
  kept.push(json.slice(from))
  return kept.join('')
}

/** The text of a JSON column's value, to put into a JSON file as the value it describes. */
function embeddedJson(text: string): string {
  try {
    JSON.parse(text)
  } catch {
    return JSON.stringify(text)
  }
  // Kept as written, which keeps numbers exact. Only the line breaks go, for the one-row-per-line layout.
  const json = text.trim()
  return /[\r\n]/.test(json) ? onOneLine(json) : json
}

/** What a file starts with, before any row. */
export function exportStart(format: TextFormat, columns: ColumnInfo[]): string {
  if (format === 'json') return '['
  if (format === 'ndjson') return ''
  const delimiter = format === 'csv' ? ',' : '\t'
  // The mark at the start tells Excel the file is UTF-8; without it, accented letters come out wrong.
  const mark = format === 'csv' ? '\uFEFF' : ''
  return mark + columns.map((column) => delimited(column.name, delimiter)).join(delimiter) + '\n'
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
        const json = column.type === 'JSON' && typeof value === 'string' ? embeddedJson(value) : jsonValue(value, column.numbers)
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
    const fields = columns.map((_, c) => (row[c] === null ? '' : delimited(cellText(row[c]), delimiter)))
    out.push(fields.join(delimiter) + '\n')
  }
  return out.join('')
}

/** What a file ends with, after the last row. */
export function exportEnd(format: TextFormat): string {
  return format === 'json' ? '\n]\n' : ''
}

/**
 * What the status bar says once rows from the grid are in a file. A result
 * that is not all there is said to be so: `truncated` when it was cut off at
 * the row limit, `partial` when its query was stopped while rows were arriving.
 */
export function savedNotice(rowCount: number, path: string, short?: 'truncated' | 'partial'): string {
  const count = `${rowCount.toLocaleString('en-US')} ${rowCount === 1 ? 'row' : 'rows'}`
  if (short === 'truncated') {
    return `Saved the first ${count} to ${path}. The result was cut off there, so the file is not all of it.`
  }
  if (short === 'partial') {
    return `Saved the ${count} that had arrived to ${path}. The query was stopped before the rest came, so the file is not all of its result.`
  }
  return `Saved ${count} to ${path}.`
}

/**
 * What the status bar says once DuckDB has written a result to a Parquet file.
 * A column of a type Parquet lacks is in the file as the nearest type it has,
 * which is said, since whoever reads the file gets that type and not the result's.
 */
export function parquetNotice(saved: ExportResult, path: string): string {
  if (saved.cancelled) return 'Saving the results was cancelled.'
  const count = `${saved.rows.toLocaleString('en-US')} ${saved.rows === 1 ? 'row' : 'rows'}`
  const text = `Ran the query again and saved ${count} to ${path}.`
  if (!saved.retyped || saved.retyped.length === 0) return text
  const retyped = saved.retyped.map(({ column, from, to }) => `${column} ${from} as ${to}`).join(', ')
  return `${text} Saved as another type, which Parquet lacks: ${retyped}.`
}
