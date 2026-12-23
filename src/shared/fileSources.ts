/**
 * The files a query names where it could name a table: 'orders.csv', or read_csv('orders.csv', header = true). What
 * columns they have is known only once a run has read them, so what is learnt then is kept by how the file is written.
 */
import type { Token } from './completion'
import { fileName } from './files'
import { quotedName } from './names'
import type { CatalogColumn } from './protocol'
import { isPunct } from './tokenTests'

/** The table functions that read files, whose columns are those of what is in them. */
const READERS = new Set(
  (
    'read_csv read_csv_auto read_parquet parquet_scan read_json read_json_auto read_json_objects read_json_objects_auto ' +
    'read_ndjson read_ndjson_auto read_ndjson_objects read_xlsx read_text read_blob read_avro'
  ).split(' ')
)

/** Where DuckDB has its own functions, whatever macros a database has: the preview of a file names its reader so. */
const BUILT_IN = ['system', '.', 'main', '.']

/** The words that are values by themselves. */
const VALUES = new Set(['true', 'false', 'null'])

/** The columns of the files a query window has read, by the `sql` of each: see `FileSource`. */
export type FileColumns = Readonly<Record<string, CatalogColumn[]>>

/** A file, or files, read as a table. */
export interface FileSource {
  /**
   * How it is written, as SQL that is the same whatever the blanks, comments and letter case it was written with. A
   * reader is named by its name alone, also where it was written with system.main in front of it.
   */
  sql: string
  /** The function that reads it, by the name written; null where the file is named in quotes alone. */
  reader: string | null
  /** The texts in it, among them the paths. */
  texts: string[]
  /** The name DuckDB gives it as a table where it has no alias, as "orders" for 'data/orders.csv'; null for none. */
  name: string | null
  /** What to call it: the name of the file. */
  file: string
}

const text = (value: string): string => value.replaceAll("''", "'")

/**
 * The file read at token `at`, where a table can be named; null when none is, or when it is not all in what is written:
 * a variable or an expression among the arguments can give another file each time.
 */
export function fileSourceAt(tokens: Token[], at: number): FileSource | null {
  const token = tokens[at]
  if (token === undefined) return null
  // A name in double quotes is one of a file as well, where no table has it.
  const named = token.kind === 'quoted' && /[./\\]/.test(token.value) && !isPunct(tokens[at + 1], '.') && !isPunct(tokens[at + 1], '(')
  if (token.kind === 'string' || named) {
    const path = token.kind === 'string' ? stringOf(token) : token.value
    if (path === null || path === '') return null
    const name = /^[^.*?[]+/.exec(fileName(path))?.[0] ?? null
    return { sql: `'${path.replaceAll("'", "''")}'`, reader: null, texts: [path], name, file: fileName(path) }
  }
  const full = BUILT_IN.every((part, k) => tokens[at + k]?.word === part || isPunct(tokens[at + k], part))
  return readerAt(tokens, full ? at + BUILT_IN.length : at)
}

/** What a string in single quotes says; null for one between dollar signs, whose text the token does not have. */
function stringOf({ value, start, end }: Token): string | null {
  return value === '' && end - start > 2 ? null : text(value)
}

/** The same for the call of a reader at token `at`. */
function readerAt(tokens: Token[], at: number): FileSource | null {
  const reader = tokens[at]
  if (!reader || !READERS.has(reader.word) || !isPunct(tokens[at + 1], '(')) return null
  const written: string[] = []
  const texts: string[] = []
  let depth = 0
  for (let i = at + 1; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.kind === 'string') {
      const value = stringOf(token)
      if (value === null) return null
      texts.push(value)
      written.push(`'${token.value}'`)
    } else if (token.kind === 'number') written.push(token.value)
    else if (token.kind === 'quoted' || token.kind === 'word') {
      // The name of an option, in any letter case, or that of a field of {a: 'INTEGER'}, whose case counts.
      const [option, field] = [isPunct(tokens[i + 1], '='), isPunct(tokens[i + 1], ':')]
      const assigned = field && isPunct(tokens[i + 2], '=')
      if (option || assigned || VALUES.has(token.word)) written.push(token.value.toLowerCase())
      else if (field) written.push(quotedName(token.value))
      else return null
    } else if ('([{'.includes(token.value)) {
      depth++
      written.push(token.value)
    } else if (')]}'.includes(token.value)) {
      written.push(token.value)
      if (--depth === 0) {
        if (texts.length === 0) return null
        const sql = `${reader.word}${written.join(' ')}`
        return { sql, reader: reader.word, texts, name: reader.word, file: fileName(texts[0]) }
      }
    } else if (token.value === '>' && isPunct(tokens[i - 1], '=')) continue
    // Of "header := true" and "header => true" only the "=" is kept, which all three are the same as.
    else if (token.value === ':' && isPunct(tokens[i + 1], '=')) continue
    else if (',=:-'.includes(token.value)) written.push(token.value)
    else return null
  }
  return null
}

/**
 * Whether a text in the call of a reader is an address, or a path on the network, rather than a file of this computer:
 * https://example.com/a.csv, s3://bucket/a.parquet, \\server\share\a.csv.
 */
export function isRemote(path: string): boolean {
  return /^[a-z][\w+.-]*:\/\//i.test(path) || /^(\\\\|\/\/)/.test(path)
}
