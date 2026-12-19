/** What Querywright can do with a file dropped on its window. */
export type FileKind = 'csv' | 'parquet' | 'json' | 'database' | 'sql'

/** Rows a preview query asks for, like "Select Top 1000 Rows" in SSMS. */
export const PREVIEW_ROWS = 1000

const READERS: Record<Exclude<FileKind, 'database' | 'sql'>, string> = {
  csv: 'read_csv',
  parquet: 'read_parquet',
  json: 'read_json'
}

const EXTENSIONS: Record<string, FileKind> = {
  csv: 'csv',
  tsv: 'csv',
  parquet: 'parquet',
  parq: 'parquet',
  json: 'json',
  jsonl: 'json',
  ndjson: 'json',
  sql: 'sql',
  duckdb: 'database',
  db: 'database',
  ddb: 'database'
}

/** Compressed text files DuckDB reads directly. Parquet compresses internally instead. */
const COMPRESSED = /\.(gz|zst)$/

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

/** Decides by the file's extension; null for a file Querywright does not know how to open. */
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
  // The readers take a pattern, not a name: without this, "a[1].csv" would read "a1.csv".
  const literal = path.replace(/[[*?]/g, (character) => `[${character}]`)
  return `SELECT * FROM ${READERS[kind]}('${literal.replaceAll("'", "''")}') LIMIT ${PREVIEW_ROWS};`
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
