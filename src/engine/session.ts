import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import {
  DuckDBArrayType,
  DuckDBConnection,
  DuckDBDateValue,
  DuckDBInstance,
  DuckDBIntervalValue,
  DuckDBListType,
  DuckDBMapType,
  DuckDBResult,
  DuckDBStructType,
  DuckDBStructValue,
  DuckDBStructVector,
  DuckDBTimestampMillisecondsValue,
  DuckDBTimestampSecondsValue,
  DuckDBTypeId,
  DuckDBUnionType,
  JsonDuckDBValueConverter,
  ResultReturnType,
  StatementType,
  version
} from '@duckdb/node-api'
import type { DuckDBType, DuckDBValueConverter, Json } from '@duckdb/node-api'
import { joinScript, splitBatches, splitScript } from '../shared/batches'
import { PREVIEW_ROWS } from '../shared/files'
import { estimateOf, firstWord, planFromExplain, planFromProfile, splitStatements } from '../shared/plans'
import { sameTokens } from '../shared/tokens'
import type {
  AttachResult,
  CatalogDatabase,
  CatalogObject,
  CellValue,
  ColumnInfo,
  ExportResult,
  FormatResult,
  ResultSource,
  NumberShape,
  RunEvent,
  RunRequest,
  RunStatus,
  ScriptAction,
  Vocabulary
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

/** Where a type has numbers in it, however deeply nested. */
function numberShape(type: DuckDBType): NumberShape | undefined {
  if (NUMERIC_TYPES.has(type.typeId)) return 'number'
  if (type instanceof DuckDBListType || type instanceof DuckDBArrayType) {
    const list = numberShape(type.valueType)
    return list && { list }
  }
  if (type instanceof DuckDBStructType) {
    const fields = type.entryNames.flatMap((name, i): [string, NumberShape][] => {
      const shape = numberShape(type.entryTypes[i])
      return shape ? [[name, shape]] : []
    })
    return fields.length > 0 ? { struct: Object.fromEntries(fields) } : undefined
  }
  if (type instanceof DuckDBMapType) {
    const key = numberShape(type.keyType)
    const value = numberShape(type.valueType)
    return key || value ? { map: { key, value } } : undefined
  }
  if (type instanceof DuckDBUnionType) {
    const members = type.memberTags.flatMap((tag, i): [string, NumberShape][] => {
      const member = type.memberTypes[i]
      const shape = member && numberShape(member)
      return shape ? [[tag, shape]] : []
    })
    return members.length > 0 ? { union: Object.fromEntries(members) } : undefined
  }
  return undefined
}

/** Below this a FLOAT has fewer bits, and numbers of far fewer than six digits can be the same FLOAT. */
const SMALLEST_NORMAL_FLOAT = 2 ** -126

/** A FLOAT and its bits, to tell a power of two by: the low 23 bits are then all zero. */
const floatBits = new Float32Array(1)
const floatBitsAsInteger = new Uint32Array(floatBits.buffer)

/**
 * A FLOAT as the number that reads the way the FLOAT does. DuckDB hands a FLOAT
 * over widened to a double, whose own digits are longer than the data's:
 * 0.1 comes as 0.10000000149011612. The number sent instead is the one with the
 * fewest digits that is still that same FLOAT.
 */
function floatAsShown(value: number): number {
  // Whole numbers this small are written out in full either way; zero keeps its sign.
  if (!Number.isFinite(value) || (Number.isInteger(value) && Math.abs(value) < 2 ** 24)) return value
  const size = Math.abs(value)
  const signed = (shown: number): number => (value < 0 ? -shown : shown)
  // This runs for every FLOAT of a result, lists of them included, so it tries as little
  // as it can: about 0.2 microseconds for a FLOAT that needs all its digits, measured
  // over two million random ones, where trying every length with its neighbours took 1.9.
  let digits = 1
  if (size >= SMALLEST_NORMAL_FLOAT) {
    // Numbers of six digits lie further apart than FLOATs do, so at most one of them is
    // this FLOAT, and it is the nearest: one try settles every shorter form. Number()
    // drops the zeros that pad it.
    const short = Number(size.toPrecision(6))
    if (Math.fround(short) === size) return signed(short)
    digits = 7
  }
  // Nine digits tell any two FLOATs apart, so this ends by then.
  for (; digits <= 9; digits++) {
    const nearest = Number(size.toPrecision(digits))
    if (Math.fround(nearest) === size) return signed(nearest)
    // Then the numbers next to the nearest, which only a power of two needs: its
    // neighbours are not equally far off, so the nearest may be another FLOAT where
    // the one on the other side is not.
    floatBits[0] = size
    if ((floatBitsAsInteger[0] & 0x7fffff) !== 0) continue
    const [mantissa, exponent] = size.toExponential(digits - 1).split('e')
    const whole = Number(mantissa.replace('.', ''))
    const scale = Number(exponent) - (digits - 1)
    const others = [Number(`${whole - 1}e${scale}`), Number(`${whole + 1}e${scale}`)]
    if (Math.abs(others[1] - size) < Math.abs(others[0] - size)) others.reverse()
    for (const shown of others) {
      if (Math.fround(shown) === size) return signed(shown)
    }
  }
  return value
}

/**
 * The library reads a struct out of a result by assigning each field to a
 * plain object. Assigned that way, a field called `__proto__` is no field: a
 * number or text is dropped, and a nested value becomes the object's prototype.
 * So a struct that has such a field is read here instead, with every field a
 * property of its own. Lists, maps, arrays and unions read the structs inside
 * them through this same method, which is why it is replaced and not gone around.
 * A VARIANT is not covered: the library decodes the objects inside one in code of
 * its own, and such a field in one is still lost.
 */
const libraryStructItem = DuckDBStructVector.prototype.getItem
DuckDBStructVector.prototype.getItem = function (this: DuckDBStructVector, itemIndex: number): DuckDBStructValue | null {
  const names = this.type.entryNames
  if (!names.includes('__proto__')) return libraryStructItem.call(this, itemIndex)
  if (!this.isItemValid(itemIndex)) return null
  return new DuckDBStructValue(Object.fromEntries(names.map((name, index) => [name, this.getItemValue(itemIndex, index)])))
}

/**
 * Values as they cross to the window: what JSON can hold, with a FLOAT as it
 * reads. It is handed on as the converter for nested values, so a FLOAT inside
 * a list, struct, map, array or union is treated the same.
 */
const cellConverter: DuckDBValueConverter<Json> = (value, type) => {
  if (type.typeId === DuckDBTypeId.FLOAT && typeof value === 'number') {
    return JsonDuckDBValueConverter(floatAsShown(value), type, cellConverter)
  }
  // Left to the library, the values that stand for no end and no beginning come as dates of a far-off year.
  // It gets them right for the other kinds of timestamp.
  if (value instanceof DuckDBDateValue) {
    if (value.days === DuckDBDateValue.PosInf.days) return 'infinity'
    if (value.days === DuckDBDateValue.NegInf.days) return '-infinity'
  }
  if (value instanceof DuckDBTimestampSecondsValue) {
    if (value.seconds === DuckDBTimestampSecondsValue.PosInf.seconds) return 'infinity'
    if (value.seconds === DuckDBTimestampSecondsValue.NegInf.seconds) return '-infinity'
  }
  if (value instanceof DuckDBTimestampMillisecondsValue) {
    if (value.millis === DuckDBTimestampMillisecondsValue.PosInf.millis) return 'infinity'
    if (value.millis === DuckDBTimestampMillisecondsValue.NegInf.millis) return '-infinity'
  }
  // Built from its fields as pairs, where the library assigns them: a field called `__proto__` stays a field.
  // An object lists names that are whole numbers first, so those fields do not keep the order of the type.
  if (value instanceof DuckDBStructValue && type instanceof DuckDBStructType) {
    return Object.fromEntries(
      type.entryNames.map((name, index): [string, Json] => [
        name,
        cellConverter(Object.hasOwn(value.entries, name) ? value.entries[name] : null, type.entryTypes[index], cellConverter)
      ])
    )
  }
  // As DuckDB writes one, where the library gives its months, days and microseconds as an object.
  if (value instanceof DuckDBIntervalValue) return value.toString()
  return JsonDuckDBValueConverter(value, type, cellConverter)
}

interface ActiveRun {
  runId: string
  cancelled: boolean
  /** Set where a cancel made a script leave something undone. One that came too late for that is not reported. */
  stopped: boolean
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

/**
 * The one real name of a file, whatever links or short names the path went
 * through. For a file that is not there yet, the real name of its folder with
 * the file's name.
 */
function realPath(path: string): string {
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
function samePath(a: string, b: string): boolean {
  const left = realPath(a)
  const right = realPath(b)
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

/** For a script sent for one database to a query window that has since been put in another. */
function movedMeanwhile(asked: string, now: string): Error {
  return new Error(
    `This query window was in "${asked}" when the script was sent, and has been moved to "${now}" since, so nothing was run. ` +
      'Run it again to run it there, or pick another database for this query window.'
  )
}

/** Deletes a temporary file. Never throws: what is done after it, as freeing a query window, must not depend on it. */
function discard(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch {
    // Held open by another program, say. A stray file in the temporary folder is all it costs.
  }
}

function plural(count: number, noun: string): string {
  return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`
}

/** A tab moved off its database for a while, and the search path it had there; null when there is none to put back. */
interface MovedTab {
  tabId: string
  searchPath: string | null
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
  /** Runs waiting for a cancelled run of their tab to unwind, with their tab. Not in `runs` yet, but a cancel must reach them. */
  private readonly waiting = new Map<ActiveRun, string>()
  private probes = 0
  /** For work that is not a tab's own: reading the catalog, formatting. */
  private utilityConnection?: DuckDBConnection
  private utilityQueue: Promise<unknown> = Promise.resolve()
  /** Each tab connection's current database, as last seen. */
  private readonly tabDatabases = new Map<string, string>()
  /**
   * Tabs whose database a script detached, and whose connection then had to be
   * sent home to be asked about its transaction. Their window still shows the
   * database that is gone, and so does `tabDatabases`: nothing runs in them
   * until that database is back or the window picks another.
   */
  private readonly stranded = new Set<string>()
  /** Attach, detach and USE run one at a time, and a run waits for them before it starts. */
  private adminQueue: Promise<unknown> = Promise.resolve()
  /** How many of those are waiting or under way. They go through the tabs' connections, so none is closed meanwhile. */
  private adminTasks = 0
  /** Tabs closed while one was. Their connections are dropped when the one under way is over. */
  private readonly closing = new Set<string>()
  /** Lower-case words that need quotes to be used as a name; read from DuckDB when first needed. */
  private keywords?: Set<string>

  /** Tabs whose connection is writing profiles for actual plans: the file, and the settings to put back. */
  private readonly profiling = new Map<string, { path: string; mode: string | null; output: string }>()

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

    let finish = (): void => undefined
    const finished = new Promise<void>((resolve) => (finish = resolve))
    const run: ActiveRun = { runId, cancelled: false, stopped: false, closeWhenDone: false, finished, finish }

    // A cancelled run may still be unwinding; wait for it. A live one blocks the tab.
    this.waiting.set(run, tabId)
    try {
      for (let previous = this.runs.get(tabId); previous; previous = this.runs.get(tabId)) {
        if (!previous.cancelled) {
          emit({ ...scope, type: 'message', severity: 'error', text: 'A query is already running in this tab.' })
          emit({ ...scope, type: 'runEnd', status: 'error', elapsedMs: 0, database: this.databaseOf(tabId) })
          return
        }
        await previous.finished
      }
    } finally {
      this.waiting.delete(run)
    }
    if (run.cancelled) {
      // Cancelled, or its tab closed, while it waited. Nothing of it has run, and it is given no connection.
      emit({ ...scope, type: 'message', severity: 'info', text: 'Query was cancelled by user.' })
      emit({
        ...scope,
        type: 'runEnd',
        status: 'cancelled',
        elapsedMs: 0,
        database: this.connections.has(tabId) ? this.databaseOf(tabId) : (request.database ?? this.database)
      })
      return
    }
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
    let nextPlanId = 0
    // The database and schema the script is in: undefined when to be found out, null when it cannot be.
    let context: string | null | undefined
    // Where DuckDB writes what a query really did, when actual plans are asked for.
    let profile: string | null = null
    try {
      const connection = await this.connectionFor(tabId, request.database)
      run.connection = connection
      // Another tab's script may have detached this tab's database. Running the
      // script somewhere else instead could change the wrong data, so stop.
      this.requireStillIn(tabId, request.database)
      await this.rejoin(tabId, connection)
      if ((await this.currentDatabase(connection)) === null) throw notAttached(this.databaseOf(tabId))

      if (request.plan === 'estimated') {
        // No statement is executed. One that cannot be planned is reported, and the rest still are.
        let planned = 0
        estimate: for (const batch of batches) {
          for (const statement of splitStatements(batch.sql)) {
            if (run.cancelled) {
              run.stopped = true
              break estimate
            }
            const shown = statement.length > 80 ? `${statement.slice(0, 80)}…` : statement
            const estimate = estimateOf(statement)
            if (estimate.kind === 'use') {
              // Without running it, what follows would be planned in the wrong database.
              info(
                `Stopped at: ${shown}\nThe statements after a USE, or a SET of the schema or the search path, ` +
                  'cannot be estimated without running it.'
              )
              break estimate
            }
            if (estimate.kind === 'skip') {
              info(`No plan for: ${shown}\n${estimate.word} statements have no plan to estimate.`)
              continue
            }
            try {
              const row = await this.explain(connection, estimate.sql)
              emit({ ...scope, type: 'plan', planId: nextPlanId++, plan: planFromExplain(row, statement) })
              planned++
            } catch (error) {
              if (run.cancelled) {
                run.stopped = true
                break estimate
              }
              status = 'error'
              emit({ ...scope, type: 'message', severity: 'error', text: `No plan for: ${shown}\n${errorText(error)}` })
            }
          }
        }
        // Not "nothing was run": to plan a statement DuckDB opens the files and addresses it names.
        info(`(${plural(planned, 'estimated plan')}; no statement was executed)`)
      } else {
        if (request.plan === 'actual') {
          try {
            profile = await this.startProfiling(tabId, connection)
          } catch (error) {
            // For one, a failed transaction takes no settings. The script must still be able to end it,
            // and from its ROLLBACK on it gets its plans.
            info(`Actual plans are not available as this run starts: ${errorText(error).split('\n')[0]}`)
          }
        }
      batchLoop: for (const batch of batches) {
        batchLine = batch.startLine
        if (run.cancelled) {
          run.stopped = true
          break
        }
        // Parses the whole batch up front: a syntax error anywhere in a batch
        // stops it before any of its statements run, as in SSMS.
        const extracted = await connection.extractStatements(batch.sql)
        // The text of each statement, when it is certain which text is which statement's.
        const pieces = splitStatements(batch.sql)
        const sources = pieces.length === extracted.count ? pieces : null
        for (let index = 0; index < extracted.count; index++) {
          // A cancel counts only while a statement is still to be run: after the last one it stopped nothing.
          if (run.cancelled) {
            run.stopped = true
            break batchLoop
          }
          let prepared = await extracted.prepare(index)
          try {
            // A cancel that arrived while preparing interrupted nothing; honour it here.
            if (run.cancelled) {
              run.stopped = true
              break batchLoop
            }
            // With profiling on, EXPLAIN ANALYZE answers with the profile as JSON where its plan
            // should be. The user wrote it to read that plan, so it runs as it would without
            // the option. How it answers is settled when it is prepared, so it is prepared again;
            // and DuckDB prepares a statement of a batch once only, so from the batch read anew.
            // Asked of the tab and not of this run: an earlier run may have had to leave profiling on.
            const explained = this.profiling.has(tabId) && prepared.statementType === StatementType.EXPLAIN
            if (explained) {
              await this.stopProfiling(tabId, connection)
              profile = null
              const again = await (await connection.extractStatements(batch.sql)).prepare(index)
              prepared.destroySync()
              prepared = again
            }
            // A query can be run again to save its result. Not so what DuckDB turns into a query
            // itself, as it does a PRAGMA; and anything else might change something.
            let source: ResultSource | undefined
            const text = sources?.[index]
            if (text !== undefined && prepared.statementType === StatementType.SELECT && firstWord(text) !== 'pragma') {
              // Only another kind of statement can have changed where queries look for their tables.
              if (context === undefined) context = await this.context(connection)
              if (context !== null) source = { sql: text, context }
            } else context = undefined
            // Only a profile written by this statement may be shown for it.
            if (profile) rmSync(profile, { force: true })
            const result = await prepared.stream()
            let cutOff = false
            try {
              cutOff = await this.emitResult(result, run, scope, nextResultId, emit, info, source)
              if (result.returnType === ResultReturnType.QUERY_RESULT) nextResultId++
            } finally {
              // An unread streaming result blocks its connection until closed.
              result.closeSync()
            }
            // A ROLLBACK may have ended a failed transaction, in which the settings could not be changed:
            // profiling an earlier run left on is turned off now, and not only when this run is over.
            const settled =
              profile === null && prepared.statementType === StatementType.TRANSACTION && this.profiling.has(tabId)
            if (settled) await this.stopProfiling(tabId, connection)
            if ((explained || settled) && request.plan === 'actual' && !this.profiling.has(tabId) && !run.cancelled) {
              try {
                profile = await this.startProfiling(tabId, connection)
              } catch (error) {
                info(`Actual plans are not available for the rest of this run: ${errorText(error).split('\n')[0]}`)
              }
            }
            // DuckDB writes no profile for the simplest statements; those have no plan to show.
            if (profile && cutOff) {
              // DuckDB stopped the query with the result; its profile has no rows or times in it.
              info('(no actual plan: the result was cut off at the row limit)')
            } else if (profile && !run.stopped && existsSync(profile)) {
              try {
                const plan = planFromProfile(readFileSync(profile, 'utf8'), '')
                emit({ ...scope, type: 'plan', planId: nextPlanId++, plan })
              } catch {
                // A profile that cannot be read is no reason to fail a query that ran.
              }
            }
            // USE is a SET to DuckDB. Recorded at once: if the script goes on to fail inside a
            // transaction, the connection cannot say where it is, and the window would show
            // the database the script left while the next script ran in this one.
            if (prepared.statementType === StatementType.SET && !run.cancelled) await this.syncDatabase(tabId, connection)
          } finally {
            prepared.destroySync()
          }
        }
      }
      }
    } catch (error) {
      if (run.cancelled) {
        run.stopped = true
      } else {
        status = 'error'
        const where = batches.length > 1 ? `Batch starting at line ${batchLine}:\n` : ''
        emit({ ...scope, type: 'message', severity: 'error', text: where + errorText(error) })
      }
    } finally {
      // The script may have changed database with USE.
      // From here a cancel has nothing to interrupt; it must not hit the query below.
      const connection = run.connection
      run.connection = undefined
      // Also after a run that did not ask for plans: an earlier one may have had to leave profiling on.
      if (connection && !run.closeWhenDone) await this.stopProfiling(tabId, connection)
      if (connection && !run.closeWhenDone) database = await this.syncDatabase(tabId, connection)
      this.runs.delete(tabId)
      if (run.closeWhenDone) this.dropConnection(tabId)
      run.finish()
    }

    // Not `cancelled`: a script that ran to its end must not be reported as stopped, or it may be run twice.
    if (run.stopped) {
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
        await this.moveTabsBack(moved, name)
        throw error
      }
    })
  }

  /**
   * Reopens an attached database file read-only or read-write. Tabs using it
   * stay on it, in the schema and with the search path they had.
   */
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
        await this.moveTabsBack(moved, database.name)
        throw error
      }
      try {
        await attach(readOnly)
      } catch (error) {
        // Put it back the way it was rather than leave the user without their database.
        await attach(database.readOnly).catch(() => undefined)
        await this.moveTabsBack(moved, database.name)
        throw error
      }
      await this.moveTabsBack(moved, database.name)
    })
  }

  /** Makes `database` the tab's current database. Resolves to its name as DuckDB spells it. */
  useDatabase(tabId: string, database: string): Promise<string> {
    return this.admin(async () => {
      if (this.runs.has(tabId)) throw new Error('A query is running in this tab.')
      const existing = this.connections.get(tabId)
      if (existing) await this.switchTo(existing, database)
      // A tab without a connection gets one in `database` or none at all: one left behind in the
      // home database would run the tab's next script there, whatever its window shows.
      const connection = existing ?? (await this.connectionFor(tabId, database))
      this.stranded.delete(tabId)
      return this.syncDatabase(tabId, connection)
    })
  }

  /**
   * Runs a query again on its tab's connection and writes the whole result to
   * a Parquet file. The tab is busy meanwhile, and `cancel` stops it. The file
   * appears under its name only when it is complete.
   */
  async exportParquet(request: {
    tabId: string
    runId: string
    source: ResultSource
    path: string
    /** The name to write under until the file is complete. */
    part: string
    database?: string
  }): Promise<ExportResult> {
    const { tabId, runId, source, path, part } = request
    if (this.runs.has(tabId)) throw new Error('A query is running in this query window. Save the results when it has finished.')
    let finish = (): void => undefined
    const finished = new Promise<void>((resolve) => (finish = resolve))
    const run: ActiveRun = { runId, cancelled: false, stopped: false, closeWhenDone: false, finished, finish }
    this.runs.set(tabId, run)
    try {
      await this.adminQueue
      const connection = await this.connectionFor(tabId, request.database)
      run.connection = connection
      await this.rejoin(tabId, connection)
      if ((await this.currentDatabase(connection)) === null) throw notAttached(this.databaseOf(tabId))
      // Run somewhere else, the query could read another table of the same name. This also
      // refuses a window that a detach under way has moved since the save was asked for.
      const context = await this.context(connection)
      if (context !== source.context) {
        throw new Error(
          `This result is from ${source.context}, and the query window is now in ${context ?? 'a failed transaction'}. ` +
            'Go back there, or run the query again, before saving it as Parquet.'
        )
      }
      if (await this.inTransaction(connection)) {
        throw new Error('This query window has an open transaction. Commit it or roll it back before saving results as Parquet.')
      }
      // On Windows DuckDB takes either slash; elsewhere a backslash is part of a name.
      const target = process.platform === 'win32' ? part.replaceAll('\\', '/') : part
      // The line break ends a comment the query may close with.
      const extracted = await connection.extractStatements(`COPY (${source.sql}\n) TO ${literal(target)} (FORMAT parquet)`)
      if (extracted.count !== 1) throw new Error('This result cannot be saved as Parquet: its query could not be read as one statement.')
      const prepared = await extracted.prepare(0)
      let rows: number
      try {
        if (run.cancelled) return { rows: 0, cancelled: true }
        // Read-only, so that a query that changes something, as nextval() does, fails instead of doing it twice.
        // That does not hold for a temporary sequence, which DuckDB lets a read-only transaction
        // take from. It cannot be stopped from that, only caught at it: the file would hold
        // other numbers than the grid shows, so it is not kept.
        const sequences = await this.temporarySequences(connection)
        await connection.run('BEGIN TRANSACTION READ ONLY')
        try {
          rows = (await prepared.run()).rowsChanged
        } catch (error) {
          if (!run.cancelled && /read-only mode/i.test(errorText(error))) {
            throw new Error('This query changes something when it runs, so it cannot be run again to save as Parquet. Save the result as CSV or JSON.')
          }
          throw error
        } finally {
          await connection.run('ROLLBACK').catch(() => {})
        }
        if (!run.cancelled && (await this.temporarySequences(connection)) !== sequences) {
          throw new Error(
            'This query takes from a temporary sequence each time it runs, so run again it gives other numbers than the grid shows. ' +
              'Nothing was saved, and the sequence has moved on. Save the result as CSV or JSON.'
          )
        }
      } finally {
        prepared.destroySync()
      }
      if (run.cancelled) return { rows: 0, cancelled: true }
      renameSync(part, path)
      return { rows, cancelled: false }
    } catch (error) {
      if (run.cancelled) return { rows: 0, cancelled: true }
      throw error
    } finally {
      discard(part)
      run.connection = undefined
      this.runs.delete(tabId)
      if (run.closeWhenDone) this.dropConnection(tabId)
      run.finish()
    }
  }

  /**
   * Whether a query window is inside BEGIN ... COMMIT, a failed transaction
   * that has not been rolled back included. Asked of the window's own
   * connection, between its runs; false when it cannot be told, as while a
   * query is running. A window without a connection has no transaction, and
   * is not given a connection for the asking: that would put it in the home
   * database, whatever database it was refused.
   */
  async openTransaction(tabId: string): Promise<boolean> {
    if (this.runs.has(tabId)) return false
    // The tab is busy while it is asked, so that nothing else takes its connection meanwhile.
    let finish = (): void => undefined
    const finished = new Promise<void>((resolve) => (finish = resolve))
    const run: ActiveRun = { runId: `transaction-${++this.probes}`, cancelled: false, stopped: false, closeWhenDone: false, finished, finish }
    this.runs.set(tabId, run)
    try {
      await this.adminQueue
      const connection = this.connections.get(tabId)
      if (!connection) return false
      // A detached database answers nothing, which would look like a failed transaction.
      if ((await this.currentDatabase(connection)) === null) return false
      return await this.inTransaction(connection)
    } finally {
      this.runs.delete(tabId)
      if (run.closeWhenDone) this.dropConnection(tabId)
      run.finish()
    }
  }

  /**
   * The query windows that are inside a transaction right now, a failed one
   * included. One that is running something is asked when it has finished.
   * Never rejects: a window that cannot be asked is left out.
   */
  async tabsInTransaction(): Promise<string[]> {
    const asked = [...this.connections.keys()].map(async (tabId): Promise<string[]> => {
      try {
        for (let run = this.runs.get(tabId); run; run = this.runs.get(tabId)) await run.finished
        return (await this.openTransaction(tabId)) ? [tabId] : []
      } catch {
        return []
      }
    })
    return (await Promise.all(asked)).flat()
  }

  cancel(tabId: string, runId: string): void {
    for (const [waiting, tab] of this.waiting) {
      if (tab === tabId && waiting.runId === runId) waiting.cancelled = true
    }
    const run = this.runs.get(tabId)
    if (!run || run.runId !== runId) return
    run.cancelled = true
    run.connection?.interrupt()
  }

  /** Cancels every running query but keeps the tabs' connections. */
  cancelAll(): void {
    for (const waiting of this.waiting.keys()) waiting.cancelled = true
    for (const run of this.runs.values()) {
      run.cancelled = true
      run.connection?.interrupt()
    }
  }

  /** Drops the tab's connection, cancelling whatever it is running first. */
  closeTab(tabId: string): void {
    for (const [waiting, tab] of this.waiting) {
      if (tab === tabId) waiting.cancelled = true
    }
    // An attach, detach or USE may be asking this connection something right now. Closed
    // under it, the connection would answer as one in a failed transaction does.
    if (!this.runs.has(tabId) && this.adminTasks > 0) this.closing.add(tabId)
    else this.closeNow(tabId)
  }

  private closeNow(tabId: string): void {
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

  /** DuckDB's keywords and function names, for the editor to suggest. */
  vocabulary(): Promise<Vocabulary> {
    return this.utility(async (connection) => {
      const read = async (sql: string): Promise<CellValue[][]> =>
        (await connection.runAndReadAll(sql)).getRowsJson() as CellValue[][]
      const keywords = await read(
        `SELECT keyword_name, bool_or(keyword_category <> 'unreserved') FROM duckdb_keywords() GROUP BY 1 ORDER BY 1`
      )
      // Operators are functions too ("+", "**"); only those called by name are of use here.
      const functions = await read(
        `SELECT function_name, min(CASE function_type
            WHEN 'table' THEN 'table' WHEN 'table_macro' THEN 'table'
            WHEN 'aggregate' THEN 'aggregate' WHEN 'macro' THEN 'macro' ELSE 'scalar' END),
            bool_or(function_type IN ('table', 'table_macro')),
            -- unnest is listed as a table function only, but is mostly written in a SELECT list
            bool_or(function_type NOT IN ('table', 'table_macro')) OR function_name = 'unnest'
         FROM duckdb_functions()
         WHERE function_type <> 'pragma' AND regexp_matches(function_name, '^[a-z][a-z0-9_]*$')
         GROUP BY 1 ORDER BY 1`
      )
      return {
        keywords: keywords.map(([name, reserved]) => ({ name: String(name), reserved: reserved === true })),
        functions: functions.map(([name, kind, table, value]) => ({
          name: String(name),
          kind: kind as Vocabulary['functions'][number]['kind'],
          table: table === true,
          value: value === true
        }))
      }
    })
  }

  /**
   * Writes a script for a table or view, as Object Explorer's right-click menu
   * offers. Names are qualified with database and schema, so the script means
   * the same whichever database it is run in. CREATE is the exception: DuckDB
   * reports it relative to the object's database.
   */
  script(request: { action: ScriptAction; database: string; schema: string; name: string }): Promise<string> {
    return this.utility(async (connection) => {
      const { action, database, schema, name } = request
      const rows = async (sql: string, values: string[] = [database, schema, name]): Promise<CellValue[][]> =>
        (await connection.runAndReadAll(sql, values)).getRowsJson() as CellValue[][]

      const found = await rows(
        `SELECT 'table', sql FROM duckdb_tables() WHERE database_name = $1 AND schema_name = $2 AND table_name = $3
         UNION ALL
         SELECT 'view', sql FROM duckdb_views() WHERE database_name = $1 AND schema_name = $2 AND view_name = $3`
      )
      if (found.length === 0) {
        throw new Error(`"${schema}.${name}" no longer exists in "${database}". Refresh Object Explorer.`)
      }
      const [kind, createSql] = found[0] as [string, string | null]

      if (!this.keywords) {
        // Words that cannot stand as a name without quotes. Words DuckDB lists as unreserved can.
        const words = await rows(`SELECT keyword_name FROM duckdb_keywords() WHERE keyword_category <> 'unreserved'`, [])
        this.keywords = new Set(words.map(([word]) => String(word).toLowerCase()))
      }
      const keywords = this.keywords
      const quote = (identifier: string): string =>
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier) && !keywords.has(identifier.toLowerCase())
          ? identifier
          : ident(identifier)
      const target = [database, schema, name].map(quote).join('.')
      const format = async (sql: string): Promise<string> => {
        const formatted = (await rows('SELECT duckdb_format_sql($1)', [sql]))[0]?.[0]
        if (typeof formatted !== 'string') return sql
        // The formatter upper-cases a name that is also a keyword (a column called
        // "first"), which would rename it in the new table. Use its layout only
        // when layout is all it changed.
        const squeezed = (text: string): string => text.replace(/\s+/g, '')
        return sameTokens(sql, formatted) && squeezed(sql) === squeezed(formatted) ? formatted.trim() : sql
      }
      const columns = async (): Promise<{ name: string; type: string }[]> =>
        (
          await rows(
            `SELECT column_name, data_type FROM duckdb_columns()
             WHERE database_name = $1 AND schema_name = $2 AND table_name = $3 ORDER BY column_index`
          )
        ).map(([column, type]) => ({ name: String(column), type: String(type) }))

      switch (action) {
        case 'selectTop':
          return `SELECT * FROM ${target} LIMIT ${PREVIEW_ROWS};`
        case 'summarize':
          return `SUMMARIZE ${target};`
        case 'drop':
          return `DROP ${kind === 'view' ? 'VIEW' : 'TABLE'} ${target};`
        case 'select': {
          // One column per line, as SSMS writes it, so columns are easy to remove.
          const list = (await columns()).map((column) => quote(column.name)).join(',\n       ')
          return `SELECT ${list || '*'}\nFROM ${target};`
        }
        case 'insert': {
          if (kind !== 'table') throw new Error(`"${schema}.${name}" is a view; rows cannot be inserted into it.`)
          const writable: { name: string; type: string }[] = []
          for (const column of await columns()) {
            // A generated column takes no value. DuckDB's catalog does not mark
            // them, but it refuses to plan an insert into one. Nothing is run.
            try {
              const probe = await connection.prepare(`INSERT INTO ${target} (${quote(column.name)}) VALUES (NULL)`)
              probe.destroySync()
              writable.push(column)
            } catch (error) {
              if (!/generated column/i.test(describeError(error))) writable.push(column)
            }
          }
          const names = writable.map((column) => quote(column.name)).join(', ')
          // SSMS-style placeholders, to be replaced with values.
          const values = writable.map((column) => `<${column.name}, ${column.type}>`).join(', ')
          return `INSERT INTO ${target} (${names})\nVALUES (${values});`
        }
        case 'create': {
          if (typeof createSql !== 'string' || createSql.trim() === '') {
            throw new Error(`DuckDB has no CREATE statement for "${schema}.${name}".`)
          }
          const statements = [createSql]
          if (kind === 'table') {
            const indexes = await rows(
              `SELECT sql FROM duckdb_indexes()
               WHERE database_name = $1 AND schema_name = $2 AND table_name = $3 AND sql IS NOT NULL ORDER BY index_name`
            )
            for (const [sql] of indexes) statements.push(String(sql))
          }
          // DuckDB writes "schema.name". If a database has the schema's name too,
          // that is ambiguous and the script would not run: name the database as well.
          // Only the object's own name is seen to. What a view's query names is written the
          // same way and is left as it is, since finding the names in it would take a parser:
          // a view that selects from its own schema still gives a script that has to be
          // touched up by hand when that schema shares its name with a database.
          const clash = await rows(
            'SELECT 1 FROM duckdb_databases() WHERE lower(database_name) = lower($1) LIMIT 1',
            [schema]
          )
          if (clash.length > 0) {
            for (const [index, statement] of statements.entries()) {
              const lead = index > 0 ? ' ON ' : kind === 'view' ? 'CREATE VIEW ' : 'CREATE TABLE '
              // What DuckDB writes after the name: a table's columns at once, a view's after a space, or its AS.
              const next = kind === 'view' ? ' ' : '('
              // Whichever way DuckDB spelled the two names; anything else is left alone.
              for (const spelling of [schema, ident(schema)].flatMap((s) => [name, ident(name)].map((n) => `${s}.${n}`))) {
                const at = statement.indexOf(`${lead}${spelling}${next}`)
                if (index === 0 ? at !== 0 : at === -1) continue
                statements[index] = `${statement.slice(0, at)}${lead}${target}${statement.slice(at + lead.length + spelling.length)}`
                break
              }
            }
          }
          const formatted: string[] = []
          for (const statement of statements) formatted.push(await format(statement))
          return formatted.join('\n\n')
        }
      }
    })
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

  /**
   * Where the connection looks for a table named without its schema: its
   * database and schema as `database.schema`, followed by the search path when
   * that names more schemas than the one. Null when the connection cannot say.
   */
  private async context(connection: DuckDBConnection): Promise<string | null> {
    try {
      const reader = await connection.runAndReadAll(
        "SELECT current_database() || '.' || current_schema(), current_setting('search_path')"
      )
      const [place, path] = reader.getRows()[0]
      // The path of a connection in one schema is that schema, or nothing at all.
      return typeof path === 'string' && path.includes(',') ? `${place} (search path ${path})` : String(place)
    } catch {
      return null
    }
  }

  /** How far each temporary sequence of the connection has got. */
  private async temporarySequences(connection: DuckDBConnection): Promise<string> {
    const reader = await connection.runAndReadAll(
      'SELECT schema_name, sequence_name, last_value FROM duckdb_sequences() WHERE temporary ORDER BY ALL'
    )
    return JSON.stringify(reader.getRowsJson())
  }

  /** The plan DuckDB gives for one statement, as JSON. The statement is not run. */
  private async explain(connection: DuckDBConnection, sql: string): Promise<string> {
    // Run as a string, anything after the first statement would be executed. So check there is one only.
    const extracted = await connection.extractStatements(`EXPLAIN (FORMAT JSON) ${sql}`)
    if (extracted.count !== 1) throw new Error('This could not be read as one statement.')
    const prepared = await extracted.prepare(0)
    try {
      const rows = (await prepared.runAndReadAll()).getRowsJson() as CellValue[][]
      // Which plans come back depends on the explain_output setting.
      const row =
        rows.find(([key]) => key === 'physical_plan') ?? rows.find(([key]) => key === 'logical_opt') ?? rows[0]
      if (!row || typeof row[1] !== 'string') throw new Error('DuckDB did not return a plan for this statement.')
      return row[1]
    } finally {
      prepared.destroySync()
    }
  }

  /**
   * Has DuckDB write what each query on the connection really did to a file,
   * and gives the file's path. Throws when the settings cannot be changed, as
   * in a failed transaction.
   */
  private async startProfiling(tabId: string, connection: DuckDBConnection): Promise<string> {
    // An earlier run may not have been able to put the settings back.
    await this.stopProfiling(tabId, connection)
    if (this.profiling.has(tabId)) throw new Error('the settings of this query window cannot be changed right now.')
    // As VALUES, for which DuckDB writes no profile: the user's own profiling may be on, and its file is theirs.
    const reader = await connection.runAndReadAll(
      "VALUES (system.main.current_setting('enable_profiling'), system.main.current_setting('profiling_output'))"
    )
    const [mode, output] = reader.getRowsJson()[0] as CellValue[]
    const path = join(tmpdir(), `querywright-profile-${process.pid}-${randomUUID()}.json`)
    this.profiling.set(tabId, { path, mode: typeof mode === 'string' ? mode : null, output: typeof output === 'string' ? output : '' })
    // The user's own file may not go with JSON, which DuckDB refuses; so the file is let go of first.
    await connection.run('RESET profiling_output')
    await connection.run("SET enable_profiling = 'json'")
    await connection.run(`SET profiling_output = ${literal(path.replaceAll('\\', '/'))}`)
    return path
  }

  /**
   * Puts the profiling settings back as they were before `startProfiling`.
   * When that fails, as it does in a failed transaction, it is left for the
   * tab's next run: for the ROLLBACK in it, or else for its end.
   */
  private async stopProfiling(tabId: string, connection: DuckDBConnection): Promise<void> {
    const before = this.profiling.get(tabId)
    if (!before) return
    try {
      // First the file: DuckDB refuses a format that does not go with the file's extension.
      await connection.run('RESET profiling_output')
      if (before.mode !== null) {
        // The user had profiling of their own on.
        await connection.run(`SET enable_profiling = ${literal(before.mode)}`)
        if (before.output !== '') await connection.run(`SET profiling_output = ${literal(before.output)}`)
      } else {
        // Not PRAGMA disable_profiling: that leaves JSON as the format, and an EXPLAIN ANALYZE
        // of the user's would answer in it for as long as the query window lives.
        await connection.run('RESET enable_profiling')
      }
    } catch {
      return
    }
    this.profiling.delete(tabId)
    discard(before.path)
  }

  /** Sends one result. Resolves to true when it was cut off at the row limit. */
  private async emitResult(
    result: DuckDBResult,
    run: ActiveRun,
    scope: { tabId: string; runId: string },
    resultId: number,
    emit: Emit,
    info: (text: string) => void,
    source?: ResultSource
  ): Promise<boolean> {
    if (result.returnType === ResultReturnType.CHANGED_ROWS) {
      info(`(${plural(result.rowsChanged, 'row')} affected)`)
      return false
    }
    if (result.returnType !== ResultReturnType.QUERY_RESULT) return false

    const names = result.columnNames()
    const types = result.columnTypes()
    const columns: ColumnInfo[] = names.map((name, i) => ({
      name,
      // A named type such as JSON says VARCHAR of itself; its name is what the user wrote.
      type: types[i].alias ?? String(types[i]),
      align: NUMERIC_TYPES.has(types[i].typeId) ? 'right' : 'left',
      numbers: numberShape(types[i])
    }))
    emit({ ...scope, type: 'resultStart', resultId, columns, source })

    let rowCount = 0
    let truncated = false
    // Whether DuckDB had no more rows to give. Not so after a cancel or an error part of the way.
    let complete = false
    try {
      while (!truncated) {
        if (run.cancelled) {
          // There may have been more rows.
          run.stopped = true
          break
        }
        const chunk = await result.fetchChunk()
        if (!chunk || chunk.rowCount === 0) {
          complete = true
          break
        }
        let rows = chunk.convertRows(cellConverter) as CellValue[][]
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
      const partial = !complete && !truncated
      emit({ ...scope, type: 'resultEnd', resultId, rowCount, truncated, ...(partial ? { partial } : {}) })
    }
    if (run.stopped) return false
    info(
      truncated
        ? `(first ${plural(rowCount, 'row')} shown; the result was cut off at the row limit)`
        : `(${plural(rowCount, 'row')})`
    )
    return truncated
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
          await this.switchTo(connection, database)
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

  /**
   * Makes `database` the connection's current database, in that database's
   * default schema. Throws, with the connection where it was, when it cannot.
   *
   * `USE name` alone will not do: DuckDB takes the name for a schema of the
   * current database before it takes it for a database, and the script would
   * then run somewhere other than where its window says.
   */
  private async switchTo(connection: DuckDBConnection, database: string): Promise<void> {
    const where = async (): Promise<[string, string]> => {
      const reader = await connection.runAndReadAll('VALUES (system.main.current_database(), system.main.current_schema())')
      const [current, schema] = reader.getRows()[0]
      return [String(current), String(schema)]
    }
    let before: [string, string] | undefined
    try {
      // With the schema named too, the first name can only be a database. Every DuckDB file has a main.
      await connection.run(`USE ${ident(database)}.main`)
    } catch {
      // The name alone must not be tried for a database that is not there: it may be a
      // schema of the current database, and going there would replace the search path.
      // A connection that cannot say, as a stranded one, is left to the USE below.
      const attached = await connection
        .runAndReadAll(`SELECT 1 FROM duckdb_databases() WHERE lower(database_name) = lower(${literal(database)})`)
        .then(
          (reader) => reader.getRows().length > 0,
          () => undefined
        )
      if (attached === false) throw notAttached(database)
      // A database of another kind, as an attached Postgres one, may have no main:
      // then the name alone is all that reaches its default schema.
      // Where the connection is now, to go back to; a stranded connection cannot say.
      before = await where().catch(() => undefined)
      await connection.run(`USE ${ident(database)}`)
    }
    if (sameName((await where())[0], database)) return
    // The name was taken for a schema after all.
    if (before) await connection.run(`USE ${ident(before[0])}.${ident(before[1])}`).catch(() => undefined)
    throw notAttached(database)
  }

  /**
   * Puts a stranded tab back in the database its window shows, if that
   * database is attached again. Throws when it is not: the tab's connection is
   * in the home database, and nothing may run there under another name.
   */
  private async rejoin(tabId: string, connection: DuckDBConnection): Promise<void> {
    if (!this.stranded.has(tabId)) return
    const database = this.databaseOf(tabId)
    await this.switchTo(connection, database).catch(() => {
      throw notAttached(database)
    })
    this.stranded.delete(tabId)
  }

  private dropConnection(tabId: string): void {
    const connection = this.connections.get(tabId)
    if (!connection) return
    this.connections.delete(tabId)
    this.tabDatabases.delete(tabId)
    this.stranded.delete(tabId)
    connection.closeSync()
    const profiling = this.profiling.get(tabId)
    if (profiling) discard(profiling.path)
    this.profiling.delete(tabId)
  }

  private databaseOf(tabId: string): string {
    return this.tabDatabases.get(tabId) ?? this.database
  }

  /**
   * Throws when the tab is no longer in the database its script was sent for.
   * A detach or a change of database that was under way when the script came
   * has been waited for, and may have moved the tab: run all the same, the
   * script would change another database than the one its window showed.
   */
  private requireStillIn(tabId: string, asked: string | undefined): void {
    const now = this.databaseOf(tabId)
    if (asked !== undefined && !sameName(asked, now)) throw movedMeanwhile(asked, now)
  }

  /**
   * The connection's current database; null if that database has been
   * detached; undefined if the connection cannot say right now, as inside a
   * failed transaction, where every statement but ROLLBACK is refused.
   */
  private async currentDatabase(connection: DuckDBConnection): Promise<string | null | undefined> {
    try {
      return await this.unprofiled(connection, async () => {
        // A connection still names a database that has been detached, so the attached ones are read with it.
        // Nothing but the two functions, named in full: anything else, an operator included, is looked up
        // along the search path, and fails when that names a detached database, be it the current one or not.
        const reader = await connection.runAndReadAll(
          'SELECT system.main.current_database(), database_name FROM system.main.duckdb_databases()'
        )
        const rows = reader.getRows()
        const current = String(rows[0][0])
        // current_database() echoes whatever spelling USE was given; report the attached name instead.
        const attached = rows.find(([, name]) => sameName(String(name), current))
        return attached ? String(attached[1]) : null
      })
    } catch {
      return undefined
    }
  }

  /**
   * Runs a query of Querywright's own on a tab's connection with the user's
   * profiling, if they have turned it on, off meanwhile. DuckDB keeps the
   * profile of the last query only: left on, what is asked of the connection
   * after every run would take the place of the profile of the user's query.
   * Throws when the connection takes no statements, as in a failed transaction.
   *
   * Needed for a SELECT only. DuckDB writes no profile for a VALUES of
   * functions, which is why what else is asked of a connection between the
   * user's queries is written as one.
   */
  private async unprofiled<T>(connection: DuckDBConnection, task: () => Promise<T>): Promise<T> {
    const reader = await connection.runAndReadAll(`VALUES (system.main.current_setting('enable_profiling'))`)
    const mode = reader.getRows()[0][0]
    if (typeof mode !== 'string') return task()
    // The switch alone: the file and the other profiling settings stay as the user made them.
    await connection.run('RESET enable_profiling')
    try {
      return await task()
    } finally {
      await connection.run(`SET enable_profiling = ${literal(mode)}`).catch(() => undefined)
    }
  }

  /** Records the connection's current database, if it can be told, and returns the recorded one. */
  private async syncDatabase(tabId: string, connection: DuckDBConnection): Promise<string> {
    // A stranded tab's connection is at home, but its window is not, and nothing has run there.
    if (this.stranded.has(tabId)) return this.databaseOf(tabId)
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
      // Named in full, so that it is found whatever the search path; and as VALUES, which is not profiled.
      const id = async (): Promise<string> =>
        String((await connection.runAndReadAll('VALUES (system.main.txid_current())')).getRows()[0][0])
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
      // like a failed transaction. Its connection is sent home to be asked, but its
      // window is not told, so the tab stays marked as stranded and runs nothing there.
      if ((await this.currentDatabase(connection)) === null) {
        await this.switchTo(connection, this.database).then(
          () => this.stranded.add(tabId),
          () => undefined
        )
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
    this.adminTasks++
    const next = this.adminQueue
      .then(() => this.utility(task))
      .finally(() => {
        this.adminTasks--
        // Each of them runs alone, so between two nothing is asking a tab's connection anything.
        // Dropped now and not after the last: the next one would take a closed window's open
        // transaction for a reason to refuse, and nobody can end that transaction any more.
        for (const tabId of this.closing) this.closeNow(tabId)
        this.closing.clear()
      })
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

  /**
   * Switches every tab that is on `name` to the home database and returns
   * them, each with the search path it had, for `moveTabsBack`.
   */
  private async moveTabsOff(name: string): Promise<MovedTab[]> {
    const moved: MovedTab[] = []
    for (const [tabId, database] of [...this.tabDatabases]) {
      if (!sameName(database, name)) continue
      const connection = this.connections.get(tabId)
      // A stranded tab's connection is at home already, and the path it has there is not one of `name`.
      const asked = connection && !this.stranded.has(tabId) ? await this.searchPath(connection) : null
      moved.push({ tabId, searchPath: asked || null })
    }
    await this.moveTabsTo(
      moved.map((tab) => tab.tabId),
      this.database
    )
    return moved
  }

  /**
   * Puts the tabs `moveTabsOff` moved back in `database`, each in the schema
   * and with the search path it had. One whose path cannot be put back is in
   * the database's main schema, as a tab that goes there for the first time.
   */
  private async moveTabsBack(moved: MovedTab[], database: string): Promise<void> {
    await this.moveTabsTo(
      moved.map((tab) => tab.tabId),
      database
    )
    for (const { tabId, searchPath } of moved) {
      const connection = this.connections.get(tabId)
      if (!connection || searchPath === null || this.stranded.has(tabId)) continue
      try {
        // The path is as DuckDB gave it, with the database in every entry; its first entry is the current schema.
        await connection.run(`SET search_path = ${literal(searchPath)}`)
      } catch {
        continue
      }
      // A path DuckDB reads otherwise than it wrote it must not take the tab out of its database.
      const current = await this.currentDatabase(connection)
      if (typeof current !== 'string' || !sameName(current, database)) await this.switchTo(connection, database).catch(() => undefined)
    }
  }

  /** The connection's search path as DuckDB writes it, which is empty for one that was never set; null when it cannot say. */
  private async searchPath(connection: DuckDBConnection): Promise<string | null> {
    try {
      const reader = await connection.runAndReadAll(`VALUES (system.main.current_setting('search_path'))`)
      const path = reader.getRows()[0][0]
      return typeof path === 'string' ? path : null
    } catch {
      return null
    }
  }

  private async moveTabsTo(tabs: string[], database: string): Promise<void> {
    for (const tabId of tabs) {
      const connection = this.connections.get(tabId)
      if (!connection) continue
      try {
        await this.switchTo(connection, database)
        this.stranded.delete(tabId)
        await this.syncDatabase(tabId, connection)
      } catch {
        // The window shows `database`, or is about to, and the connection could not follow it there.
        this.tabDatabases.set(tabId, database)
        this.stranded.add(tabId)
      }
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
