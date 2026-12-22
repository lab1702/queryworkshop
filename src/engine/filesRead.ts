/**
 * The columns of the files that a query window's statements read, for the editor to suggest. They are learnt once a
 * run has read the files, so that nothing is opened for a suggestion that the user's own script did not open.
 */
import type { Stats } from 'node:fs'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api'
import { enclosingBrackets, lex, readStatement } from '../shared/completion'
import type { Token } from '../shared/completion'
import { isRemote } from '../shared/fileSources'
import type { FileColumns, FileSource } from '../shared/fileSources'
import { sameName } from '../shared/names'
import { firstWord } from '../shared/plans'
import type { CatalogColumn, CatalogDatabase, CellValue } from '../shared/protocol'
import { isPunct } from '../shared/tokenTests'
import { literal } from './text'

/** The most files learnt of one run: a script that loads a folder may name hundreds. */
export const MOST_FILES = 20
/** The most columns told of one file. */
const MOST_COLUMNS = 2000
/** The longest statement that is looked through for files, in characters. */
const LONGEST_SCRIPT = 200_000
/** How long DuckDB gets for the files of one run. It looks at the start of a file only, but a file may be on a slow drive. */
const LEARNING_MS = 5000
/** How often DuckDB is told to stop after that, as it forgets what comes before a query has begun. */
const INTERRUPT_AGAIN_MS = 50
/** How long a run that names a file waits for DuckDB to let go of it here. */
const RELEASE_MS = 1000
/** How many files' columns are kept, to be told again while the file has not changed. */
const MOST_KEPT = 200

/** The files a statement has read, and what decided, as it ran, which files their names meant in its query window. */
export interface FilesRead {
  sources: FileSource[]
  /** The names of the window's own temporary tables, views and macros, and of what the run has made. */
  taken: string[]
  /** The folders a relative path is looked for in, and the one ~ stands for, where the window has set any. */
  searchPath: string
  home: string
}

/** What CREATE makes that a name in FROM can mean, and the words that can stand before that. */
const MAKES = new Set(['table', 'view', 'macro', 'function'])
const BEFORE_MADE = new Set(['or', 'replace', 'temp', 'temporary', 'persistent', 'unlogged'])

/** The kind of thing a CREATE statement makes, and the token of that word; null for any other statement. */
function made(tokens: Token[], start: number): { kind: string; at: number } | null {
  if (tokens[start]?.word !== 'create') return null
  let at = start + 1
  while (BEFORE_MADE.has(tokens[at]?.word ?? '')) at++
  return MAKES.has(tokens[at]?.word ?? '') ? { kind: tokens[at].word, at } : null
}

/** The name that a statement gives a table, a view or a macro it makes, without its schema; null for one that makes none. */
export function nameMade(statement: string): string | null {
  if (firstWord(statement) !== 'create') return null
  // The name is at its start, however many rows come after it.
  const { tokens } = lex(statement.slice(0, 2000), -1)
  const found = made(tokens, 0)
  if (!found) return null
  let at = found.at + 1
  if (tokens[at]?.word === 'if' && tokens[at + 2]?.word === 'exists') at += 3
  while (isPunct(tokens[at + 1], '.') && tokens[at + 2]) at += 2
  return tokens[at]?.value ?? null
}

/**
 * The files on this computer that the statements of a script read as tables, each once. Not one whose name is that of a
 * query in WITH, nor those of the body of a macro, which CREATE MACRO keeps for later without reading them.
 */
export function filesIn(script: string): FileSource[] {
  // Most statements read no file. A long one is all but always rows to insert, which would take a while to go through.
  if (script.length > LONGEST_SCRIPT || !/['"]/.test(script) || !/\b(?:from|join|using|pivot|unpivot|pivot_wider|pivot_longer)\b/i.test(script)) return []
  const { tokens } = lex(script, -1)
  const inside = enclosingBrackets(tokens)
  const found = new Map<string, FileSource>()
  for (let start = 0; start < tokens.length; start++) {
    let end = start
    while (end < tokens.length && !isPunct(tokens[end], ';')) end++
    const kind = made(tokens, start)?.kind
    if (kind !== 'macro' && kind !== 'function') {
      const { references, ctes } = readStatement(tokens, inside, start, end, new Set(), undefined)
      for (const { source } of references) {
        if (!source || source.texts.some(isRemote)) continue
        if (source.reader === null && ctes.some(({ name }) => sameName(name, source.texts[0]))) continue
        found.set(source.sql, source)
      }
    }
    start = end
  }
  return [...found.values()].slice(0, MOST_FILES)
}

/** Whether a name in the script means a table, a view or a macro of the user's rather than the file or DuckDB's own reader. */
function isTaken({ reader, texts }: FileSource, taken: string[], catalog: CatalogDatabase[]): boolean {
  const wanted = reader ?? texts[0]
  const names = catalog.flatMap(({ objects, macros }) => (reader === null ? objects : macros).map(({ name }) => name))
  return [...taken, ...names].some((name) => sameName(name, wanted))
}

/** What there is at a path. Null for a pattern, a path from a folder that is not known here, and a text that is no path. */
async function lookAt(path: string): Promise<Stats | null> {
  try {
    return await stat(path)
  } catch {
    return null
  }
}

/** The files of one run to be learnt. */
interface Learning {
  reads: FilesRead[]
  stopped: boolean
  /** Has DuckDB stop, while it is at it. */
  stop?: () => void
}

/** Learns the columns of files, one run's at a time. */
export class FileColumnsReader {
  private queue: Promise<unknown> = Promise.resolve()
  private readonly waiting = new Set<Learning>()
  /** What was learnt of files that are known not to have changed since. */
  private readonly kept = new Map<string, { stamp: string; columns: CatalogColumn[] }>()

  constructor(private readonly instance: DuckDBInstance) {}

  /**
   * The columns of the files a run has read, by how each is written; those DuckDB cannot say in time are left out.
   * `catalog` is what is in the databases since. On a connection of its own, which has neither the transaction of the
   * query window nor its profile, and which knows none of the window's objects by name.
   */
  learn(reads: FilesRead[], catalog: CatalogDatabase[]): Promise<FileColumns> {
    const known = reads.map((read) => ({ ...read, sources: read.sources.filter((source) => !isTaken(source, read.taken, catalog)) }))
    const learning: Learning = { reads: known.filter(({ sources }) => sources.length > 0), stopped: false }
    if (learning.reads.length === 0) return Promise.resolve({})
    this.waiting.add(learning)
    const done = this.queue.then(() => this.columnsOf(learning)).finally(() => this.waiting.delete(learning))
    this.queue = done.catch(() => undefined)
    return done
  }

  /** Stops what is under way or waits, as the app is closing. */
  stop(): void {
    for (const learning of this.waiting) {
      learning.stopped = true
      learning.stop?.()
    }
  }

  /**
   * Lets go of the files a script names, which is about to run and may write one of them: Windows does not let a file
   * be replaced while it is open. A run that reads them has them learnt again.
   */
  async release(script: string): Promise<void> {
    if (this.waiting.size === 0) return
    const text = script.toLowerCase()
    let wait = false
    for (const learning of this.waiting) {
      if (!learning.reads.some(({ sources }) => sources.some(({ file }) => text.includes(file.toLowerCase())))) continue
      learning.stopped = true
      learning.stop?.()
      wait = true
    }
    if (!wait) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([this.queue, new Promise((done) => (timer = setTimeout(done, RELEASE_MS)))])
    clearTimeout(timer)
  }

  private async columnsOf(learning: Learning): Promise<FileColumns> {
    const columns: Record<string, CatalogColumn[]> = {}
    if (learning.stopped) return columns
    const connection = await this.instance.connect()
    let again: ReturnType<typeof setInterval> | undefined
    const stop = (): void => {
      learning.stopped = true
      connection.interrupt()
      again ??= setInterval(() => connection.interrupt(), INTERRUPT_AGAIN_MS)
    }
    const timer = setTimeout(stop, LEARNING_MS)
    learning.stop = stop
    try {
      for (const { sources, searchPath, home } of learning.reads) {
        await connection.run(`SET SESSION file_search_path = ${literal(searchPath)}`)
        await connection.run(`SET SESSION home_directory = ${literal(home)}`)
        for (const source of sources) {
          if (learning.stopped) return columns
          const looked = await Promise.all(source.texts.map(lookAt))
          // A pipe or a device gives what is in it once: reading it again would wait, or take it from another.
          if (looked.some((found) => found && !found.isFile() && !found.isDirectory())) continue
          // Only of a file named in full by itself: what a pattern, a list or a relative path stands for may have
          // changed without this showing it.
          const file = source.sql.includes('[') || !isAbsolute(source.texts[0]) ? null : looked[0]
          const stamp = file?.isFile() ? `${file.mtimeMs} ${file.size}` : null
          const known = this.kept.get(source.sql)
          let found = stamp !== null && known?.stamp === stamp ? known.columns : null
          found ??= await describe(connection, source).catch(() => null)
          if (!found) continue
          columns[source.sql] = found
          this.kept.delete(source.sql)
          if (stamp !== null) this.kept.set(source.sql, { stamp, columns: found })
          if (this.kept.size > MOST_KEPT) this.kept.delete(this.kept.keys().next().value!)
        }
      }
    } finally {
      clearTimeout(timer)
      clearInterval(again)
      learning.stop = undefined
      connection.closeSync()
    }
    return columns
  }
}

async function describe(connection: DuckDBConnection, { sql, reader }: FileSource): Promise<CatalogColumn[]> {
  const read = await connection.runAndReadAll(`DESCRIBE SELECT * FROM ${reader === null ? sql : `system.main.${sql}`}`)
  return (read.getRowsJson() as CellValue[][])
    .slice(0, MOST_COLUMNS)
    .map(([name, type]) => ({ name: String(name), type: String(type), nullable: true }))
}
