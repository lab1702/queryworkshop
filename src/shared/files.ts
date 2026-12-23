import { nameInSql } from './names'

/** What Query Workshop can do with a file dropped on its window. */
export type FileKind = 'csv' | 'parquet' | 'json' | 'excel' | 'database' | 'sql'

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
  json: 'system.main.read_json',
  excel: 'system.main.read_xlsx'
}

const EXTENSIONS: Record<string, FileKind> = {
  sql: 'sql',
  csv: 'csv',
  tsv: 'csv',
  // What Save Results As also writes tab-separated, and how other programs name delimited text: the reader finds the delimiter.
  tab: 'csv',
  txt: 'csv',
  parquet: 'parquet',
  parq: 'parquet',
  json: 'json',
  jsonl: 'json',
  ndjson: 'json',
  xlsx: 'excel',
  // The same workbook with macros in it, which are not read.
  xlsm: 'excel',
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

/** The same for data files alone. */
export const DATA_EXTENSIONS: readonly string[] = OPENABLE_EXTENSIONS.filter((extension) => EXTENSIONS[extension] !== 'sql' && EXTENSIONS[extension] !== 'database')

/** The last part of a path, whichever kind of slash it uses. */
export function fileName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
}

/** A file by its name, and then the folder it is in: `"a.sql" in C:\\scripts`. A whole path has the name at its end, where it is cut off. */
export function namedInFolder(path: string): string {
  const name = fileName(path)
  const folder = path.slice(0, path.length - name.length)
  // The slash after it says nothing, but for the top of a drive or of everything.
  return folder === '' ? `"${name}"` : `"${name}" in ${/^([a-z]:)?[\\/]$/i.test(folder) ? folder : folder.slice(0, -1)}`
}

/** How many scripts and database files File > Open Recent lists. */
export const MAX_RECENT_FILES = 10
/** How many data files it lists beside those: counted apart, a day of looking at CSV files pushes no script out. */
export const MAX_RECENT_DATA_FILES = 5

/** The files of a recent list there is room for: the first of each of the two kinds that are counted apart. */
export function mostRecent<T extends { kind: string }>(list: T[]): T[] {
  let data = 0
  let others = 0
  return list.filter(({ kind }) => (kind === 'data' ? ++data <= MAX_RECENT_DATA_FILES : ++others <= MAX_RECENT_FILES))
}

/**
 * The recent list with `path` put first. A file is listed once, however often
 * it is opened; `same` says whether two paths are the same file.
 */
export function withRecent<T extends { path: string; kind: string }>(list: T[], file: T, same: (a: string, b: string) => boolean): T[] {
  return mostRecent([file, ...list.filter((entry) => !same(entry.path, file.path))])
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

/** The name of a file without the extension that says its kind, nor the one of its compression: `sales` for `sales.csv.gz`. */
export function nameWithoutKind(path: string): string {
  const name = fileName(path)
  if (fileKind(name) === null) return name
  const whole = name.replace(new RegExp(COMPRESSED, 'i'), '')
  return whole.slice(0, whole.lastIndexOf('.'))
}

/** What the reader of a workbook is told besides. It would else end at the first empty row, and leave out what is under it without a word. */
const ALL_ROWS_OF_SHEET = 'stop_at_empty = false'
/**
 * What the reader of JSON files is told where all rows are to be read: to look at all of them for the types of the columns,
 * and not at the first. That of CSV files is not told so as a matter of course: it would look at all of them also for
 * whether the first row has the names of the columns, and could take it for them where the preview does not. It is told
 * once it is known that the file needs it, and then also whether there are names: see `findReading` of the engine.
 */
const ALL_ROWS_FOR_TYPES = 'sample_size = -1'

/**
 * What the readers are told of a file in a folder with a name such as `year=2024`. DuckDB would take that for a column of
 * the file, also in place of one the file has, whose own values would be gone without a word.
 */
const NOT_FROM_FOLDERS = 'hive_partitioning = false'
const NAMED_AS_VALUE = /[\\/][^\\/]*=[^\\/]*[\\/]/

/** How the rows of a data file are read in a query, with these options of its reader, or null if the file is not a data file. */
export function readerCall(path: string, options: readonly string[] = []): string | null {
  const kind = fileKind(path)
  if (kind === null || kind === 'database' || kind === 'sql') return null
  // Of the readers, only that of workbooks takes no pattern.
  const file = (kind === 'excel' ? path : literalPattern(path)).replaceAll("'", "''")
  const always = kind === 'excel' ? [ALL_ROWS_OF_SHEET] : NAMED_AS_VALUE.test(path) ? [NOT_FROM_FOLDERS] : []
  return `${READERS[kind]}(${[`'${file}'`, ...options, ...always].join(', ')})`
}

/**
 * The same for keeping all of the file as a table, where a value of another type than those before it can come after the
 * rows that DuckDB looks at to find the types.
 */
export function wholeReaderCall(path: string, options: readonly string[] = []): string | null {
  return readerCall(path, fileKind(path) === 'json' && !options.includes(ALL_ROWS_FOR_TYPES) ? [...options, ALL_ROWS_FOR_TYPES] : options)
}

/** Whether a file is one whose rows are shown by a query, going by its name. */
export const isDataFile = (path: string): boolean => readerCall(path) !== null

/** A query showing the first rows of a data file, or null if the file is not a data file. */
export function previewStatement(path: string, options: readonly string[] = [], select = '*'): string | null {
  const rows = readerCall(path, options)
  // On a line of its own, where the end of a long path does not put the limit out of sight.
  return rows === null ? null : `SELECT ${select} FROM ${rows}\nLIMIT ${PREVIEW_ROWS};`
}

/**
 * Whether a CSV file was read in another encoding than it is in, going by its columns and rows: one in UTF-16 has a zero
 * byte beside each letter, which DuckDB can read as if they were letters too, and no other text has.
 */
export const inWrongEncoding = (columns: string[], rows: unknown[][]): boolean => [...columns, ...(rows[0] ?? [])].some((value) => typeof value === 'string' && value.includes('\0'))

/** What can separate the columns of a CSV file. */
export const SEPARATORS = [',', ';', '\t', '|']

/**
 * Whether the preview of a CSV file has whole lines for its values. Where rows have more values than others, DuckDB
 * takes the file for one with a single column, whose name is all of the first line. A column can have commas in it
 * that are no separators, as one of texts or one in quotes: then most rows have none, or all have as many, which is
 * known only where the preview has all of the file.
 */
export function oneColumnOnly(columns: string[], rows: unknown[][]): boolean {
  if (columns.length !== 1) return false
  return SEPARATORS.some((separator) => {
    const count = (value: unknown): number => (typeof value === 'string' ? value.split(separator).length - 1 : 0)
    const inName = count(columns[0])
    const inRows = rows.map(([value]) => count(value))
    // The name can be a title above the rows, most of which then have as many: commas in a text are not so regular.
    if (inName === 0) {
      const times = new Map<number, number>()
      for (const each of inRows) if (each > 0) times.set(each, (times.get(each) ?? 0) + 1)
      const most = Math.max(0, ...times.values())
      return most > 2 && most * 2 > rows.length
    }
    if (inRows.filter((times) => times > 0).length * 2 <= rows.length) return false
    return rows.length >= PREVIEW_ROWS || inRows.some((times) => times !== inName)
  })
}

/**
 * Whether the rows that DuckDB left out at the start of a CSV file with several columns are more than a title: see
 * `readSkippedRows` of the engine. With names above the rows, a few left out are taken for a title of several cells, as of
 * a report. One column has no separators, by which rows are told from a title.
 */
export const rowsCutOff = (left: { rows: number; header: boolean }, shown: { columns: unknown[]; rows: { length: number } }): boolean =>
  left.rows > 0 && shown.columns.length > 1 && !(left.header && left.rows <= shown.rows.length)

/** What would end a line comment, or a line in the editor. A file name may hold anything, even a line break. */
const LINE_BREAKERS = /[\u0000-\u001f\u007f\u2028\u2029]/g
export const onOneLine = (name: string): string => name.replace(LINE_BREAKERS, ' ')

/**
 * The statement that keeps all rows of a data file as a table named after it, as a comment under its preview. Null for a
 * path a comment cannot hold: what comes after a line break in it would be run. `reserved` is as for `nameInSql`.
 */
function keepAsTable(path: string, reserved: ReadonlySet<string> | null, options: readonly string[], select: string): string | null {
  // What is selected and the options have names of the file in them, which can have a line break too.
  if ([path, select, ...options].some((text) => text.search(LINE_BREAKERS) !== -1)) return null
  return `-- To keep it as a table, select from CREATE to the end of the line and press F5:\n-- CREATE TABLE ${nameInSql(nameWithoutKind(path), reserved)} AS SELECT ${select} FROM ${wholeReaderCall(path, options)};`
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
export function literalPattern(path: string): string {
  if (!/[[*?]/.test(path)) return path
  const bracketed = path.replace(/[[*?]/g, (character) => `[${character}]`)
  return path.startsWith('/') ? bracketed.replaceAll('\\', '?') : bracketed
}

/** How the preview of a file is written where its reader needs options. */
export interface PreviewOptions {
  /** The options of the query that shows its first rows. */
  shown?: readonly string[]
  /** Those of the statement that keeps it as a table, or null for none, where no options are known that read all of it. */
  kept?: readonly string[] | null
  /** What each of the two selects in place of `*`. */
  selected?: { shown?: string; kept?: string }
  /** What there is to know of how it was read, for a comment, by its lines. */
  notes?: readonly string[]
}

/** Said of a workbook, of which the rows of one sheet are read. */
const OTHER_SHEET = "-- This is its first sheet. For another, give its name in both statements: read_xlsx('...', sheet = 'Name', ...)."

/**
 * One preview query per data file, each under a comment that names the file and says that these need not be all of its
 * rows, which is not known before it is read. Other files are skipped. `reserved` is as for `nameInSql`, and `options`
 * has the files, by their paths, that are not read as they are.
 */
export function previewScript(
  paths: string[],
  reserved: ReadonlySet<string> | null = null,
  options: ReadonlyMap<string, PreviewOptions> = new Map()
): string {
  const parts: string[] = []
  for (const path of paths) {
    const { shown = [], kept = [], selected = {}, notes = [] } = options.get(path) ?? {}
    const statement = previewStatement(path, shown, selected.shown)
    if (!statement) continue
    const rows = PREVIEW_ROWS.toLocaleString('en-US')
    const said = `-- ${onOneLine(fileName(path))}: its first ${rows} rows at most. Remove LIMIT ${PREVIEW_ROWS} to read all of it.`
    const table = kept === null ? null : keepAsTable(path, reserved, kept, selected.kept ?? '*')
    parts.push([said, ...(fileKind(path) === 'excel' ? [OTHER_SHEET] : []), ...notes.map((note) => `-- ${onOneLine(note)}`), statement, ...(table === null ? [] : [table])].join('\n'))
  }
  return parts.length === 0 ? '' : `${parts.join('\n\n')}\n`
}

/**
 * What the query window with the previews of these files is called, and the file it shows when that is one: its folder
 * tells the window from one for another file of the same name. The window is not on the file, and is never saved to it.
 */
export function previewName(paths: string[]): { title: string; previewOf?: string } {
  const files = paths.filter(isDataFile)
  const title = onOneLine(fileName(files[0] ?? ''))
  return files.length === 1 ? { title, previewOf: files[0] } : { title: `${title} and ${files.length - 1} more` }
}

/**
 * The name of a query window without the extension of the file it is named after, where what tells it from others, or
 * says how many files it shows, can come after that: `orders (2)` for `orders.csv (2)`.
 */
function titleWithoutKind(title: string): string {
  const [, name, after] = /^(.*?)((?: and \d+ more)?(?: \(\d+\))?)$/s.exec(title) ?? ['', title, '']
  return nameWithoutKind(name) + after
}

/** `name` without what cannot be in the name of a file on every system. */
const legalInNames = (name: string): string => name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')

/** `name` as one that can begin the name of a file: not what Windows takes for a device, as `con`, nor hidden or empty. */
const legalStart = (name: string): string => (/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)|^\.|^$/i.test(name) ? `_${name}` : name)

/**
 * The name Save As suggests for a query window that has no file. Always that of a script: a window named after the data
 * file it shows must not be saved over that. What cannot be in the name of a file on every system is left out.
 */
export function scriptFileName(title: string): string {
  const name = legalInNames(title)
  return /\.sql$/i.test(name) ? name : `${titleWithoutKind(name)}.sql`
}

/**
 * The name Save to Database File suggests for the file of the database `name`. DuckDB takes any name for a database: what
 * cannot be in the name of a file on every system is left out, and so is what Windows takes for a device, as `con`.
 */
export function databaseFileName(name: string): string {
  return `${legalStart(Array.from(legalInNames(name)).slice(0, 100).join(''))}.duckdb`
}

/** The name a query window has until it is given one, also with the number that tells two of them apart. */
const UNNAMED = /^SQLQuery\d+(?: \(\d+\))?\.sql$/

/**
 * The name Save Results As suggests for a result of a query window: that of the window, with `number` where there are
 * several results, so that what is saved from one window after the other does not all go to one name. A window
 * nobody has named gives `results.csv`. One named after the data file it shows (`previewOf`) never gives the name of
 * that file, which the results would then be saved over.
 */
export function resultsFileName(window: { title: string; previewOf?: string; file: { path: string } | null }, number?: number): string {
  const { title, previewOf, file } = window
  if (!file && UNNAMED.test(title)) return 'results.csv'
  const name = (file ? nameWithoutKind(legalInNames(fileName(file.path))) : titleWithoutKind(legalInNames(title))).trim().replace(/[. ]+$/, '')
  const which = `${previewOf === undefined ? '' : ' results'}${number === undefined ? '' : ` (result ${number})`}`
  // Cut where it would leave no room for the rest: a name has room for 255 bytes, and a character takes up to four.
  let short = name
  while (new TextEncoder().encode(short).length > 200) short = Array.from(short).slice(0, -1).join('')
  return `${legalStart(short)}${which}.csv`
}

/** Why DuckDB cannot read a file either, and what to do about it, for the workbooks it has no reader for; null for any other file. */
export function whyNotRead(path: string): string | null {
  if (/\.xls$/i.test(path)) return 'Excel 97-2003 workbooks cannot be read. Save it as .xlsx or .csv.'
  return /\.(?:xlsb|ods)$/i.test(path) ? 'Workbooks of this kind cannot be read. Save it as .xlsx or .csv.' : null
}

/**
 * A statement to try on a file Query Workshop does not open, going by its name: most are text of some kind. Null for
 * one that no statement reads, as `whyNotRead` says.
 */
export function otherWayToRead(path: string): string | null {
  if (whyNotRead(path) !== null) return null
  const quoted = `'${literalPattern(path).replaceAll("'", "''")}'`
  if (/\.sqlite3?$/i.test(path)) return `ATTACH '${path.replaceAll("'", "''")}' (TYPE sqlite);`
  return `SELECT * FROM read_csv(${quoted});`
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
