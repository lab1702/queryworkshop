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

function plural(count: number, noun: string): string {
  return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`
}

/**
 * One open DuckDB database. Every query tab gets its own connection, so
 * temporary tables and settings stay private to a tab as they do in SSMS.
 */
export class EngineSession {
  readonly duckdbVersion = version()
  private readonly connections = new Map<string, DuckDBConnection>()
  private readonly runs = new Map<string, ActiveRun>()
  /** For work that is not a tab's own: reading the catalog, formatting. */
  private utilityConnection?: DuckDBConnection
  private utilityQueue: Promise<unknown> = Promise.resolve()

  private constructor(
    private readonly instance: DuckDBInstance,
    readonly database: string,
    private readonly rowLimit: number
  ) {}

  static async open(database = ':memory:', options: SessionOptions = {}): Promise<EngineSession> {
    const instance = await DuckDBInstance.create(database)
    return new EngineSession(instance, database, options.rowLimit ?? DEFAULT_ROW_LIMIT)
  }

  /** Runs a script and reports progress through `emit`. Never rejects; always ends with `runEnd`. */
  async run(request: RunRequest, emit: Emit): Promise<void> {
    const { tabId, runId, sql } = request
    const scope = { tabId, runId }

    // A cancelled run may still be unwinding; wait for it. A live one blocks the tab.
    for (let previous = this.runs.get(tabId); previous; previous = this.runs.get(tabId)) {
      if (!previous.cancelled) {
        emit({ ...scope, type: 'message', severity: 'error', text: 'A query is already running in this tab.' })
        emit({ ...scope, type: 'runEnd', status: 'error', elapsedMs: 0 })
        return
      }
      await previous.finished
    }

    let finish = (): void => undefined
    const finished = new Promise<void>((resolve) => (finish = resolve))
    const run: ActiveRun = { runId, cancelled: false, closeWhenDone: false, finished, finish }
    this.runs.set(tabId, run)
    const started = performance.now()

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
      const connection = await this.connectionFor(tabId)
      run.connection = connection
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
    emit({ ...scope, type: 'runEnd', status, elapsedMs: Math.round(performance.now() - started) })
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

  private async connectionFor(tabId: string): Promise<DuckDBConnection> {
    let connection = this.connections.get(tabId)
    if (!connection) {
      connection = await this.instance.connect()
      this.connections.set(tabId, connection)
    }
    return connection
  }

  private dropConnection(tabId: string): void {
    const connection = this.connections.get(tabId)
    if (!connection) return
    this.connections.delete(tabId)
    connection.closeSync()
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
      `SELECT database_name FROM duckdb_databases() WHERE NOT internal ORDER BY database_name`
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
    for (const [name] of databases) byDatabase.set(String(name), { name: String(name), objects: [] })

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
