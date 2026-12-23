/** What is in the databases, as Object Explorer shows it. */
import type { DuckDBConnection } from '@duckdb/node-api'
import type { CatalogDatabase, CatalogMacro, CatalogObject, CellValue } from '../shared/protocol'
import { addKeys, commented, readKeys, readSchemas } from './catalogDetails'
import type { KeyRows } from './catalogDetails'
import { REOPENABLE_TYPES, unrepeatable } from './databases'
import type { AttachedDatabase } from './databases'
import { errorText, logFailure } from './errors'
import { macroParameters } from './macros'
import { literal } from './text'

/** How many times as long as it took to fail a database is left alone, unless the user asks for it or a run may have touched it. */
const LEFT_ALONE = 4

/**
 * Which databases that are being left alone for having failed are asked all the same: `true` for every one,
 * as when the user asks for the catalog, or those for which `touched` holds, as after a run: see `touchedBy`.
 */
export type Asking = boolean | { touched: (database: AttachedDatabase) => boolean }

/**
 * Reads what is in the databases, and lists one that cannot be read with why. DuckDB reads them all in one
 * query, which fails when any of them fails: a SQLite file that another program has locked, or that is
 * no longer a database, would otherwise keep every other database's changes from being seen.
 *
 * DuckDB's own databases are read together. Every other kind, as SQLite, Postgres or MySQL, is another
 * program's too, which can lock it: each of those is read by itself, so that a lock is waited for once, and
 * not once in the reading of all and again in that of the one. Reading them together would be quicker by a
 * millisecond or two a file, which is not seen after a run, where a second wait on a lock holds Format,
 * Script As and the answers to attaching for some seven seconds more.
 */
export class CatalogReader {
  /**
   * The databases that could not be read the last time they were asked, by DuckDB's number for each: why, and
   * until when they are not asked again unless a run may have touched them. A locked SQLite file is waited for
   * before it fails, some seven seconds for each of DuckDB's lists that takes it in, which `readContents` has
   * come to once; and the catalog is read after every run.
   */
  private readonly unreadable = new Map<string, { problem: string; until: number }>()

  /** The keys, indexes and triggers as they were last read, by DuckDB's number for the database each is in. */
  private keys: KeyRows = { keys: [], indexes: [], triggers: [] }

  /**
   * The databases with their tables, views and columns, and their macros. `asking` says which of those that have
   * just failed are asked again; the others are as they were. Throws when not one of them can be read.
   */
  async read(connection: DuckDBConnection, databases: AttachedDatabase[], asking: Asking = false): Promise<CatalogDatabase[]> {
    for (const oid of this.unreadable.keys()) {
      if (!databases.some((database) => database.oid === oid)) this.unreadable.delete(oid)
    }
    const together = databases.filter((database) => database.type.toLowerCase() === 'duckdb' && !this.unreadable.has(database.oid))
    const alone = databases.filter((database) => !together.includes(database))
    const read = new Map<string, CatalogDatabase>()
    const oids = new Map<CatalogObject, string>()
    const failed = (database: AttachedDatabase, error: unknown, started: number): void => {
      const now = performance.now()
      read.delete(database.oid)
      // Said once in the log, and not after every run.
      if (!this.unreadable.has(database.oid)) logFailure('Could not read what is in a database', error)
      this.unreadable.set(database.oid, { problem: errorText(error).split('\n')[0], until: now + (now - started) * LEFT_ALONE })
    }
    const readAlone = async (database: AttachedDatabase): Promise<void> => {
      const started = performance.now()
      try {
        const [found] = await readContents(connection, [database], oids, `= ${literal(database.name)}`)
        read.set(database.oid, found)
        this.unreadable.delete(database.oid)
      } catch (error) {
        failed(database, error, started)
      }
    }
    const asked = (database: AttachedDatabase): boolean => {
      const last = this.unreadable.get(database.oid)
      if (last === undefined || asking === true) return true
      if (asking !== false && asking.touched(database)) return true
      return performance.now() >= last.until
    }
    if (together.length > 0) {
      try {
        // Without a condition when there is nothing to leave out, as is nearly always so.
        const names = alone.map((database) => literal(database.name)).join(', ')
        const found = await readContents(connection, together, oids, names === '' ? undefined : `NOT IN (${names})`)
        for (const [index, database] of together.entries()) read.set(database.oid, found[index])
      } catch {
        // Which of them it was is not said, so each is asked.
        for (const database of together) await readAlone(database)
      }
    }
    for (const database of alone) {
      if (asked(database)) await readAlone(database)
    }
    if (read.size === 0 && databases.length > 0) throw new Error(this.unreadable.get(databases[0].oid)?.problem)
    // The macros of all at once, as DuckDB lists them together with its own functions, which takes as long
    // for one database as for all. Not even a locked SQLite file is waited for in that.
    const readNow = databases.filter((database) => read.has(database.oid))
    const unread = databases.filter((database) => !read.has(database.oid)).map((database) => literal(database.name))
    try {
      await readMacros(connection, [...read.values()], unread.length === 0 ? undefined : `NOT IN (${unread.join(', ')})`)
    } catch {
      for (const database of readNow) {
        const started = performance.now()
        try {
          await readMacros(connection, [read.get(database.oid)!], `= ${literal(database.name)}`)
        } catch (error) {
          failed(database, error, started)
        }
      }
      if (read.size === 0) throw new Error(this.unreadable.get(databases[0].oid)?.problem)
    }
    // DuckDB has no list of the keys and indexes of some databases only: while one cannot be read, those of the
    // others are as they were: a table made meanwhile has its keys shown, and an index dropped goes, once all can be read again.
    if (databases.every((database) => read.has(database.oid))) {
      try {
        this.keys = await readKeys(connection)
      } catch (error) {
        logFailure('Could not read the keys and indexes', error)
      }
    }
    addKeys(this.keys, read, oids)
    return databases.map(
      (database) => read.get(database.oid) ?? { ...emptyEntry(database), problem: this.unreadable.get(database.oid)!.problem }
    )
  }
}

/** A database as the catalog lists it, with nothing in it yet. */
function emptyEntry(database: AttachedDatabase): CatalogDatabase {
  return {
    name: database.name,
    path: database.path,
    readOnly: database.readOnly,
    objects: [],
    macros: [],
    // The app reopens a remembered database with nothing but its path, its name and whether it is
    // read-only. One that needs its kind, a key or other options to open would fail at every launch.
    // DuckDB knows a SQLite file by its header, as it does when the app opens one, so that kind needs no TYPE.
    ...(REOPENABLE_TYPES.has(database.type.toLowerCase()) && unrepeatable(database) === null ? {} : { reopenable: false })
  }
}

/**
 * The databases of `databases` with their tables, views and columns, in their order. What is in each is by name whatever
 * the case, as DuckDB compares names: by the bytes of a name alone, Zone would come before address. Their macros are read by
 * `readMacros`. `named` is a condition on the database's name for when these are not all there are: DuckDB does
 * not open a database that it leaves out. Notes in `oids` DuckDB's number for each table of its own databases. One
 * of another kind, as SQLite, has its tables numbered anew each time they are listed.
 */
async function readContents(
  connection: DuckDBConnection,
  databases: AttachedDatabase[],
  oids: Map<CatalogObject, string>,
  named?: string
): Promise<CatalogDatabase[]> {
  const where = condition(named)
  // DuckDB's own functions, named in full: a table macro of the same name in the home database would
  // otherwise answer in their place. The columns first: each of DuckDB's lists waits for a locked SQLite
  // file by itself, and the columns are one list where the tables and views are two, so that a locked file
  // is given up after one wait and not two.
  const columns = await query(
    connection,
    `SELECT database_name, schema_name, table_name, column_name, data_type, is_nullable, is_generated, comment, column_default
     FROM system.main.duckdb_columns() WHERE ${where}
     ORDER BY database_name ASC, schema_name ASC, table_name ASC, column_index ASC`
  )
  const objects = await query(
    connection,
    `SELECT database_name, schema_name, table_name, 'table', comment, table_oid FROM system.main.duckdb_tables() WHERE ${where}
     UNION ALL
     SELECT database_name, schema_name, view_name, 'view', comment, NULL FROM system.main.duckdb_views() WHERE ${where}
     ORDER BY 1 ASC, system.main.lower(schema_name) ASC, 2 ASC, system.main.lower(table_name) ASC, 3 ASC`
  )

  const byDatabase = new Map(databases.map((database) => [database.name, emptyEntry(database)]))
  const numbered = new Set(databases.filter(({ type }) => type.toLowerCase() === 'duckdb').map(({ name }) => name))
  const byObject = new Map<string, CatalogObject>()
  for (const [database, schema, name, kind, comment, oid] of objects) {
    const object: CatalogObject = {
      kind: kind === 'view' ? 'view' : 'table',
      schema: String(schema),
      name: String(name),
      columns: [],
      ...commented(comment)
    }
    byDatabase.get(String(database))?.objects.push(object)
    byObject.set(key(database, schema, name), object)
    if (object.kind === 'table' && numbered.has(String(database))) oids.set(object, String(oid))
  }
  for (const [database, schema, table, column, type, nullable, generated, comment, byDefault] of columns) {
    byObject.get(key(database, schema, table))?.columns.push({
      name: String(column),
      type: String(type),
      nullable: nullable === true,
      ...(generated === true ? { generated } : typeof byDefault === 'string' ? { default: byDefault } : {}),
      ...commented(comment)
    })
  }
  try {
    await readSchemas(connection, byDatabase, named)
  } catch (error) {
    // Read together, each database is then read by itself. One that has only these lists fail, as another program's
    // kind of database may, has its tables shown all the same.
    if (databases.length > 1) throw error
    logFailure('Could not read the schemas of a database', error)
  }
  return [...byDatabase.values()]
}

/** Adds to each of `entries` its macros. `named` is as for `readContents`. */
async function readMacros(connection: DuckDBConnection, entries: CatalogDatabase[], named?: string): Promise<void> {
  // An overload is a row of its own. DuckDB lists them in no order of its own: fewest parameters first.
  const macros = await query(
    connection,
    `SELECT database_name, schema_name, function_name, function_type = 'table_macro', parameters, parameter_types, comment
     FROM system.main.duckdb_functions() WHERE ${condition(named)} AND function_type IN ('macro', 'table_macro')
     ORDER BY 1 ASC, system.main.lower(schema_name) ASC, 2 ASC, system.main.lower(function_name) ASC, 3 ASC, 4 ASC,
       system.main.len(parameters) ASC, system.main.array_to_string(parameters, ',') ASC`
  )
  const byDatabase = new Map(entries.map((entry) => [entry.name, entry]))
  const byMacro = new Map<string, CatalogMacro>()
  for (const [database, schema, name, table, parameters, types, comment] of macros) {
    const id = key(database, schema, name, table)
    let macro = byMacro.get(id)
    if (!macro) {
      macro = { schema: String(schema), name: String(name), table: table === true, overloads: [], ...commented(comment) }
      byMacro.set(id, macro)
      byDatabase.get(String(database))?.macros.push(macro)
    }
    macro.overloads.push(macroParameters(parameters, types))
  }
}

/** The condition on DuckDB's lists for the databases `named` says, as for `readContents`. */
function condition(named: string | undefined): string {
  return named === undefined ? 'NOT internal' : `NOT internal AND database_name ${named}`
}

async function query(connection: DuckDBConnection, sql: string): Promise<CellValue[][]> {
  return (await connection.runAndReadAll(sql)).getRowsJson() as CellValue[][]
}

/** One key for the parts of a name, as a schema and a table in a database. */
function key(...parts: CellValue[]): string {
  return JSON.stringify(parts)
}
