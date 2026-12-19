import { existsSync } from 'node:fs'
import { basename, extname, resolve } from 'node:path'
import {
  DuckDBConnection,
  DuckDBInstance,
  DuckDBResult,
  DuckDBTypeId,
  JsonDuckDBValueConverter,
  ResultReturnType,
  version
} from '@duckdb/node-api'
import { joinScript, splitBatches, splitScript } from '../shared/batches'
import { sameTokens } from '../shared/tokens'
import type {
  AttachResult,
  CatalogDatabase,
  CatalogObject,
  CellValue,
  ColumnInfo,
  FormatResult,
  RunEvent,
  RunRequest,
  RunStatus
} from '../shared/protocol'

/** Rows kept per result set. Paging past this is future work; hitting it is reported. */
export const DEFAULT_ROW_LIMIT = 200_000

const NUMERIC_TYPES = new Set<DuckDBTypeId>([
  DuckDBTypeId.TINYINT,
  DuckDBTypeId.SMALLINT,
  DuckDBTypeId.INTEGER,
  DuckDBTypeId.BIGINT,
  DuckDBTypeId.HUGEINT,
  DuckDBTypeId.UTINYINT,
  DuckDBTypeId.USMALLINT,
  DuckDBTypeId.UINTEGER,
  DuckDBTypeId.UBIGINT,
  DuckDBTypeId.UHUGEINT,
  DuckDBTypeId.FLOAT,
  DuckDBTypeId.DOUBLE,
  DuckDBTypeId.DECIMAL
])

interface ActiveRun {
  runId: string
  cancelled: boolean
  /** Set when the tab was closed mid-run; the connection is dropped once the run ends. */
  closeWhenDone: boolean
  connection?: DuckDBConnection
  /** Resolves when the run has ended and its tab is free again. */
  finished: Promise<void>
  finish: () => void
}

export type Emit = (event: RunEvent) => void

export interface SessionOptions {
  rowLimit?: number
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A name as a quoted SQL identifier. */
function ident(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

/** Text as a SQL string literal. */
function literal(text: string): string {
  return `'${text.replaceAll("'", "''")}'`
}

/** DuckDB compares database names without regard to case. */
function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

function samePath(a: string, b: string): boolean {
  const left = resolve(a)
  const right = resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function notAttached(database: string): Error {
  return new Error(
    `Database "${database}" is not attached, so nothing was run. ` +
      'Open it again, or pick another database for this query window.'
  )
}

function plural(count: number, noun: string): string {
  return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`
}

interface AttachedDatabase {
  name: string
  path: string | null
  readOnly: boolean
}

/**
 * One DuckDB instance: its home database (in memory, unless a file was given)
 * plus any database files attached to it. Every query tab gets its own
 * connection, so the current database, temporary tables and settings stay
 * private to a tab as they do in SSMS.
 */
export class EngineSession {
  readonly duckdbVersion = version()
  private readonly connections = new Map<string, DuckDBConnection>()
  private readonly runs = new Map<string, ActiveRun>()
  /** For work that is not a tab's own: reading the catalog, formatting. */
  private utilityConnection?: DuckDBConnection
  private utilityQueue: Promise<unknown> = Promise.resolve()
  /** Each tab connection's current database, as last seen. */
  private readonly tabDatabases = new Map<string, string>()
  /** Attach, detach and USE run one at a time, and a run waits for them before it starts. */
  private adminQueue: Promise<unknown> = Promise.resolve()

  private constructor(
    private readonly instance: DuckDBInstance,
    /** Name of the database the instance was opened on: `memory` for an in-memory one. */
    readonly database: string,
    private readonly rowLimit: number
  ) {}

  static async open(database = ':memory:', options: SessionOptions = {}): Promise<EngineSession> {
    const instance = await DuckDBInstance.create(database)
    const connection = await instance.connect()
    const reader = await connection.runAndReadAll('SELECT current_database()')
    const session = new EngineSession(instance, String(reader.getRows()[0][0]), options.rowLimit ?? DEFAULT_ROW_LIMIT)
    session.utilityConnection = connection
    return session
  }

  /** Runs a script and reports progress through `emit`. Never rejects; always ends with `runEnd`. */
  async run(request: RunRequest, emit: Emit): Promise<void> {
    const { tabId, runId, sql } = request
    const scope = { tabId, runId }

    // A cancelled run may still be unwinding; wait for it. A live one blocks the tab.
    for (let previous = this.runs.get(tabId); previous; previous = this.runs.get(tabId)) {
      if (!previous.cancelled) {
        emit({ ...scope, type: 'message', severity: 'error', text: 'A query is already running in this tab.' })
        emit({ ...scope, type: 'runEnd', status: 'error', elapsedMs: 0, database: this.databaseOf(tabId) })
        return
      }
      await previous.finished
    }

    let finish = (): void => undefined
    const finished = new Promise<void>((resolve) => (finish = resolve))
    const run: ActiveRun = { runId, cancelled: false, closeWhenDone: false, finished, finish }
    this.runs.set(tabId, run)
    // The tab is now marked busy, so a detach will not touch it; let one already under way finish.
    await this.adminQueue
    const started = performance.now()
    // A tab without a connection yet is in the database it asks for, or in none if that fails.
    let database = this.connections.has(tabId) ? this.databaseOf(tabId) : (request.database ?? this.database)

    let status: RunStatus = 'ok'
    let messageCount = 0
    let nextResultId = 0
    const info = (text: string): void => {
      messageCount++
      emit({ ...scope, type: 'message', severity: 'info', text })
    }

    const batches = splitBatches(sql)
    let batchLine = 1
    try {
      const connection = await this.connectionFor(tabId, request.database)
      run.connection = connection
      // Another tab's script may have detached this tab's database. Running the
      // script somewhere else instead could change the wrong data, so stop.
      if ((await this.currentDatabase(connection)) === null) throw notAttached(this.databaseOf(tabId))
      batchLoop: for (const batch of batches) {
        batchLine = batch.startLine
        if (run.cancelled) break
        // Parses the whole batch up front: a syntax error anywhere in a batch
        // stops it before any of its statements run, as in SSMS.
        const extracted = await connection.extractStatements(batch.sql)
        for (let index = 0; index < extracted.count; index++) {
          if (run.cancelled) break batchLoop
          const prepared = await extracted.prepare(index)
          try {
            // A cancel that arrived while preparing interrupted nothing; honour it here.
            if (run.cancelled) break batchLoop
            const result = await prepared.stream()
            try {
              await this.emitResult(result, run, scope, nextResultId, emit, info)
              if (result.returnType === ResultReturnType.QUERY_RESULT) nextResultId++
            } finally {
              // An unread streaming result blocks its connection until closed.
              result.closeSync()
            }
          } finally {
            prepared.destroySync()
          }
        }
      }
    } catch (error) {
      if (!run.cancelled) {
        status = 'error'
        const where = batches.length > 1 ? `Batch starting at line ${batchLine}:\n` : ''
        emit({ ...scope, type: 'message', severity: 'error', text: where + errorText(error) })
      }
    } finally {
      // The script may have changed database with USE.
      // From here a cancel has nothing to interrupt; it must not hit the query below.
      const connection = run.connection
      run.connection = undefined
      if (connection && !run.closeWhenDone) database = await this.syncDatabase(tabId, connection)
      this.runs.delete(tabId)
      if (run.closeWhenDone) this.dropConnection(tabId)
      run.finish()
    }

    if (run.cancelled) {
      status = 'cancelled'
      emit({ ...scope, type: 'message', severity: 'info', text: 'Query was cancelled by user.' })
    } else if (status === 'ok' && messageCount === 0) {
      emit({ ...scope, type: 'message', severity: 'info', text: 'Commands completed successfully.' })
    }
    emit({ ...scope, type: 'runEnd', status, elapsedMs: Math.round(performance.now() - started), database })
  }

  /**
   * Attaches a database file. With `create` the file may be new; otherwise it
   * must exist, so that a stale path is an error and not a new empty database.
   */
  attach(options: {
    path: string
    readOnly: boolean
    create: boolean
    alias?: string
    reserved?: string[]
  }): Promise<AttachResult> {
    return this.admin(async (connection) => {
      const path = resolve(options.path)
      const attached = await this.attachedDatabases(connection)
      const existing = attached.find((database) => database.path !== null && samePath(database.path, path))
      if (existing) return { name: existing.name, readOnly: existing.readOnly, alreadyAttached: true }
      if (!options.create && !existsSync(path)) throw new Error(`The file "${path}" does not exist.`)

      // DuckDB keeps these names for itself.
      const taken = new Set(
        ['system', 'temp', 'main', ...(options.reserved ?? []), ...attached.map((database) => database.name)].map(
          (name) => name.toLowerCase()
        )
      )
      const base = options.alias || basename(path, extname(path)) || 'database'
      let name = base
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}_${n}`

      await connection.run(`ATTACH ${literal(path)} AS ${ident(name)}${options.readOnly ? ' (READ_ONLY)' : ''}`)
      return { name, readOnly: options.readOnly, alreadyAttached: false }
    })
  }

  /**
   * Detaches a database, which closes its file. Tabs that were using it are
   * switched to the home database first: a connection whose database vanishes
   * can run nothing until it is given another one.
   */
  detach(name: string): Promise<void> {
    return this.admin(async (connection) => {
      if (sameName(name, this.database)) throw new Error(`"${name}" is this session's own database and cannot be detached.`)
      await this.requireQuiet(name)
      const moved = await this.moveTabsOff(name)
      try {
        await connection.run(`DETACH ${ident(name)}`)
      } catch (error) {
        await this.moveTabsTo(moved, name)
        throw error
      }
    })
  }

  /** Reopens an attached database file read-only or read-write. Tabs using it stay on it. */
  setReadOnly(name: string, readOnly: boolean): Promise<void> {
    return this.admin(async (connection) => {
      const database = (await this.attachedDatabases(connection)).find((entry) => sameName(entry.name, name))
      if (!database) throw new Error(`Database "${name}" is not attached.`)
      if (database.path === null) throw new Error(`"${name}" is not a database file.`)
      if (database.readOnly === readOnly) return

      const attach = (mode: boolean): Promise<unknown> =>
        connection.run(`ATTACH ${literal(database.path!)} AS ${ident(database.name)}${mode ? ' (READ_ONLY)' : ''}`)
      await this.requireQuiet(database.name)
      const moved = await this.moveTabsOff(name)
      try {
        await connection.run(`DETACH ${ident(database.name)}`)
      } catch (error) {
        await this.moveTabsTo(moved, database.name)
        throw error
      }
      try {
        await attach(readOnly)
      } catch (error) {
        // Put it back the way it was rather than leave the user without their database.
        await attach(database.readOnly).catch(() => undefined)
        await this.moveTabsTo(moved, database.name)
        throw error
      }
      await this.moveTabsTo(moved, database.name)
    })
  }

  /** Makes `database` the tab's current database. Resolves to its name as DuckDB spells it. */
  useDatabase(tabId: string, database: string): Promise<string> {
    return this.admin(async () => {
      if (this.runs.has(tabId)) throw new Error('A query is running in this tab.')
      const connection = await this.connectionFor(tabId)
      await connection.run(`USE ${ident(database)}`)
      return this.syncDatabase(tabId, connection)
    })
  }

  cancel(tabId: string, runId: string): void {
    const run = this.runs.get(tabId)
    if (!run || run.runId !== runId) return
    run.cancelled = true
    run.connection?.interrupt()
  }

  /** Cancels every running query but keeps the tabs' connections. */
  cancelAll(): void {
    for (const run of this.runs.values()) {
      run.cancelled = true
      run.connection?.interrupt()
    }
  }

  /** Drops the tab's connection, cancelling whatever it is running first. */
  closeTab(tabId: string): void {
    const run = this.runs.get(tabId)
    if (run) {
      run.closeWhenDone = true
      run.cancelled = true
      run.connection?.interrupt()
    } else {
      this.dropConnection(tabId)
    }
  }

  /** Lists user databases with their tables, views and columns. */
  catalog(): Promise<CatalogDatabase[]> {
    return this.utility((connection) => this.readCatalog(connection))
  }

  /**
   * Reformats a script with DuckDB's own formatter, `duckdb_format_sql`, at
   * its default settings: the formatter the DuckDB CLI ships with. `GO` lines
   * stay where they are. A batch that does not parse is left untouched and
   * reported, since the formatter would rearrange it without complaint. So is
   * a batch whose formatted text would no longer mean the same.
   */
  format(script: string): Promise<FormatResult> {
    return this.utility(async (connection) => {
      const parts = splitScript(script)
      const batchCount = parts.filter((part) => part.kind === 'batch' && part.hasCode).length
      const problems: string[] = []

      for (const part of parts) {
        if (part.kind !== 'batch' || !part.hasCode) continue
        const where = batchCount > 1 ? `Batch starting at line ${part.startLine}: ` : ''
        try {
          // Throws on a syntax error, which is then reported for this batch.
          await connection.extractStatements(part.sql)
          const reader = await connection.runAndReadAll('SELECT duckdb_format_sql($1)', [part.sql])
          let formatted = reader.getRows()[0]?.[0]
          if (typeof formatted !== 'string' || formatted.trim() === '') continue
          // The formatter works on text, not on a parse tree, and has no notion of GO.
          // Only layout (and the case of keywords) may differ from what was typed.
          if (!sameTokens(part.sql, formatted)) {
            problems.push(`${where}formatting would change more than the layout of this SQL, so it was left as it was.`)
            continue
          }
          if (splitScript(formatted).some((piece) => piece.kind === 'separator')) {
            problems.push(
              `${where}formatting would put the name "go" alone on a line, where it reads as a batch separator. ` +
                'Put it in double quotes and format again.'
            )
            continue
          }
          if (part.sql.endsWith('\n') && !formatted.endsWith('\n')) formatted += '\n'
          part.sql = formatted
        } catch (error) {
          problems.push(where + errorText(error))
        }
      }
      return { sql: joinScript(parts), problems }
    })
  }

  close(): void {
    for (const tabId of [...this.connections.keys()]) this.dropConnection(tabId)
    this.utilityConnection?.closeSync()
    this.utilityConnection = undefined
    this.instance.closeSync()
  }

  private async emitResult(
    result: DuckDBResult,
    run: ActiveRun,
    scope: { tabId: string; runId: string },
    resultId: number,
    emit: Emit,
    info: (text: string) => void
  ): Promise<void> {
    if (result.returnType === ResultReturnType.CHANGED_ROWS) {
      info(`(${plural(result.rowsChanged, 'row')} affected)`)
      return
    }
    if (result.returnType !== ResultReturnType.QUERY_RESULT) return

    const names = result.columnNames()
    const types = result.columnTypes()
    const columns: ColumnInfo[] = names.map((name, i) => ({
      name,
      type: String(types[i]),
      align: NUMERIC_TYPES.has(types[i].typeId) ? 'right' : 'left'
    }))
    emit({ ...scope, type: 'resultStart', resultId, columns })

    let rowCount = 0
    let truncated = false
    try {
      while (!run.cancelled && !truncated) {
        const chunk = await result.fetchChunk()
        if (!chunk || chunk.rowCount === 0) break
        let rows = chunk.convertRows(JsonDuckDBValueConverter) as CellValue[][]
        const room = this.rowLimit - rowCount
        if (rows.length > room) {
          rows = rows.slice(0, room)
          truncated = true
        }
        if (rows.length > 0) {
          rowCount += rows.length
          emit({ ...scope, type: 'rows', resultId, rows })
        }
      }
    } finally {
      emit({ ...scope, type: 'resultEnd', resultId, rowCount, truncated })
    }
    if (run.cancelled) return
    info(
      truncated
        ? `(first ${plural(rowCount, 'row')} shown; the result was cut off at the row limit)`
        : `(${plural(rowCount, 'row')})`
    )
  }

  /**
   * The tab's connection. A new one starts in `database`; if that is not
   * attached this throws and the tab stays without a connection, so that a
   * script never runs in a database other than the one its window shows.
   */
  private async connectionFor(tabId: string, database?: string): Promise<DuckDBConnection> {
    let connection = this.connections.get(tabId)
    if (!connection) {
      connection = await this.instance.connect()
      if (database && !sameName(database, this.database)) {
        try {
          await connection.run(`USE ${ident(database)}`)
        } catch {
          connection.closeSync()
          throw notAttached(database)
        }
      }
      this.connections.set(tabId, connection)
      await this.syncDatabase(tabId, connection)
    }
    return connection
  }

  private dropConnection(tabId: string): void {
    const connection = this.connections.get(tabId)
    if (!connection) return
    this.connections.delete(tabId)
    this.tabDatabases.delete(tabId)
    connection.closeSync()
  }

  private databaseOf(tabId: string): string {
    return this.tabDatabases.get(tabId) ?? this.database
  }

  /**
   * The connection's current database; null if that database has been
   * detached; undefined if the connection cannot say right now, as inside a
   * failed transaction, where every statement but ROLLBACK is refused.
   */
  private async currentDatabase(connection: DuckDBConnection): Promise<string | null | undefined> {
    try {
      // current_database() echoes whatever spelling USE was given; report the attached name instead.
      const reader = await connection.runAndReadAll(
        'SELECT coalesce((SELECT database_name FROM duckdb_databases() ' +
          'WHERE lower(database_name) = lower(current_database()) LIMIT 1), current_database())'
      )
      return String(reader.getRows()[0][0])
    } catch (error) {
      return /Catalog "[\s\S]*" does not exist/.test(describeError(error)) ? null : undefined
    }
  }

  /** Records the connection's current database, if it can be told, and returns the recorded one. */
  private async syncDatabase(tabId: string, connection: DuckDBConnection): Promise<string> {
    const database = await this.currentDatabase(connection)
    if (typeof database === 'string') this.tabDatabases.set(tabId, database)
    return this.databaseOf(tabId)
  }

  /**
   * Whether the connection is inside BEGIN ... COMMIT. Outside one, every
   * statement gets a transaction id of its own. Starts and ends nothing.
   */
  private async inTransaction(connection: DuckDBConnection): Promise<boolean> {
    try {
      const id = async (): Promise<string> =>
        String((await connection.runAndReadAll('SELECT txid_current()')).getRows()[0][0])
      return (await id()) === (await id())
    } catch {
      // A failed transaction refuses everything until it is rolled back.
      return true
    }
  }

  /**
   * Throws unless it is safe to close a database's file: a running script may
   * be using it, and an open transaction keeps the file open inside DuckDB
   * even after DETACH, so that it could not be opened again.
   */
  private async requireQuiet(name: string): Promise<void> {
    if (this.runs.size > 0) {
      throw new Error(`A query is running. Cancel it or wait for it to finish before closing "${name}".`)
    }
    for (const [tabId, connection] of this.connections) {
      // A tab whose database a script detached answers nothing, which would look
      // like a failed transaction. It is stranded anyway: send it home first.
      if ((await this.currentDatabase(connection)) === null) {
        await connection.run(`USE ${ident(this.database)}`).catch(() => undefined)
        await this.syncDatabase(tabId, connection)
      }
      if (await this.inTransaction(connection)) {
        throw new Error(
          `A query window has an open transaction. Commit it or roll it back before closing "${name}".`
        )
      }
    }
  }

  /** Runs attach, detach and USE one at a time, on the utility connection. */
  private admin<T>(task: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
    const next = this.adminQueue.then(() => this.utility(task))
    this.adminQueue = next.catch(() => undefined)
    return next
  }

  private async attachedDatabases(connection: DuckDBConnection): Promise<AttachedDatabase[]> {
    const reader = await connection.runAndReadAll(
      'SELECT database_name, path, readonly FROM duckdb_databases() WHERE NOT internal ORDER BY database_oid'
    )
    return (reader.getRowsJson() as CellValue[][]).map(([name, path, readOnly]) => ({
      name: String(name),
      path: typeof path === 'string' ? path : null,
      readOnly: readOnly === true
    }))
  }

  /** Switches every tab that is on `name` to the home database and returns their ids. */
  private async moveTabsOff(name: string): Promise<string[]> {
    const tabs = [...this.tabDatabases].filter(([, database]) => sameName(database, name)).map(([tabId]) => tabId)
    await this.moveTabsTo(tabs, this.database)
    return tabs
  }

  private async moveTabsTo(tabs: string[], database: string): Promise<void> {
    for (const tabId of tabs) {
      const connection = this.connections.get(tabId)
      if (!connection) continue
      await connection.run(`USE ${ident(database)}`).catch(() => undefined)
      await this.syncDatabase(tabId, connection)
    }
  }

  /** Runs tasks on the utility connection one at a time. */
  private utility<T>(task: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
    const next = this.utilityQueue.then(async () => {
      this.utilityConnection ??= await this.instance.connect()
      return task(this.utilityConnection)
    })
    this.utilityQueue = next.catch(() => undefined)
    return next
  }

  private async readCatalog(connection: DuckDBConnection): Promise<CatalogDatabase[]> {
    const query = async (sql: string): Promise<CellValue[][]> =>
      (await (await connection.runAndReadAll(sql)).getRowsJson()) as CellValue[][]

    const databases = await query(
      `SELECT database_name, path, readonly FROM duckdb_databases() WHERE NOT internal ORDER BY database_oid`
    )
    const objects = await query(
      `SELECT database_name, schema_name, table_name, 'table' FROM duckdb_tables() WHERE NOT internal
       UNION ALL
       SELECT database_name, schema_name, view_name, 'view' FROM duckdb_views() WHERE NOT internal
       ORDER BY 1, 2, 3`
    )
    const columns = await query(
      `SELECT database_name, schema_name, table_name, column_name, data_type, is_nullable
       FROM duckdb_columns() WHERE NOT internal
       ORDER BY database_name, schema_name, table_name, column_index`
    )

    const key = (...parts: CellValue[]): string => JSON.stringify(parts)
    const byDatabase = new Map<string, CatalogDatabase>()
    for (const [name, path, readOnly] of databases) {
      byDatabase.set(String(name), {
        name: String(name),
        path: typeof path === 'string' ? path : null,
        readOnly: readOnly === true,
        objects: []
      })
    }

    const byObject = new Map<string, CatalogObject>()
    for (const [database, schema, name, kind] of objects) {
      const object: CatalogObject = {
        kind: kind === 'view' ? 'view' : 'table',
        schema: String(schema),
        name: String(name),
        columns: []
      }
      byDatabase.get(String(database))?.objects.push(object)
      byObject.set(key(database, schema, name), object)
    }
    for (const [database, schema, table, column, type, nullable] of columns) {
      byObject.get(key(database, schema, table))?.columns.push({
        name: String(column),
        type: String(type),
        nullable: nullable === true
      })
    }
    return [...byDatabase.values()]
  }
}
