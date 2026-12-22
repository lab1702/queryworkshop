/** What Query Workshop can do with a file dropped on its window. */
export type FileKind = 'csv' | 'parquet' | 'json' | 'database' | 'sql'

/** Rows a preview query asks for, like "Select Top 1000 Rows" in SSMS. */
export const PREVIEW_ROWS = 1000

/**
 * The readers by their full names. The preview runs on its own in whatever
 * database the window is in, and DuckDB looks in that database before the
 * built-ins, so a database could hold a macro called read_csv that answers in
 * the reader's place. No database can be called `system`, so this name always
 * finds the built-in, as the engine's own queries do.
 */
const READERS: Record<Exclude<FileKind, 'database' | 'sql'>, string> = {
  csv: 'system.main.read_csv',
  parquet: 'system.main.read_parquet',
  json: 'system.main.read_json'
}

const EXTENSIONS: Record<string, FileKind> = {
  sql: 'sql',
  csv: 'csv',
  tsv: 'csv',
  parquet: 'parquet',
  parq: 'parquet',
  json: 'json',
  jsonl: 'json',
  ndjson: 'json',
  duckdb: 'database',
  db: 'database',
  ddb: 'database'
}

/** Compressed text files DuckDB reads directly. Parquet compresses internally instead. */
const COMPRESSORS = ['gz', 'zst']
const COMPRESSED = new RegExp(`\\.(${COMPRESSORS.join('|')})$`)

/**
 * What the Open dialog shows by default: every kind of file fileKind knows. A dialog filter
 * matches only the last extension, so compressed data files are shown by theirs.
 */
export const OPENABLE_EXTENSIONS: readonly string[] = [...Object.keys(EXTENSIONS), ...COMPRESSORS]

/** The last part of a path, whichever kind of slash it uses. */
export function fileName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
}

/** How many files File > Open Recent lists. */
export const MAX_RECENT_FILES = 10

/**
 * The recent list with `path` put first. A file is listed once, however often
 * it is opened; `same` says whether two paths are the same file.
 */
export function withRecent<T extends { path: string }>(list: T[], file: T, same: (a: string, b: string) => boolean): T[] {
  return [file, ...list.filter((entry) => !same(entry.path, file.path))].slice(0, MAX_RECENT_FILES)
}

/** Decides by the file's extension; null for a file Query Workshop does not know how to open. */
export function fileKind(path: string): FileKind | null {
  let name = fileName(path).toLowerCase()
  const compressed = COMPRESSED.test(name)
  if (compressed) name = name.replace(COMPRESSED, '')
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return null
  const kind = EXTENSIONS[name.slice(dot + 1)] ?? null
  return compressed && kind !== 'csv' && kind !== 'json' ? null : kind
}

/** A query showing the first rows of a data file, or null if the file is not a data file. */
export function previewStatement(path: string): string | null {
  const kind = fileKind(path)
  if (kind === null || kind === 'database' || kind === 'sql') return null
  const literal = literalPattern(path)
  return `SELECT * FROM ${READERS[kind]}('${literal.replaceAll("'", "''")}') LIMIT ${PREVIEW_ROWS};`
}

/**
 * A path as a pattern the readers take that matches only that file. Without
 * this, "a[1].csv" would read "a1.csv". Once a path has [, * or ? in it,
 * DuckDB splits it into parts at every slash and every backslash, on every
 * platform, and matches the parts one at a time. On Linux and macOS, where a
 * backslash can be part of a name, no escape keeps it whole, so a ? stands in
 * for it there. That ? would also match any other character in its place, but
 * a name that differs from the dropped one only there is unlikely. On Windows
 * a backslash separates the parts, which a path that does not start with / says.
 */
function literalPattern(path: string): string {
  if (!/[[*?]/.test(path)) return path
  const bracketed = path.replace(/[[*?]/g, (character) => `[${character}]`)
  return path.startsWith('/') ? bracketed.replaceAll('\\', '?') : bracketed
}

/** One preview query per data file, each under a comment naming the file. Other files are skipped. */
export function previewScript(paths: string[]): string {
  const parts: string[] = []
  for (const path of paths) {
    const statement = previewStatement(path)
    // A file name may hold anything, even a line break, which would end the comment.
    if (statement) parts.push(`-- ${fileName(path).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')}\n${statement}`)
  }
  return parts.length === 0 ? '' : `${parts.join('\n\n')}\n`
}

/** How the lines of a text end. */
export type LineEnding = 'lf' | 'crlf' | 'cr'

/**
 * The line ending most lines of the text have, or null for text of one line.
 * Where two kinds are as common as each other, the one written LF wins over
 * CRLF, and either over a CR on its own.
 */
export function lineEnding(text: string): LineEnding | null {
  let lf = 0
  let crlf = 0
  let cr = 0
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at)
    if (code === 10) lf++
    else if (code === 13) {
      if (text.charCodeAt(at + 1) === 10) {
        crlf++
        at++
      } else cr++
    }
  }
  if (lf + crlf + cr === 0) return null
  if (cr > lf && cr > crlf) return 'cr'
  return crlf > lf ? 'crlf' : 'lf'
}

/**
 * A file's text as the editor is given it. The editor keeps lines that end in
 * LF or CRLF as they are, but it cannot hold a line that ends in a CR on its
 * own: it would make CRLF of every line of such a file. So a file whose lines
 * end in CR goes to the editor with LF, and `cr` says to put them back when
 * the file is saved (see `savedText`). A file with only a few such lines among
 * others gets the kind most of its lines have here, and not the one the editor
 * would pick, which counts a CR on its own as a CRLF.
 */
export function editorText(text: string): { text: string; cr: boolean } {
  // Nearly every file: no CR that is not part of a CRLF, so nothing to do.
  if (!/\r(?!\n)/.test(text)) return { text, cr: false }
  const kind = lineEnding(text)
  return { text: text.replace(/\r\n|\r|\n/g, kind === 'crlf' ? '\r\n' : '\n'), cr: kind === 'cr' }
}

/** The editor's text as it is written to a file whose lines end in a CR on its own, if `cr` says it is one. */
export function savedText(text: string, cr: boolean): string {
  return cr ? text.replace(/\r\n|\r|\n/g, '\r') : text
}
