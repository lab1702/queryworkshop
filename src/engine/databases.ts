/** The databases attached to DuckDB: how one is found by its name or its file, and told from another. */
import { realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { DuckDBConnection, Json } from '@duckdb/node-api'
import { quotedName as ident, sameName } from '../shared/names'

export interface AttachedDatabase {
  name: string
  /** DuckDB's number for this attach of it, which a later attach under the same name does not reuse. */
  oid: string
  path: string | null
  readOnly: boolean
  /** The kind of database: `duckdb` for DuckDB's own files. */
  type: string
  /** Whether it was attached with a key. DuckDB does not give the key back. */
  encrypted: boolean
  /** The names of the options it was attached with, beyond its kind, its key and whether it is read-only. */
  options: string[]
}

/**
 * Which database a name stood for when a query window went into it. A file is known by its real path,
 * so that the same file opened again, as Reopen and Open do, is still the same database; one with no
 * file, as one in memory, by DuckDB's number for that attach of it.
 */
export interface DatabaseIdentity {
  oid: string
  path: string | null
  type: string
}

/** The identity of a database as DuckDB lists it: a path it reports as empty is no file. */
export function identityOf(oid: Json, path: Json, type: Json): DatabaseIdentity {
  return { oid: String(oid), path: typeof path === 'string' && path !== '' ? path : null, type: String(type).toLowerCase() }
}

/**
 * Whether two identities are of the same database. Both paths are as DuckDB listed them, so the same
 * file is nearly always the same text, and is taken so without asking the file system: this is asked
 * before every run, and a file on a network share that has gone away could hold the engine up for as
 * long as the share takes to time out. Only two texts that differ are each resolved to the real file.
 */
export function sameDatabase(a: DatabaseIdentity, b: DatabaseIdentity): boolean {
  if (a.path !== null && b.path !== null) return a.type === b.type && (a.path === b.path || samePath(a.path, b.path))
  return a.path === null && b.path === null && a.oid === b.oid
}

/**
 * The entry of `list` that has the name `name`: the one spelled exactly so if
 * there is one, else one DuckDB takes for the same name.
 */
export function byName<T>(list: T[], nameOf: (entry: T) => string, name: string): T | undefined {
  return list.find((entry) => nameOf(entry) === name) ?? list.find((entry) => sameName(nameOf(entry), name))
}

/**
 * The one real name of a file, whatever links or short names the path went
 * through. For a file that is not there yet, the real name of its folder with
 * the file's name.
 */
export function realPath(path: string): string {
  const full = resolve(path)
  try {
    return realpathSync.native(full)
  } catch {
    try {
      return join(realpathSync.native(dirname(full)), basename(full))
    } catch {
      return full
    }
  }
}

/** Whether two paths name the same file. DuckDB reports a database under its real name, not the one it was given. */
export function samePath(a: string, b: string): boolean {
  const left = realPath(a)
  const right = realPath(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** The kinds of database file that attaching by path alone opens as they are: DuckDB tells them by their header. */
export const REOPENABLE_TYPES = new Set(['duckdb', 'sqlite'])

/**
 * What a database was attached with that Query Workshop cannot repeat when it attaches the file
 * again, as a phrase for a message, or null when there is nothing. DuckDB does not give a key back,
 * and the options are known only by name.
 */
export function unrepeatable(database: AttachedDatabase): string | null {
  if (database.encrypted) return 'an encryption key'
  return database.options.length > 0 ? `options (${database.options.join(', ')})` : null
}

/**
 * The names of those that are in memory, and go with the app. DuckDB attaches a CSV, JSON or Parquet file as one too,
 * with views on the file in it. Of another kind of database it need not know a path, wherever that is kept.
 */
export function inMemory(databases: AttachedDatabase[]): string[] {
  return databases.filter(({ path, type }) => path === null && type.toLowerCase() === 'duckdb').map(({ name }) => name)
}

/**
 * The databases attached now but for DuckDB's own, by name whatever the case. Not in the order they were attached:
 * opening one again read-only or read-write attaches it anew, and it would move to the end. `unlistedOptions` are the
 * options that DuckDB does not list for a
 * database, by the database's number.
 */
export async function attachedDatabases(
  connection: DuckDBConnection,
  unlistedOptions: ReadonlyMap<string, string[]>
): Promise<AttachedDatabase[]> {
  const reader = await connection.runAndReadAll(
    'SELECT database_name, database_oid, path, readonly, type, encrypted, options FROM system.main.duckdb_databases() WHERE NOT internal ORDER BY system.main.lower(database_name) ASC, database_name ASC'
  )
  return (reader.getRowsJson() as Json[][]).map(([name, oid, path, readOnly, type, encrypted, options]) => ({
    name: String(name),
    oid: String(oid),
    path: typeof path === 'string' ? path : null,
    readOnly: readOnly === true,
    type: String(type),
    encrypted: encrypted === true,
    // A map comes as its entries, each a key and a value.
    options: [
      ...(Array.isArray(options)
        ? options.map((option) => String(option !== null && typeof option === 'object' && 'key' in option ? option.key : option))
        : []),
      ...(unlistedOptions.get(String(oid)) ?? [])
    ]
  }))
}

/**
 * The entries of a search path as DuckDB writes it, each with the database it
 * names: `memory.main,"my db".main`. Names in double quotes may hold commas
 * and dots, and a doubled quote stands for one. An entry of one name, as in
 * `main,sales`, is a schema of the current database, whatever database has
 * that name too: DuckDB keeps one written so only where there is such a
 * schema, and writes one that names a database out in full, as `sales.main`.
 * Such an entry names no database. `schema` is the text after the database's name.
 */
export function searchPathEntries(path: string): { text: string; database?: string; schema?: string }[] {
  const entries: { text: string; database?: string; schema?: string }[] = []
  let start = 0
  let database: string | undefined
  let dot = 0
  let name = ''
  let quoted = false
  for (let index = 0; index <= path.length; index++) {
    const char = path[index]
    if (quoted) {
      if (char === '"' && path[index + 1] === '"') {
        name += '"'
        index++
      } else if (char === '"') quoted = false
      else name += char ?? ''
    } else if (char === '"') quoted = true
    else if (char === '.' && database === undefined) {
      database = name
      dot = index
      name = ''
    } else if (char === ',' || char === undefined) {
      const text = path.slice(start, index).trim()
      const named = database === undefined ? {} : { database: database.trim(), schema: path.slice(dot + 1, index).trim() }
      if (text !== '') entries.push({ text, ...named })
      start = index + 1
      database = undefined
      name = ''
    } else name += char
  }
  return entries
}

/** The search path `path` for when the database `from` has the name `to`, as its file can when it is opened again. */
export function renameInSearchPath(path: string, from: string, to: string): string {
  if (sameName(from, to)) return path
  return searchPathEntries(path)
    .map(({ text, database, schema }) => (database !== undefined && sameName(database, from) ? `${ident(to)}.${schema}` : text))
    .join(',')
}
