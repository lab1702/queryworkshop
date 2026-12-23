import { createHash } from 'node:crypto'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { basename, extname, resolve } from 'node:path'
import { DuckDBInstance, ResultReturnType, StatementType, version } from '@duckdb/node-api'
import type { DuckDBConnection, DuckDBPreparedStatement, DuckDBResult, DuckDBType, Json } from '@duckdb/node-api'
import { checkReplaceable, finishFile } from '../main/finishFile'
import type { Batch } from '../shared/batches'
import { splitBatches } from '../shared/batches'
import type { MemoryTables } from '../shared/closing'
import type { FileColumns } from '../shared/fileSources'
import { foldName, quotedName as ident, sameName, unquotedName } from '../shared/names'
import { firstWord, statementPieces } from '../shared/plans'
import type {
  AttachResult,
  CatalogDatabase,
  CellValue,
  Conflict,
  ExportResult,
  FileKeeping,
  FilePreview,
  FileReading,
  FormatResult,
  LostTrigger,
  MacroScriptAction,
  PieceLine,
  ResultSource,
  RunEvent,
  RunRequest,
  RunStatus,
  ScriptAction,
  ScriptPlace,
  SkippedRows,
  Vocabulary,
  WindowPlace
} from '../shared/protocol'
import { scanSql } from '../shared/tokens'
import { ActualPlans } from './actualPlans'
import { attachesOf } from './attachOptions'
import type { AttachOptions } from './attachOptions'
import { BatchStatements } from './batchStatements'
import { CatalogReader } from './catalog'
import type { Asking } from './catalog'
import { columnTypes, typeHas } from './columnTypes'
import { copiedDatabase, requireCopyable } from './databaseCopies'
import {
  attachedDatabases,
  byName,
  identityOf,
  inMemory,
  realPath,
  renameInSearchPath,
  sameDatabase,
  samePath,
  searchPathEntries,
  unrepeatable
} from './databases'
import type { AttachedDatabase, DatabaseIdentity } from './databases'
import { errorInScript, markedPlace, whereabouts } from './errorPlaces'
import { errorText, inTransactions, isConflict, logFailure, mayBeOwn, movedMeanwhile, notAttached, replacedMeanwhile, untouched } from './errors'
import { estimatePlans } from './estimates'
import { findKeeping, findReading, isBlank, oddLine, readPreview } from './fileReading'
import { MOST_FILES, FileColumnsReader, filesIn, nameMade } from './filesRead'
import type { FilesRead } from './filesRead'
import { formatScript } from './formatting'
import { MemorySaved } from './homeSaved'
import { scriptMacro } from './macros'
import { MissingPlans } from './missingPlans'
import { countProgress, watchProgress } from './progress'
import { RECAST_TYPES, WIDE_INTEGER_TYPES, parquetType, retypedColumns } from './parquetTypes'
import type { RetypedColumn } from './parquetTypes'
import { scriptPart } from './partScripts'
import type { PartScriptRequest } from './partScripts'
import { ConnectionProfiling } from './profiling'
import { drawsPlan, ranHints, writtenTo } from './ranHints'
import { RESULT_SETTINGS, refuseChangedDatabase, refuseChangedSetting } from './resultSource'
import type { SettingValue } from './resultSource'
import { readRest, sendResult } from './results'
import type { ResultFacts, ResultOutcome } from './results'
import { newRun } from './runs'
import { cancelledText, leftUndone, noStatement } from './runEnds'
import type { ActiveRun, Emit, ScriptRun } from './runs'
import { scriptObject } from './scripting'
import { readSkippedRows } from './skippedRows'
import { NOT_SNIFFED, withOddLine } from './sqlServerHints'
import { StatementPlaces } from './statementPlaces'
import {
  CHANGING,
  TRANSACTION_COMMITS,
  asStatementError,
  droppable,
  endsTransactionOnly,
  mayChangeProfiling,
  mayChangeTemporaryMacros,
  mayReplace,
  queryThatChanged,
  takesFromSequence
} from './statements'
import { discard } from './tempFiles'
import { TemporaryTables, mayChangeTemporaryTables } from './temporaryTables'
import { ACTUAL_PLAN_KEY, ESTIMATE_KEY, literal } from './text'
import { NOTHING_SHOWN, heldByLock } from './touched'
import type { RunTrace } from './touched'
import { mistakenChange, refusal } from './variableHints'
import { copyTriggers } from './triggers'
import { readVocabulary } from './vocabulary'
import { ZonedCells, hasInstant } from './zonedCells'

/** Rows kept per result set. Paging past this is future work; hitting it is reported. */
export const DEFAULT_ROW_LIMIT = 200_000

/** How often a cancelled run's query is interrupted again until it has ended: see `stoppable`. */
const INTERRUPT_AGAIN_MS = 10

/** How long it is looked into how a file can be read that is not read as it is. */
const MAX_FINDING_MS = 5_000
/** How long the line that DuckDB could not split a file for is looked for: the error waits for it. */
const MAX_ODD_LINE_MS = 2_000

/** What DuckDB answers any statement but a ROLLBACK with inside a transaction that has failed. */
const ABORTED = /Current transaction is aborted/i

/** Said after an error, or a cancel, that ended more than its own statement, as it seldom does in SQL Server. */
const TRANSACTION_ABORTED =
  'DuckDB has aborted the transaction that is open in this query window. Its changes are lost; run ROLLBACK to go on.'

export interface SessionOptions {
  rowLimit?: number
}

/**
 * A tab moved off its database for a while, and the search path it had there, as in `Tab.strandedPath`.
 * With which database it was, which it is again when it is put back: Reopen opens the same file.
 */
interface MovedTab {
  tabId: string
  searchPath: string | null
  schema?: string
  identity?: DatabaseIdentity
}

/** What is kept for a query window while it has a connection. */
interface Tab {
  readonly connection: DuckDBConnection
  /** The connection's current database, as last seen. */
  database?: string
  /** Its current schema, as last seen: a connection inside a transaction that has failed cannot say. */
  schema?: string
  /**
   * Which database that name stood for when the tab went into it: from the dropdown, by a USE of its own,
   * or as its connection was made. DuckDB knows a connection's database by its name only, and another
   * window's script can detach it and attach another under that name. Not noted again where the name is
   * the same, unless the tab chose it again, or an ATTACH OR REPLACE of its own may have put another under the
   * name: see `syncDatabase`.
   */
  identity?: DatabaseIdentity
  /**
   * Set when the tab's database has been detached, from Object Explorer or by a script, and the connection was
   * sent home: to be let go of, or to be asked about its transaction. The window still shows the
   * database that is gone, and so does `database`: nothing runs in the tab
   * until that database is back or the window picks another. It stays set where the tab is back in its database
   * without the search path it had there, until a run has been refused to say so: see `rejoin`.
   */
  stranded: boolean
  /**
   * The search path a stranded tab had in its database, to have again once that is back: empty for one that was never
   * set, null when it is not known.
   */
  strandedPath: string | null
  /** The variables its scripts have set: the page tells that they go with the engine, should that stop. */
  readonly variables: Set<string>
  /** Whether the transaction the tab is inside had failed when it was last asked about: see `openTransaction`. */
  transactionFailed?: boolean
}

/** The schema a query window is in as the page is told of it: left out where it is main. */
function schemaBesidesMain(schema: string | undefined): { schema?: string } {
  return schema === undefined || sameName(schema, 'main') ? {} : { schema }
}

/** What is wrong with a batch none of which is run: said with its place in the script, and not as an error of DuckDB's. */
class RefusedBatch extends Error {
  constructor(
    message: string,
    readonly place: ScriptPlace
  ) {
    super(message)
  }
}

/** How long putting a saved file in place may go without any of it getting there before it is taken to be stuck. */
const PLACING_STALL_MS = 30_000

/** Throws where a batch has a change in it that is not run: see `mistakenChange`. Asked before any of the batch is. */
function refuseMistakenChange(batch: Batch, pieces: PieceLine[] | undefined): void {
  if (!batch.sql.includes('@')) return
  for (const { text, start } of statementPieces(batch.sql)) {
    const found = mistakenChange(text)
    if (found === null) continue
    const { shown, place } = markedPlace(batch, start + found.at, found.name.length + 1, pieces)
    throw new RefusedBatch(refusal(found) + shown, place)
  }
}

/**
 * One DuckDB instance: its home database (in memory, unless a file was given)
 * plus any database files attached to it. Every query tab gets its own
 * connection, so the current database, temporary tables and settings stay
 * private to a tab as they do in SSMS.
 */
export class EngineSession {
  readonly duckdbVersion = version()
  /** The query windows that have a connection. What each is busy with is in `runs`, `probing`, `placing` and `closing`. */
  private readonly tabs = new Map<string, Tab>()
  private readonly runs = new Map<string, ActiveRun>()
  /** Runs waiting for a cancelled run of their tab to unwind, with their tab. Not in `runs` yet, but a cancel must reach them. */
  private readonly waiting = new Map<ActiveRun, string>()
  private probes = 0
  /** How many runs and exports have been asked for. */
  private asked = 0
  /** What `openTransaction` is asking each tab, while it waits for its turn and while it asks. */
  private readonly probing = new Map<string, Promise<boolean>>()
  /** For work that is not a tab's own: reading the catalog, formatting. */
  private utilityConnection?: DuckDBConnection
  private utilityQueue: Promise<unknown> = Promise.resolve()
  /** Attach, detach and USE run one at a time, and a run waits for them before it starts. */
  private adminQueue: Promise<unknown> = Promise.resolve()
  /** How many of those are waiting or under way. They go through the tabs' connections, so none is closed meanwhile. */
  private adminTasks = 0
  /**
   * Set while the one under way goes through the tabs' connections, which a detach or a USE does and an
   * attach does not; settled when it is over. `openTransaction` waits for this, and not for the whole queue.
   */
  private tabsHeld?: { released: Promise<void>; release: () => void }
  /** Tabs closed while one was. Their connections are dropped when the one under way is over. */
  private readonly closing = new Set<string>()
  /**
   * USEs asked for and not yet begun, with their tab. One may wait behind another admin task, which
   * drops a tab closed meanwhile as it ends: the USE must then not give that closed tab a connection.
   */
  private readonly uses = new Map<{ closed: boolean }, string>()
  /**
   * The temporary macros of each tab's connection, as `temporaryObjects` last found them; forgotten
   * when a statement that may change them runs there. Only that connection sees them, and finding
   * them means listing all of DuckDB's own functions too, which takes a while.
   */
  private readonly temporaryMacros = new WeakMap<DuckDBConnection, string[]>()
  private readonly profiling = new ConnectionProfiling()
  private readonly temporaryTables = new TemporaryTables(this.profiling)
  private readonly catalogReader = new CatalogReader()
  /** Which databases in memory are in a file as well: see `memoryTables`. */
  private readonly memorySaved = new MemorySaved()
  private tablesInMemory: MemoryTables[] = []
  private readonly zonedCells = new ZonedCells(() => this.instance.connect())
  private readonly fileColumns: FileColumnsReader
  /** What is in the databases, as last read. */
  private catalogRead: CatalogDatabase[] = []
  /**
   * The names of the tables, views and macros made on a connection by the run under way, or in the transaction that is
   * open there, in which the catalog does not show them.
   */
  private readonly namesMade = new WeakMap<DuckDBConnection, string[]>()
  /**
   * The options a script attached a database with that DuckDB does not list for it, by the database's
   * number, as seen in the text of the ATTACH that attached it. Without them that database is not
   * reopened, nor remembered for the next launch.
   */
  private readonly unlistedOptions = new Map<string, string[]>()

  private constructor(
    private readonly instance: DuckDBInstance,
    /** Name of the database the instance was opened on: `memory` for an in-memory one. */
    readonly database: string,
    private readonly rowLimit: number
  ) {
    this.memorySaved.watch([database])
    this.fileColumns = new FileColumnsReader(instance)
  }

  static async open(database = ':memory:', options: SessionOptions = {}): Promise<EngineSession> {
    const instance = await DuckDBInstance.create(database)
    const connection = await instance.connect()
    const reader = await connection.runAndReadAll('VALUES (system.main.current_database())')
    const session = new EngineSession(instance, String(reader.getRows()[0][0]), options.rowLimit ?? DEFAULT_ROW_LIMIT)
    session.utilityConnection = connection
    return session
  }

  /**
   * Runs a script and reports progress through `emit`. Never rejects; always ends with `runEnd`. Resolves to what
   * the run showed of the databases it names, by which one left alone for having failed is asked again.
   */
  async run(request: RunRequest, emit: Emit): Promise<RunTrace> {
    const { tabId, runId, sql } = request
    const scope = { tabId, runId }
    const run = newRun(runId, ++this.asked)
    if (!(await this.takeTab(run, request, emit))) return NOTHING_SHOWN
    const started = performance.now()
    // A tab without a connection yet is in the database it asks for, or in none if that fails.
    let place = this.placeOf(request)

    let status: RunStatus = 'ok'
    let messageCount = 0
    const info = (text: string, place?: ScriptPlace): void => {
      messageCount++
      emit({ ...scope, type: 'message', severity: 'info', text, ...(place ? { place } : {}) })
    }
    const batches = splitBatches(sql)
    let script: ScriptRun | undefined
    // Whether the run failed on a lock, and what its error said.
    let locked = false
    let failure = ''
    // Whether a statement that failed, or was cancelled, took the window's transaction with it.
    let aborted = false
    // The database the window was in as its statements began, where they look for what they do not name that of.
    let startedIn: string | undefined
    try {
      const connection = await this.connectionFor(tabId, request.database, request.file)
      run.connection = connection
      // Another tab's script may have detached this tab's database. Running the
      // script somewhere else instead could change the wrong data, so stop.
      this.requireStillIn(tabId, request.database)
      // DuckDB lets a database be detached while a transaction is open on it. A script that does no more
      // than end that transaction touches no database, and must be able to run, or the window could never
      // end it; and while it is open no database file can be closed.
      const endsOnly = endsTransactionOnly(batches)
      if (!endsOnly) {
        await this.rejoin(tabId, connection)
        await this.requireSameDatabase(tabId, connection)
      }

      startedIn = this.databaseOf(tabId)
      script = {
        request,
        run,
        connection,
        emit,
        info,
        batch: { sql: '', startLine: 1 },
        nextResultId: 0,
        nextPlanId: 0,
        position: 0,
        missing: new MissingPlans(),
        done: [],
        files: []
      }
      if (this.namesMade.has(connection) && !(await this.inTransaction(connection))) this.namesMade.delete(connection)
      await this.fileColumns.release(sql)
      if (request.plan === 'estimated') status = await this.estimate(script, batches)
      else await this.runBatches(script, batches)
    } catch (error) {
      // Why a COMMIT failed is told also after a cancel, which had no part in it.
      if (run.cancelled && !run.uninterrupted) {
        run.stopped = true
      } else {
        status = 'error'
        failure = errorText(error)
        locked = heldByLock(failure)
        const current: Batch = script?.batch ?? { sql: '', startLine: 1 }
        const { piece, alone = true } = script?.at ?? {}
        const where = whereabouts(current, piece, request.pieces, { alone, onlyBatch: batches.length === 1 })
        const said =
          error instanceof RefusedBatch
            ? { text: error.message, place: error.place }
            : await errorInScript(error, current, request.pieces, where, { statement: piece, connection: run.connection })
        const conflict = run.connection && isConflict(failure) ? await this.conflictOf(tabId, run.connection, failure, script?.under) : null
        // DuckDB lists what it tried, and not which line of the file was in the way.
        const odd = NOT_SNIFFED.test(failure) ? await this.limited(MAX_ODD_LINE_MS, (connection) => oddLine(connection, failure)).catch(() => null) : null
        const text = odd ? withOddLine(said.text, odd) : said.text
        emit({ ...scope, type: 'message', severity: 'error', ...said, text, ...(conflict ? { conflict } : {}) })
        const left = script && leftUndone(script, batches)
        if (left) info(left)
      }
    } finally {
      // The script may have changed database with USE. What it chose was recorded as it chose it: what is
      // under the window's name now may be what another window attached there since.
      // From here a cancel has nothing to interrupt; it must not hit the query below.
      const connection = run.connection
      run.connection = undefined
      // Also after a run that did not ask for plans: an earlier one may have had to leave profiling on.
      if (connection && !run.closeWhenDone) await this.profiling.stop(connection)
      // Not of one that had failed before, which DuckDB's own error then says.
      if (connection && !run.closeWhenDone && request.plan !== 'estimated' && (run.stopped || status === 'error') && !ABORTED.test(failure)) {
        aborted = await this.failedTransaction(connection)
      }
      if (connection && !run.closeWhenDone) {
        await this.syncDatabase(tabId, connection)
        await this.temporaryTables.refresh(connection)
        place = this.placeOf(request)
      }
      this.runs.delete(tabId)
      if (run.closeWhenDone) this.dropConnection(tabId)
      run.finish()
    }

    const nothing = status === 'ok' && batches.length === 0 ? noStatement(sql, request.plan) : undefined
    // Not `cancelled`: a script that ran to its end must not be reported as stopped, or it may be run twice.
    if (run.stopped) {
      status = 'cancelled'
      const place = script?.place
      emit({ ...scope, type: 'message', severity: 'info', text: cancelledText(place, script?.begun), ...(place ? { place } : {}) })
    } else if (nothing !== undefined) {
      info(nothing)
    } else if (status === 'ok' && messageCount === 0) {
      emit({ ...scope, type: 'message', severity: 'info', text: 'Commands completed successfully.' })
    }
    if (script) {
      const alone = batches.length === 1 && statementPieces(sql).length === 1
      // Not counted above: a script that only makes a view still says that it did.
      for (const { text, places } of script.missing.lines(alone)) {
        emit({ ...scope, type: 'message', severity: 'info', text, ...(places.length > 0 ? { places } : {}) })
      }
    }
    if (aborted) info(TRANSACTION_ABORTED)
    const more = {
      ...(script?.refused ? { refused: true as const } : {}),
      ...(script?.unplanned ? { unplanned: true as const } : {}),
      ...(nothing === undefined ? {} : { nothing })
    }
    emit({ ...scope, type: 'runEnd', status, elapsedMs: Math.round(performance.now() - started), ...place, ...more })
    const database = {
      ...(startedIn === undefined ? {} : { database: startedIn }),
      ...(script && script.files.length > 0 ? { files: script.files } : {})
    }
    // Where the run went to its end without error, all of it did, also a script whose plans were only estimated:
    // those are of what its statements name as it is.
    if (status === 'ok') return { done: [sql], ...database }
    // A cancel is no sign that a lock has gone either: SQLite's wait on one does not heed it, and its error is
    // then not said.
    const stoppedOn = script?.under
    const held = run.stopped || locked ? stoppedOn : undefined
    const failed = status === 'error' && !locked && stoppedOn !== undefined ? { sql: stoppedOn, error: failure } : undefined
    return { done: script?.done ?? [], ...(held === undefined ? {} : { held }), ...(failed === undefined ? {} : { failed }), ...database }
  }

  /** Marks the tab busy with `run`, once it is free. False when the run is over before it began, which it then has said. */
  private async takeTab(run: ActiveRun, request: RunRequest, emit: Emit): Promise<boolean> {
    const { tabId, runId } = request
    const scope = { tabId, runId }
    // A cancelled run may still be unwinding, or the tab is being asked whether it is in a transaction;
    // wait for it. A live one blocks the tab.
    this.waiting.set(run, tabId)
    try {
      for (let previous = this.runs.get(tabId); previous; previous = this.runs.get(tabId)) {
        if (!previous.cancelled && !previous.probe) {
          emit({ ...scope, type: 'message', severity: 'error', text: 'A query is already running in this tab.' })
          emit({ ...scope, type: 'runEnd', status: 'error', elapsedMs: 0, ...this.placeOf(request) })
          return false
        }
        await previous.finished
      }
    } finally {
      this.waiting.delete(run)
    }
    if (run.cancelled) {
      // Cancelled, or its tab closed, while it waited. Nothing of it has run, and it is given no connection.
      emit({ ...scope, type: 'message', severity: 'info', text: 'Query was cancelled by user.' })
      emit({ ...scope, type: 'runEnd', status: 'cancelled', elapsedMs: 0, ...this.placeOf(request) })
      return false
    }
    this.runs.set(tabId, run)
    // The tab is now marked busy, so a detach will not touch it; let one already under way finish.
    await this.adminQueue
    return true
  }

  /** Estimates the plan of each statement of a script, and executes none. Resolves to how the run ended. */
  private async estimate(script: ScriptRun, batches: Batch[]): Promise<'ok' | 'error'> {
    const { request, run, connection, emit } = script
    // A cancel that interrupted the question is left to `estimatePlans`, which stops at once.
    if (!(await this.inTransaction(connection)) || run.cancelled) return estimatePlans(script, batches, this.profiling)
    // A statement that cannot be planned fails, and inside an open transaction that makes DuckDB abort
    // it: a COMMIT after that throws its changes away. Planning on another connection would not see what
    // the transaction has made or dropped, nor the window's temporary objects, and the plan could be of
    // other tables than the script's. So nothing is planned while one is open.
    const text = (await this.failedTransaction(connection))
      ? 'The transaction open in this query window has failed, so nothing was planned. Roll it back, and then estimate the plan.'
      : 'This query window has an open transaction, so nothing was planned: a statement that could not be planned ' +
        'would make DuckDB abort the transaction, and its changes would be lost. Commit it or roll it back, ' +
        'and then estimate the plan.'
    emit({ tabId: request.tabId, runId: request.runId, type: 'message', severity: 'error', text })
    script.refused = true
    return 'error'
  }

  /** Runs the statements of a script one after the other, until one fails or the run is cancelled. */
  private async runBatches(script: ScriptRun, batches: Batch[]): Promise<void> {
    const { run, connection } = script
    const plans = new ActualPlans(script, this.profiling)
    await plans.begin()
    // The statements written in the batches before this one.
    let before = 0
    for (const [batchIndex, batch] of batches.entries()) {
      script.batch = batch
      script.at = undefined
      script.begun = false
      // A cancel here, also while the batch is read, came before its first statement.
      const places = new StatementPlaces(batch, script.request.pieces)
      const [first, second] = statementPieces(batch.sql)
      script.place = first && (batches.length > 1 || second) ? places.of(first) : undefined
      if (run.cancelled) {
        run.stopped = true
        return
      }
      const statements = await BatchStatements.read(connection, batch, run)
      refuseMistakenChange(batch, script.request.pieces)
      const only = batches.length === 1 && statements.count === 1
      for (let index = 0; index < statements.count; index++) {
        script.under = statements.textOf(index) ?? batch.sql
        const piece = statements.pieceOf(index)
        script.at = { piece, alone: statements.count === 1 }
        script.place = piece && !only ? places.of(piece) : undefined
        script.begun = false
        script.more = batchIndex < batches.length - 1 || !(await statements.isLast(index))
        if (script.request.plan === 'actual') {
          script.position = before + (await statements.writtenAs(index)) + 1
          const written = await statements.writtenPiece(index)
          const others = batches.length > 1 || statements.written > 1
          script.written = written && { text: written.text, ...(others ? { place: places.of(written) } : {}) }
        }
        // A cancel counts only while a statement is still to be run: after the last one it stopped nothing.
        if (run.cancelled || (await this.runStatement(script, statements, index, plans)) === 'stop') {
          run.stopped = true
          return
        }
        // One that ended after a cancel came may have ended for it.
        if (!run.cancelled) script.done.push(script.under)
        script.under = undefined
        // A query whose rows the cancel stopped: it is told of at that query, and not at the one after it.
        if (run.stopped) return
      }
      before += statements.written
    }
  }

  /** Runs one statement of a batch and sends what it gives. Resolves to 'stop' where a cancel came before it was run. */
  private async runStatement(script: ScriptRun, statements: BatchStatements, index: number, plans: ActualPlans): Promise<'next' | 'stop'> {
    const { request, run, connection, info, emit, place } = script
    const { tabId } = request
    let prepared: DuckDBPreparedStatement
    try {
      prepared = await statements.prepare(index)
    } catch (error) {
      throw statements.placed(index, error)
    }
    const type = prepared.statementType
    try {
      // A cancel that arrived while preparing interrupted nothing; honour it here.
      if (run.cancelled) return 'stop'
      const text = statements.textOf(index)
      if ((await plans.standAside(type, text)) === 'explain') {
        const again = await statements.prepareAgain(index)
        prepared.destroySync()
        prepared = again
      }
      const drop = droppable(type, text)
      const source = await this.sourceOf(script, type, text, drop)
      await plans.ready()
      // Asked now: once the statement is under way its connection answers nothing else. A script may SET it.
      // Where the columns are not known yet, one of them may be a TIMESTAMPTZ.
      const zone = (columnTypes(prepared)?.some(hasInstant) ?? true) ? await this.timeZone(connection) : null
      // An ATTACH with an option DuckDB will not list afterwards: the databases there are before it, to
      // tell the one it attaches by.
      const attaching = attachesOf(type, text, script.batch.sql)
      const before = attaching.some((found) => found.unlisted.length > 0) ? await this.databaseOids(connection) : null
      // DuckDB answers the COMMIT of a failed transaction as if it had committed, and rolls it back.
      // Asked before, so that the script stops there and says so, as for a statement that failed.
      const commits = type === StatementType.TRANSACTION && text !== undefined && TRANSACTION_COMMITS.has(firstWord(text))
      const discarding = commits && (await this.failedTransaction(connection))
      // What an ATTACH OR REPLACE of the window's own puts under the window's name is its choice, and is
      // recorded as soon as it has run. Only where the window was still in the database it went into as the
      // statement started: one that another window attached under the name since then, while this script
      // ran, would otherwise be taken for it, by a statement that was not about it. And only for one that
      // may replace that database: while any other ran, which may take seconds for an ATTACH that replays a
      // large file's log, another window may do so, and that is not to be taken for it. See `syncDatabase`.
      const entering = mayReplace(type, text, this.databaseOf(tabId)) && (await this.stillThere(tabId, connection))
      // The queries just asked of the connection catch what goes wrong with them, so an interrupt that
      // landed on one of them was swallowed there; and a statement that changes data does its work in
      // stream() itself. So the cancel is honoured here, and not first when its result is read.
      if (run.cancelled) return 'stop'
      const copied = copiedDatabase(text)
      if (copied) await this.aside((other) => requireCopyable(other, copied))
      // Forgotten before it runs: one that fails part way may still have made or dropped a macro.
      if (mayChangeTemporaryMacros(type, text)) this.temporaryMacros.delete(connection)
      if (mayChangeTemporaryTables(type, text)) this.temporaryTables.mayChange(connection)
      if (mayChangeProfiling(type, text)) this.profiling.forgetMode(connection)

      const copy = copied?.rows ? copied : undefined
      const mark = copy && this.memorySaved.mark(copy.from)
      const database = this.databaseOf(tabId)
      let sent: Awaited<ReturnType<EngineSession['send']>> | undefined
      const over = watchProgress(connection, (percent) =>
        emit({ tabId, runId: request.runId, type: 'progress', percent, ...(place ? { line: place.line } : {}) })
      )
      script.begun = true
      // From here a cancel stops the script after this statement, and not the statement.
      if (type === StatementType.TRANSACTION) run.uninterrupted = true
      try {
        sent = await this.send(script, prepared, { source, zone }, drop, plans)
      } finally {
        over()
        this.memorySaved.ran(connection, { type, text, database }, sent !== undefined, sent && copy?.from)
      }
      if (type === StatementType.ATTACH) await this.watchMemory(connection)
      if (copy && mark !== undefined && (await this.keptInFile(connection, copy.to))) this.memorySaved.copied(copy.from, mark)
      const { outcome, unwritten, reading, count } = sent
      if (unwritten !== null) {
        // Said of what is so now, as for a change a cancel could not stop below.
        const kept = type === StatementType.SELECT ? null : await this.keptWhere(connection)
        await plans.lose()
        const done = kept === null ? '' : ` What it changes was changed, and ${kept}.`
        const rows = reading ? ' The grid has only the rows that had arrived.' : ''
        info(
          `This statement ran, but DuckDB could not write its actual plan, and gave that as an error: ` +
            `${errorText(unwritten).split('\n')[0]}${done}${rows} Actual plans are off for the rest of this run.`
        )
      }
      if (discarding) {
        throw new Error(
          'The transaction had failed, so DuckDB rolled it back instead of committing it: none of its changes were kept.'
        )
      }
      // Said also where the script goes on: all that is said of the cancel is otherwise that it was one.
      if (run.uninterrupted && run.cancelled && commits) {
        info('The cancel came while the COMMIT was under way and did not stop it: the transaction is committed.')
      }
      run.uninterrupted = false
      if (before !== null) await this.noteUnlisted(connection, before, attaching)
      if (outcome === 'left') {
        // Said of what is so now, with the result closed: outside a transaction that is what commits the change.
        const kept = await this.keptWhere(connection)
        const made =
          type === StatementType.EXECUTE
            ? 'If what it executes changes data, that change had already been made'
            : 'The change it makes had already been made'
        info(
          `Cancelled while the rows this statement returns were arriving. ${made}, ` +
            `and ${kept}: the cancel undid none of it. The grid has only the rows that had arrived.`
        )
      }
      if (!run.cancelled) await this.sayMore(script, statements, index, type)
      await plans.finish(type, outcome === 'cutOff', count)
      // USE is a SET to DuckDB. Recorded at once: if the script goes on to fail inside a
      // transaction, the connection cannot say where it is, and the window would show
      // the database the script left while the next script ran in this one. And what an ATTACH OR REPLACE
      // put under the window's name is recorded now, and not as the run ends: by then another window may
      // have attached another database under it.
      if ((type === StatementType.SET || entering) && !run.cancelled) await this.syncDatabase(tabId, connection, entering)
      if (text !== undefined && !run.cancelled) await this.noteFiles(script, text)
      return 'next'
    } catch (error) {
      throw asStatementError(statements.placed(index, error), type)
    } finally {
      prepared.destroySync()
    }
  }

  /** Says what a statement that has run did that does not show, or may not be what was meant: see `ranHints`. */
  private async sayMore({ connection, batch, request, info }: ScriptRun, statements: BatchStatements, index: number, type: StatementType): Promise<void> {
    const piece = statements.pieceOf(index)
    if (piece === undefined) return
    if (type === StatementType.SET) {
      const [verb, what, name] = scanSql(piece.text).tokens
      const variables = this.tabs.get(request.tabId)?.variables
      if (what === 'variable') variables?.[verb === 'set' ? 'add' : 'delete'](unquotedName(name))
    }
    const path = writtenTo(type, piece.text)
    if (path !== null) info(`Written to ${path}`)
    for (const { text, at, length } of await ranHints(connection, this.profiling, type, piece.text)) {
      const { shown, place } = markedPlace(batch, piece.start + at, length, request.pieces)
      info(text + shown, place)
    }
  }

  /**
   * Notes the files that a statement has read, with what decides which files its names mean, which the next statement
   * may change. Their columns are learnt once the run is over: see `learnFiles`.
   */
  private async noteFiles({ connection, files }: ScriptRun, text: string): Promise<void> {
    const name = nameMade(text)
    if (name !== null) this.namesMade.set(connection, [...(this.namesMade.get(connection) ?? []), name])
    const before = new Set(files.flatMap(({ sources }) => sources.map(({ sql }) => sql)))
    const sources = filesIn(text).filter(({ sql }) => !before.has(sql)).slice(0, MOST_FILES - before.size)
    if (sources.length === 0) return
    try {
      const temporary = await this.temporaryObjects(connection)
      if (temporary === null) return
      const reader = await this.profiling.unprofiled(connection, () =>
        connection.runAndReadAll("VALUES (system.main.current_setting('file_search_path'), system.main.current_setting('home_directory'))")
      )
      const [searchPath, home] = reader.getRows()[0]
      const own = temporary === '' ? [] : (JSON.parse(temporary) as string[]).map((row) => String((JSON.parse(row) as Json[])[2]))
      const taken = [...own, ...(this.namesMade.get(connection) ?? [])]
      files.push({ sources, taken, searchPath: String(searchPath ?? ''), home: String(home ?? '') })
    } catch {
      // A cancel landed on it.
    }
  }

  /** The columns of the files a run has read, once the catalog has been read after it: see `FileColumnsReader`. */
  learnFiles(files: FilesRead[]): Promise<FileColumns> {
    return this.fileColumns.learn(files, this.catalogRead)
  }

  /**
   * What may be in the way of a change that failed with `error` for another transaction, made in the query window `tabId`
   * by `statement`. Null where it may as well be the window's own transaction, and no other.
   */
  private async conflictOf(tabId: string, connection: DuckDBConnection, error: string, statement = ''): Promise<Conflict | null> {
    // A COMMIT that fails so has ended its transaction, and lost all of it.
    const own = TRANSACTION_COMMITS.has(firstWord(statement)) || (await this.failedTransaction(connection))
    if (own && mayBeOwn(error)) return null
    const tabIds: string[] = []
    // One that is running something cannot be asked, and is left out.
    for (const other of [...this.tabs.keys()]) if (other !== tabId && (await this.openTransaction(other))) tabIds.push(other)
    return { tabIds, own }
  }

  /** Whether what was just copied to the database `name` is in a file: not in memory, nor in a transaction yet to be committed. */
  private async keptInFile(connection: DuckDBConnection, name: string): Promise<boolean> {
    try {
      const attached = await this.profiling.unprofiled(connection, () => this.attachedDatabases(connection))
      const database = byName(attached, (entry) => entry.name, name)
      return database !== undefined && database.path !== null && !(await this.inTransaction(connection))
    } catch {
      return false
    }
  }

  /**
   * Has the databases in memory watched that a script has just attached, before it makes anything in them. Unprofiled,
   * so that the profile of this lookup does not take the place of the ATTACH's.
   */
  private async watchMemory(connection: DuckDBConnection): Promise<void> {
    try {
      this.memorySaved.watch(inMemory(await this.profiling.unprofiled(connection, () => this.attachedDatabases(connection))))
    } catch {
      // A cancel landed on it. They are watched from when the catalog is read, after the run.
    }
  }

  /** Where a change that has been made is now, to say so of one that was not wholly reported or not stopped. */
  private async keptWhere(connection: DuckDBConnection): Promise<string> {
    return (await this.inTransaction(connection)) ? 'it is part of the transaction this query window has open' : 'it is committed'
  }

  /**
   * What a query was run under, by which it can be run again to save its result; undefined for a statement
   * that cannot be. Not so what DuckDB turns into a query itself, as it does a PRAGMA; and anything else
   * might change something. `drop` is as in `send`.
   */
  private async sourceOf(
    script: ScriptRun,
    type: StatementType,
    text: string | undefined,
    drop: boolean
  ): Promise<ResultSource | undefined> {
    const { connection } = script
    if (text === undefined || type !== StatementType.SELECT || firstWord(text) === 'pragma') {
      // Only another kind of statement can have changed where queries look for their tables.
      script.surroundings = undefined
      return undefined
    }
    script.surroundings ??= {
      context: await this.context(connection),
      temporary: await this.temporaryObjects(connection),
      variables: await this.variables(connection)
    }
    const { context, temporary, variables } = script.surroundings
    if (context === null || temporary === null || variables === null) return undefined
    // Asked for every query, since another query window can change these meanwhile. The time zone too:
    // a SET GLOBAL TimeZone in another window changes it for every connection that has not set its own.
    // Not the zone the grid is written in, which is not asked for a result without a TIMESTAMPTZ;
    // a query that casts one to a DATE depends on the zone all the same.
    const shared = await this.sharedState(connection)
    const timeZone = await this.timeZone(connection)
    if (shared === null) return undefined
    return {
      sql: text,
      ...(!drop || takesFromSequence(text) ? { changes: true } : {}),
      context,
      ...(timeZone !== null ? { timeZone } : {}),
      ...(temporary !== '' ? { temporary } : {}),
      ...(variables !== '' ? { variables } : {}),
      ...shared
    }
  }

  /**
   * Runs a prepared statement and sends its result, if it has one. `drop` says that what is left of a result cut
   * off at the row limit can be thrown away unread.
   *
   * DuckDB writes a statement's profile once the statement has run, and fails the statement when it
   * cannot: when the folder is taken away while it runs, say, or the disk is full. What the statement
   * does is done by then, committed outside a transaction, so it is not reported as failed: `unwritten` is that
   * error, or null, and `reading` whether the rows of a result were arriving when it came. `count` is how many rows
   * the statement changed, where that is all it gives.
   */
  private async send(
    script: ScriptRun,
    prepared: DuckDBPreparedStatement,
    { source, zone }: Pick<ResultFacts, 'source' | 'zone'>,
    drop: boolean,
    plans: ActualPlans
  ): Promise<{ outcome: ResultOutcome; unwritten: unknown; reading: boolean; count?: number }> {
    const { run, connection } = script
    let result: DuckDBResult
    try {
      result = await this.stoppable(run, connection, () => prepared.stream())
    } catch (error) {
      if (!plans.unwritten(error)) throw error
      return { outcome: 'whole', unwritten: error, reading: false }
    }
    // Read first: once DuckDB has failed it, a result says it is of no kind at all.
    const changed = queryThatChanged(prepared.statementType, result)
    const query = changed || result.returnType === ResultReturnType.QUERY_RESULT
    // Whether what the statement changes was changed before its first row came.
    const changing = CHANGING.has(prepared.statementType) || changed
    let outcome: ResultOutcome = 'whole'
    let unwritten: unknown = null
    let count: number | undefined
    const plan: CellValue[] = []
    const explained = drawsPlan(prepared.statementType, script.at?.piece?.text)
      ? { explained: (rows: CellValue[][]) => void plan.push(...rows.map((row) => row[1])) }
      : {}
    try {
      if (!query && result.returnType === ResultReturnType.CHANGED_ROWS) count = result.rowsChanged
      outcome = await sendResult(result, script, { source, zone, query, changing, ...explained }, this.zonedCells, this.rowLimit)
      this.sayPlan(script, plan)
      if (outcome === 'cutOff' && !drop) outcome = await readRest(result, run, changing)
    } catch (error) {
      if (!plans.unwritten(error)) throw error
      unwritten = error
    } finally {
      // A query that DuckDB began after the cancel came, and so was not interrupted, has given no row yet:
      // closed as it is, its result has DuckDB run all of the query first, on this thread, where nothing
      // else can happen meanwhile. Interrupted, it is closed at once. Not a statement that changes data,
      // whose change closing the result commits. The same goes for a query cut off at the row limit, whose rows
      // to come nobody will see: outside of a fetch, the interrupt does an open transaction no harm.
      if ((run.cancelled && !changing && !run.uninterrupted) || (outcome === 'cutOff' && drop)) connection.interrupt()
      // An unread streaming result blocks its connection until closed.
      result.closeSync()
    }
    if (query) script.nextResultId++
    return { outcome, unwritten, reading: unwritten !== null && query, ...(count === undefined ? {} : { count }) }
  }

  /** Gives the plan of an EXPLAIN as a message, where its lines are under each other, as they are not in the cell of a grid. */
  private sayPlan(script: ScriptRun, plan: CellValue[]): void {
    const text = plan.filter((each) => typeof each === 'string').join('\n').trimEnd()
    if (text === '') return
    const { request, emit, info } = script
    emit({ tabId: request.tabId, runId: request.runId, type: 'message', severity: 'info', text, drawn: true })
    if (script.explained) return
    script.explained = true
    info(`Query Workshop draws plans too: ${ESTIMATE_KEY} shows the estimated plan of a query, and ${ACTUAL_PLAN_KEY} turns on the actual plan of each query you run.`)
  }

  /** Keeps the options that DuckDB does not list for the database an ATTACH has just attached. `before` are those there were. */
  private async noteUnlisted(connection: DuckDBConnection, before: ReadonlyMap<string, unknown>, attaching: AttachOptions[]): Promise<void> {
    const unlisted = [...new Set(attaching.flatMap((found) => found.unlisted))]
    // Another window may have attached a database meanwhile. Where it is sure which this one is,
    // by the name it gave it or else by its file, only that one is taken; where that finds none,
    // as for a path DuckDB found by its file_search_path, every new one is.
    const added = [...((await this.databaseOids(connection)) ?? [])].filter(([oid]) => !before.has(oid))
    const [own] = attaching.length === 1 ? attaching : []
    const named = added.filter(([, database]) =>
      own?.alias !== undefined
        ? sameName(database.name, own.alias)
        : own?.path !== undefined && database.path !== null && samePath(database.path, own.path)
    )
    for (const [oid] of named.length > 0 ? named : added) this.unlistedOptions.set(oid, unlisted)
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
    unavailable?: { name: string; path: string }[]
  }): Promise<AttachResult> {
    return this.admin(async (connection) => {
      const path = resolve(options.path)
      const attached = await this.attachedDatabases(connection)
      const existing = attached.find((database) => database.path !== null && samePath(database.path, path))
      if (existing) return { name: existing.name, path: existing.path ?? path, readOnly: existing.readOnly, alreadyAttached: true }
      if (!options.create && !existsSync(path)) throw new Error(`The file "${path}" does not exist.`)

      // A database that is listed as not available is told by its file's real name, as an
      // attached one is above: the path it is remembered under is the one DuckDB reported,
      // which is not the one a link or a mapped folder leads to it by.
      const unavailable = options.unavailable ?? []
      const own = options.alias ? undefined : unavailable.find((entry) => samePath(entry.path, path))
      const reserved = unavailable.filter((entry) => entry !== own).map((entry) => entry.name)
      // DuckDB keeps the first three names for itself.
      const taken = new Set(
        ['system', 'temp', 'main', ...reserved, ...attached.map((database) => database.name)].map(foldName)
      )
      const base = options.alias || own?.name || basename(path, extname(path)) || 'database'
      let name = base
      for (let n = 2; taken.has(foldName(name)); n++) name = `${base}_${n}`

      await connection.run(`ATTACH ${literal(path)} AS ${ident(name)}${options.readOnly ? ' (READ_ONLY)' : ''}`)
      return { name, path: realPath(path), readOnly: options.readOnly, alreadyAttached: false }
    })
  }

  /**
   * Detaches a database, which closes its file. The connections of the tabs that were using it are
   * switched to the home database first: a connection whose database vanishes
   * can run nothing until it is given another one. The tabs themselves stay in the database that is gone, as after a
   * script's DETACH, and run nothing until it is back or they are given another: what was written for it is not
   * to run in the home database, whose window the user need not be looking at.
   *
   * With `discard`, the path of its file, that file is deleted as well, and nothing is done if the database is
   * another one by now or has anything in it. The tabs then go home, as that database does not come back. Resolves
   * to why the file could not be deleted, if so: the database is detached all the same.
   */
  detach(name: string, discard?: string): Promise<string | undefined> {
    return this.admin(async (connection) => {
      if (sameName(name, this.database)) throw new Error(`"${name}" is this session's own database and cannot be detached.`)
      await this.requireQuiet(name)
      const file = discard === undefined ? null : await this.emptyFile(connection, name, discard)
      const moved = await this.moveTabsOff(name)
      try {
        await connection.run(`DETACH ${ident(name)}`)
      } catch (error) {
        await this.moveTabsBack(moved, name)
        throw error
      }
      if (file === null) this.strand(moved, name)
      await this.dropFromSearchPaths(name)
      if (file === null) return undefined
      try {
        for (const path of [`${file}.wal`, file]) rmSync(path, { force: true })
        return undefined
      } catch (error) {
        return errorText(error)
      }
    })
  }

  /** The file of the database `name`. Throws unless it is `path` and has nothing in it. */
  private async emptyFile(connection: DuckDBConnection, name: string, path: string): Promise<string> {
    const database = byName(await this.attachedDatabases(connection), (entry) => entry.name, name)
    if (!database || database.path === null || !samePath(database.path, path)) {
      throw new Error(`"${name}" is no longer the database in "${path}".`)
    }
    const kinds = ['schemas', 'tables', 'views', 'types', 'functions']
    const found = kinds.map((kind) => `SELECT 1 FROM system.main.duckdb_${kind}() WHERE database_name = $1 AND NOT internal`)
    // DuckDB has no sequences of its own, and does not say of one whether it is.
    found.push('SELECT 1 FROM system.main.duckdb_sequences() WHERE database_name = $1')
    const reader = await connection.runAndReadAll(found.join(' UNION ALL '), [database.name])
    if (reader.getRows().length > 0) throw new Error(`"${name}" is not empty, so its file was not deleted.`)
    return database.path
  }

  /**
   * Reopens an attached database file read-only or read-write. Tabs using it
   * stay on it, in the schema and with the search path they had.
   */
  setReadOnly(name: string, readOnly: boolean): Promise<void> {
    return this.admin(async (connection) => {
      // Each refusal before the DETACH below is said to have changed nothing. A database that is not attached may
      // have been detached ahead of this, and the page must not take it for one this closed and could not open.
      const database = byName(await this.attachedDatabases(connection), (entry) => entry.name, name)
      if (!database) throw untouched(`Database "${name}" is not attached.`)
      if (database.path === null) throw untouched(`"${name}" is not a database file.`)
      if (database.readOnly === readOnly) return
      // Reopening is a DETACH and an ATTACH of the file by its path. What else the database was attached
      // with is not all known here, its key least of all, and without it the file could not be opened again:
      // so it is refused before anything is closed, rather than leave the user without their database.
      const how = unrepeatable(database)
      if (how !== null) {
        throw untouched(
          `"${database.name}" was attached with ${how}, which Query Workshop cannot repeat, so it was left as it is. ` +
            `To reopen it, run DETACH and then ATTACH in a query window, with the same ${database.encrypted ? 'key' : 'options'}${readOnly ? ' and READ_ONLY' : ''}.`
        )
      }

      // The kind of database is repeated where it is not DuckDB's own: the file may not say it of itself.
      const kind = database.type.toLowerCase() === 'duckdb' ? [] : [`TYPE ${ident(database.type)}`]
      const attach = (mode: boolean): Promise<unknown> => {
        const options = [...kind, ...(mode ? ['READ_ONLY'] : [])]
        return connection.run(
          `ATTACH ${literal(database.path!)} AS ${ident(database.name)}${options.length > 0 ? ` (${options.join(', ')})` : ''}`
        )
      }
      await this.requireQuiet(database.name).catch((error: unknown) => {
        throw untouched(error instanceof Error ? error : errorText(error))
      })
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
        const restored = await attach(database.readOnly).then(
          () => true,
          () => false
        )
        await this.moveTabsBack(moved, database.name)
        // Its file could not be opened either way, as when the drive it is on has dropped: it is detached
        // now, as by a detach, and a query window that still names it in its search path could look up
        // no name at all.
        if (!restored) await this.dropFromSearchPaths(database.name)
        throw error
      }
      await this.moveTabsBack(moved, database.name)
    })
  }

  /** Makes `database` the tab's current database. Resolves to its name as DuckDB spells it. */
  useDatabase(tabId: string, database: string): Promise<string> {
    const use = { closed: false }
    this.uses.set(use, tabId)
    // Dropped as the task begins, and also when it never does, as when the queue fails before it.
    return this.admin(async () => {
      this.uses.delete(use)
      // Its window was closed while this waited, and the task before it dropped the tab. A connection
      // made for it now would be left open for good, and the tab taken for one still there. Nothing
      // is changed, and the window that asked is gone, so what it is told does not matter.
      if (use.closed) return database
      await this.holdTabs(tabId)
      if (this.runs.has(tabId)) throw new Error('A query is running in this tab.')
      const before = this.tabs.get(tabId)
      const own = (entry: { identity: DatabaseIdentity } | null | undefined): boolean =>
        !!entry && !!before?.identity && sameDatabase(before.identity, entry.identity)
      if (before && !before.stranded) {
        const at = await this.currentEntry(before.connection)
        // In it already, as where its open file is opened again from that window: it stays in the schema it is in.
        if (at && sameName(at.name, database) && own(at)) return this.syncDatabase(tabId, before.connection, true)
      }
      const path = before && (before.stranded ? before.strandedPath : await this.searchPath(before.connection))
      if (before) await this.switchTo(before.connection, database)
      // A tab without a connection gets one in `database` or none at all: one left behind in the
      // home database would run the tab's next script there, whatever its window shows.
      const connection = before?.connection ?? (await this.connectionFor(tabId, database))
      if (before && path !== undefined) {
        before.stranded = false
        const now = await this.currentEntry(connection)
        // The window's own database, opened again from that window: it goes on there as it was, also where the
        // database has another name now. Where it cannot, it is stranded, so that its next run says so.
        if (now && own(now)) {
          const strandedPath = path && renameInSearchPath(path, this.databaseOf(tabId), now.name)
          const stranded = !(await this.restorePath(connection, now.name, strandedPath))
          Object.assign(before, { database: now.name, identity: now.identity, stranded, strandedPath })
        }
      }
      // Chosen in the dropdown: whatever database has the name now is the one the window is in.
      return this.syncDatabase(tabId, connection, true)
    }).finally(() => this.uses.delete(use))
  }

  /**
   * Runs a query again on its tab's connection and writes the whole result to
   * a Parquet file. The tab is busy meanwhile, and `cancel` stops it. The file
   * appears under its name only when it is complete. `emit` is told how far DuckDB is.
   */
  async exportParquet(request: {
    tabId: string
    runId: string
    source: ResultSource
    path: string
    /** The name to write under until the file is complete. */
    part: string
    database?: string
    /** The file of `database`, as in a `RunRequest`. */
    file?: string | null
  }, emit: (event: Extract<RunEvent, { type: 'progress' }>) => void = () => undefined): Promise<ExportResult> {
    const { tabId, runId, source, path, part } = request
    const run = newRun(runId, ++this.asked)
    // Waited for only when there is one: otherwise the tab is taken at once, before a run can take it.
    // Meanwhile it is in neither `runs` nor anything else a close looks in: it is listed with the runs
    // that wait, so that closing its window or cancelling it stops it, as it does them.
    if (this.runs.get(tabId)?.probe) {
      this.waiting.set(run, tabId)
      try {
        await this.afterProbes(tabId)
      } finally {
        this.waiting.delete(run)
      }
      // Nothing has been written, and the window, which may be closed, is given no connection.
      if (run.cancelled) return { rows: 0, cancelled: true }
    }
    if (this.runs.has(tabId)) throw new Error('A query is running in this query window. Save the results when it has finished.')
    this.runs.set(tabId, run)
    let finishing = false
    try {
      await this.adminQueue
      // Closed or cancelled while a database was being opened or closed: a window that was closed must
      // not be given a connection now, which nothing would ever close.
      if (run.cancelled) return { rows: 0, cancelled: true }
      const connection = await this.connectionFor(tabId, request.database, request.file, true)
      run.connection = connection
      // The user's own profiling, if they have turned it on, is off throughout: their file would otherwise hold
      // the profile of the query run again here, or of a lookup around it, in the place of their own query's.
      return await this.profiling.unprofiled(connection, async (): Promise<ExportResult> => {
        // Where the window cannot have the schema it had, the check of the context below refuses a result from there,
        // and the window's next run says so.
        await this.rejoin(tabId, connection, true)
        await this.requireSameDatabase(tabId, connection, true)
        // Run somewhere else, the query could read another table of the same name. This also
        // refuses a window that a detach under way has moved since the save was asked for.
        const context = await this.context(connection)
        // DuckDB's names are the same whatever their case, and current_database() echoes the spelling USE
        // was given: `USE SALES` and the window's own `USE "sales".main` are the same place.
        if (context === null || !sameName(context, source.context)) {
          throw new Error(
            `This result is from ${source.context}, and the query window is now in ${context ?? 'a failed transaction'}. ` +
              'Go back there, or run the query again, before saving it as Parquet.'
          )
        }
        // Run in another time zone, the same query can give other instants, dates and hours: a TIMESTAMPTZ
        // written without an offset, a cast to one, and the date or hour of one all depend on it.
        const zone = source.timeZone === undefined ? null : await this.timeZone(connection)
        if (source.timeZone !== undefined && zone !== source.timeZone) {
          throw new Error(
            `This result was produced in the time zone ${source.timeZone}, and the query window is now in ${zone ?? 'one it cannot say'}. ` +
              `Run SET TimeZone = '${source.timeZone.replaceAll("'", "''")}' there, or run the query again, before saving it as Parquet.`
          )
        }
        // DuckDB looks for a name among the window's temporary objects first, so one made since under the name
        // of a table, view or macro the query read would be read in its place; and one the query read that is
        // gone now leaves another of its name to be read.
        if ((await this.temporaryObjects(connection)) !== (source.temporary ?? '')) {
          throw new Error(
            'Since this result was produced, temporary tables, views or macros have been made, replaced or dropped in this ' +
              'query window, and the query could now read other ones than it did. Run the query again before saving it as Parquet.'
          )
        }
        // getvariable() reads what the variable holds now, which a later statement of the same script may have set.
        if ((await this.variables(connection)) !== (source.variables ?? '')) {
          throw new Error(
            'Since this result was produced, variables have been set or reset with SET VARIABLE in this query window, ' +
              'and the query could now give other rows than it did. Run the query again before saving it as Parquet.'
          )
        }
        if (source.settings !== undefined || source.databases !== undefined) {
          const now = await this.sharedState(connection)
          if (now === null) throw new Error('The query window cannot say what its settings are now. Run the query again before saving it as Parquet.')
          if (source.settings !== undefined) refuseChangedSetting(JSON.parse(source.settings), JSON.parse(now.settings))
          if (source.databases !== undefined) refuseChangedDatabase(JSON.parse(source.databases), JSON.parse(now.databases))
        }
        if (await this.inTransaction(connection)) {
          throw new Error('This query window has an open transaction. Commit it or roll it back before saving results as Parquet.')
        }
        // Before any of the work, which may take minutes, is done for a file that cannot be written.
        await checkReplaceable(path)
        // On Windows DuckDB takes either slash; elsewhere a backslash is part of a name.
        const target = process.platform === 'win32' ? part.replaceAll('\\', '/') : part
        const unreadable = 'This result cannot be saved as Parquet: its query could not be read as one statement.'
        // The columns of the result, to know which of them Parquet cannot hold as they are.
        const asked = await connection.extractStatements(source.sql).catch(() => null)
        if (asked?.count !== 1) throw new Error(unreadable)
        const query = await asked.prepare(0)
        let names: string[]
        let types: DuckDBType[]
        try {
          // Where DuckDB cannot say what they are before the query is run, it is saved as it is.
          types = columnTypes(query) ?? []
          names = types.map((_, index) => query.columnName(index))
        } finally {
          query.destroySync()
        }
        // DuckDB writes a HUGEINT to Parquet as a DOUBLE, and so does every sum of BIGINTs lose digits
        // without a word. Such a column is written as a DECIMAL instead, which keeps them all. A number
        // of more than 38 digits does not fit one: DuckDB then refuses the cast, and nothing is saved.
        // An INTERVAL would lose what it has below a millisecond the same way, and is written as text.
        // Columns are taken by their place, since two of a result may have the same name.
        const widened = types.some((type) => typeHas(type, WIDE_INTEGER_TYPES))
        const recast = types.some((type) => typeHas(type, RECAST_TYPES))
        const columns = types.map((type, index) =>
          typeHas(type, RECAST_TYPES)
            ? `CAST(#${index + 1} AS ${parquetType(type)}) AS ${ident(names[index])}`
            : `#${index + 1} AS ${ident(names[index])}`
        )
        // The line break ends a comment the query may close with.
        const select = recast ? `SELECT ${columns.join(', ')} FROM (${source.sql}\n)` : source.sql
        const extracted = await connection.extractStatements(`COPY (${select}\n) TO ${literal(target)} (FORMAT parquet, USE_TMP_FILE false)`)
        if (extracted.count !== 1) throw new Error(unreadable)
        const prepared = await extracted.prepare(0)
        let rows: number
        let retyped: RetypedColumn[] = []
        try {
          if (run.cancelled) return { rows: 0, cancelled: true }
          // Read-only, so that a query that changes something, as nextval() does, fails instead of doing it twice.
          // That does not hold for a temporary sequence, which DuckDB lets a read-only transaction
          // take from. It cannot be stopped from that, only caught at it: the file would hold
          // other numbers than the grid shows, so it is not kept.
          const sequences = await this.temporarySequences(connection)
          await connection.run('BEGIN TRANSACTION READ ONLY')
          try {
            // A cancel that came while the sequences were read or the transaction begun interrupted one of
            // those, or nothing at all: it must still stop the save before it starts. The ROLLBACK below ends
            // the transaction, and the part file is deleted.
            if (run.cancelled) return { rows: 0, cancelled: true }
            // Where it replaces a file, which may be one that not everybody may read, nobody else may read the
            // rows until they have that file's permissions. Made here, as DuckDB would let everybody; it writes
            // into the file that is there, and with USE_TMP_FILE into no other first.
            if (existsSync(path)) writeFileSync(part, '', { mode: 0o600, flag: 'wx' })
            const over = watchProgress(connection, (percent) => emit({ tabId, runId, type: 'progress', percent }))
            rows = (await this.stoppable(run, connection, () => prepared.run()).finally(over)).rowsChanged
          } catch (error) {
            if (!run.cancelled && /read-only mode/i.test(errorText(error))) {
              throw new Error('This query changes something when it runs, so it cannot be run again to save as Parquet. Save the result as CSV or JSON.')
            }
            if (!run.cancelled && widened && /Could not cast value .* to DECIMAL\(38,0\)/.test(errorText(error))) {
              throw new Error(
                'A whole number in this result has more than 38 digits, which is more than a Parquet file can hold without losing some of them. ' +
                  'Nothing was saved. Save the result as CSV or JSON.'
              )
            }
            throw error
          } finally {
            // From here a cancel has nothing left to stop, and it must not interrupt the ROLLBACK: the
            // window would be left inside a read-only transaction it never began.
            run.connection = undefined
            await connection.run('ROLLBACK').catch(() => {})
          }
          if (!run.cancelled && (await this.temporarySequences(connection)) !== sequences) {
            throw new Error(
              'This query takes from a temporary sequence each time it runs, so run again it gives other numbers than the grid shows. ' +
                'Nothing was saved, and the sequence has moved on. Save the result as CSV or JSON.'
            )
          }
          if (!run.cancelled) retyped = await retypedColumns(connection, target, names, types)
        } finally {
          prepared.destroySync()
        }
        if (run.cancelled) return { rows: 0, cancelled: true }
        // From here a cancel stops nothing, and is not said to have: the file gets its name, or an error says why not.
        finishing = true
        const moved = (): void => void this.placing.set(tabId, Date.now())
        moved()
        await finishFile(part, path, moved)
        return { rows, cancelled: false, ...(retyped.length > 0 ? { retyped } : {}) }
      })
    } catch (error) {
      if (run.cancelled && !finishing) return { rows: 0, cancelled: true }
      throw error
    } finally {
      this.placing.delete(tabId)
      discard(part)
      run.connection = undefined
      this.runs.delete(tabId)
      if (run.closeWhenDone) this.dropConnection(tabId)
      run.finish()
    }
  }

  /**
   * Whether a saved Parquet file is being put in place. Over an existing file on Windows it is copied, and
   * an engine killed meanwhile would leave the start of it there. Not said of a drive that has stopped answering.
   */
  isPlacing(): boolean {
    return [...this.placing.values()].some((at) => Date.now() - at < PLACING_STALL_MS)
  }

  /** Whether a transaction is being begun or ended in a query window: closing waits for a COMMIT that takes its time. */
  isCommitting(): boolean {
    return [...this.runs.values()].some((run) => run.uninterrupted === true)
  }

  /**
   * Whether a query window is inside BEGIN ... COMMIT, a failed transaction
   * that has not been rolled back included. Asked of the window's own
   * connection, between its runs; false when it cannot be told, as while a
   * query is running. A window without a connection has no transaction, and
   * is not given a connection for the asking: that would put it in the home
   * database, whatever database it was refused.
   */
  openTransaction(tabId: string): Promise<boolean> {
    // Being asked this very thing already, as for a page that has just connected: that answer is this one's
    // too. Answered false instead, the end of a run would say there is no transaction where there is one.
    const asked = this.probing.get(tabId)
    if (asked) return asked
    if (this.runs.has(tabId)) return Promise.resolve(false)
    const probe = (async (): Promise<boolean> => {
      try {
        // Only a detach or a USE that is going through the tabs' connections right now is waited for, and
        // outside `runs`, so the tab does not look busy meanwhile. Not the rest of the queue: the end of the
        // run that has just finished is held back until this is answered, and an attach that takes its time,
        // as one that replays a large file's log does, would keep the window showing a run with nothing to
        // cancel. One that starts going through the connections later waits for this to be answered first.
        while (this.tabsHeld) await this.tabsHeld.released
        // A run took the tab meanwhile, and nothing can be told of it until that has finished.
        if (this.runs.has(tabId)) return false
        const connection = this.tabs.get(tabId)?.connection
        if (!connection) return false
        // The tab is busy while it is asked, so that nothing else takes its connection meanwhile.
        const run: ActiveRun = { ...newRun(`transaction-${++this.probes}`), probe: true }
        this.runs.set(tabId, run)
        try {
          // Also where a script has detached the connection's database: DuckDB lets a transaction stay open
          // there, and the window must say so, as the user has to end it before any file can be closed.
          const open = await this.inTransaction(connection)
          const tab = this.tabs.get(tabId)
          if (tab) tab.transactionFailed = open && (await this.failedTransaction(connection))
          return open
        } finally {
          this.runs.delete(tabId)
          if (run.closeWhenDone) this.dropConnection(tabId)
          run.finish()
        }
      } finally {
        this.probing.delete(tabId)
      }
    })()
    this.probing.set(tabId, probe)
    return probe
  }

  /**
   * Whether the transaction a query window is inside has failed: DuckDB has aborted it, and takes nothing but the
   * ROLLBACK of it. As it was when `openTransaction` last asked the window.
   */
  transactionFailed(tabId: string): boolean {
    return this.tabs.get(tabId)?.transactionFailed === true
  }

  /** For each query window whose saved Parquet file is being put in place, when more of it last was. */
  private readonly placing = new Map<string, number>()

  /**
   * The runs and exports asked for so far, as a mark for `tabsInTransaction`: those
   * asked for after it are not waited for.
   */
  askedSoFar(): number {
    return this.asked
  }

  /**
   * The query windows that are inside a transaction right now, a failed one
   * included. One that is running something is asked when it has finished.
   * Never rejects: a window that cannot be asked is left out.
   *
   * A run or export asked for after `before` is not waited for, and its window is
   * left out: it is a page's that has connected since, and it is told at the end
   * of its own run whether the window is inside a transaction. Waited for, a long
   * query run in a window kept through a reload would hold back the answer until
   * it had finished, and closing any window of that page waits for the answer.
   */
  async tabsInTransaction(before = Infinity): Promise<string[]> {
    const later = (run: ActiveRun): boolean => run.order !== undefined && run.order > before
    const asked = [...this.tabs.keys()].map(async (tabId): Promise<string[]> => {
      try {
        for (let run = this.runs.get(tabId); run; run = this.runs.get(tabId)) {
          if (later(run)) return []
          await run.finished
        }
        return (await this.openTransaction(tabId)) ? [tabId] : []
      } catch {
        return []
      }
    })
    return (await Promise.all(asked)).flat()
  }

  /**
   * Where each query window's connection is, and its temporary tables, as last seen. For a page that connects
   * to windows it did not see the last run of: ask once what was running for the page before
   * it has let go, since a run notes where its USE took it as it ends.
   */
  tabDatabaseList(): ({ tabId: string } & WindowPlace)[] {
    return [...this.tabs].map(([tabId, tab]) => ({ tabId, ...this.placeIn(tabId, tab) }))
  }

  cancel(tabId: string, runId: string): void {
    for (const [waiting, tab] of this.waiting) {
      if (tab === tabId && waiting.runId === runId) waiting.cancelled = true
    }
    const run = this.runs.get(tabId)
    if (!run || run.runId !== runId) return
    this.stopRun(run)
  }

  /** Cancels every running query but keeps the tabs' connections. */
  cancelAll(): void {
    this.fileColumns.stop()
    for (const waiting of this.waiting.keys()) waiting.cancelled = true
    for (const run of this.runs.values()) this.stopRun(run)
  }

  /** Drops the tab's connection, cancelling whatever it is running first. */
  closeTab(tabId: string): void {
    for (const [waiting, tab] of this.waiting) {
      if (tab === tabId) waiting.cancelled = true
    }
    for (const [use, tab] of this.uses) {
      if (tab === tabId) use.closed = true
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
      this.stopRun(run)
    } else {
      this.dropConnection(tabId)
    }
  }

  /**
   * Marks a run cancelled, and interrupts whatever its connection is running. The run looks at the mark
   * before each query of the user's, and `stoppable` goes on interrupting one that has been started. A
   * statement that begins or ends a transaction runs to its end: see `uninterrupted`.
   */
  private stopRun(run: ActiveRun): void {
    run.cancelled = true
    if (run.uninterrupted) return
    run.connection?.interrupt()
    run.stop?.()
  }

  /**
   * Lists user databases with their tables, views and columns, and their macros. One that cannot be read is
   * listed with why; `asking` says which of those that have just failed are asked again. Rejects when nothing
   * can be read. The session's own database comes first, and then the others by name.
   */
  catalog(asking: Asking = false): Promise<CatalogDatabase[]> {
    return this.utility(async (connection) => {
      const attached = await this.attachedDatabases(connection)
      const isHome = ({ name }: { name: string }): boolean => name === this.database
      const homeFirst = [...attached.filter(isHome), ...attached.filter((database) => !isHome(database))]
      const catalog = await this.catalogReader.read(connection, homeFirst, asking)
      this.catalogRead = catalog
      const names = inMemory(homeFirst)
      this.memorySaved.watch(names)
      const before = this.tablesInMemory
      this.tablesInMemory = names.map((database) => {
        const entry = catalog.find(({ name }) => name === database)
        // What could not be read now has what it had when it last could.
        if (entry?.problem !== undefined) return { database, tables: before.find((last) => last.database === database)?.tables ?? 0 }
        return { database, tables: entry?.objects.filter(({ kind }) => kind === 'table').length ?? 0 }
      })
      return catalog
    })
  }

  /**
   * The databases in memory with tables that go with the app, as the catalog was last read. Not one of which all
   * has been copied to a database file since it last changed.
   */
  memoryTables(): MemoryTables[] {
    return this.tablesInMemory.filter(({ database, tables }) => tables > 0 && !this.memorySaved.saved(database))
  }

  /** DuckDB's keywords and function names, for the editor to suggest. */
  vocabulary(): Promise<Vocabulary> {
    return this.utility(readVocabulary)
  }

  /** Writes a script for a table or view: see `scriptObject`. */
  script(request: { action: ScriptAction; database: string; schema: string; name: string }): Promise<string> {
    return this.utility((connection) => scriptObject(connection, request))
  }

  /** Writes a script for a macro: see `scriptMacro` of macros.ts. */
  scriptMacro(request: { action: MacroScriptAction; database: string; schema: string; name: string; table: boolean }): Promise<string> {
    return this.utility((connection) => scriptMacro(connection, request))
  }

  /** Writes a script for an index, a trigger, a sequence, a type or a schema: see `scriptPart` of partScripts.ts. */
  scriptPart(request: PartScriptRequest): Promise<string> {
    return this.utility((connection) => scriptPart(connection, request))
  }

  /** Makes the triggers of a database again in a copy of it: see `copyTriggers` of triggers.ts. */
  copyTriggers(from: string, to: string): Promise<LostTrigger[]> {
    // In turn with what detaches a database, and on a connection of its own, which it moves from schema to schema.
    return this.admin(() => this.aside((connection) => copyTriggers(connection, from, to)))
  }

  /** Does something on a connection that is there for that alone. */
  private async aside<T>(task: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
    const connection = await this.instance.connect()
    try {
      return await task(connection)
    } finally {
      connection.closeSync()
    }
  }

  /**
   * What DuckDB leaves out at the start of a CSV file: see `readSkippedRows`. On a connection of its own, so that nothing
   * of a query window is touched, and reading a file from a slow drive does not hold up the catalog.
   */
  skippedRows(path: string): Promise<SkippedRows> {
    return this.aside((connection) => readSkippedRows(connection, path))
  }

  /**
   * How a data file can be read that its preview failed for, or that was misread: see `findReading`. On a connection of
   * its own too, and not for longer than `MAX_FINDING_MS`, as it can read all of a large file, more than once.
   */
  fileReading({ path, padded }: { path: string; padded: boolean }): Promise<FileReading | null> {
    return this.limited(MAX_FINDING_MS, (connection, stopped) => findReading(connection, path, padded, stopped))
  }

  /** What a data file has that its preview does not show, or a table of it would lack: see `findKeeping`. As `fileReading`. */
  fileKeeping(path: string): Promise<FileKeeping | null> {
    return this.limited(MAX_FINDING_MS, (connection, stopped) => findKeeping(connection, path, stopped))
  }

  /** The first rows of a data file: see `readPreview`. */
  filePreview(path: string): Promise<FilePreview> {
    return this.limited(MAX_FINDING_MS, (connection) => readPreview(connection, path))
  }

  /**
   * Does something on a connection of its own, which is interrupted once it takes longer than `most` milliseconds: what is
   * asked says from then on that it is.
   */
  private async limited<T>(most: number, task: (connection: DuckDBConnection, stopped: () => boolean) => Promise<T>): Promise<T> {
    const connection = await this.instance.connect()
    let stopped = false
    // Again and again, as an interrupt that comes between two queries stops neither.
    let again: ReturnType<typeof setInterval> | undefined
    const limit = setTimeout(() => {
      stopped = true
      connection.interrupt()
      again = setInterval(() => connection.interrupt(), INTERRUPT_AGAIN_MS)
    }, most)
    try {
      return await task(connection, () => stopped)
    } finally {
      clearTimeout(limit)
      clearInterval(again)
      connection.closeSync()
    }
  }

  /** Whether a text file has nothing in it: see `isBlank`. */
  async isBlank(path: string): Promise<boolean> {
    const connection = await this.instance.connect()
    try {
      return await isBlank(connection, path)
    } finally {
      connection.closeSync()
    }
  }

  /** Reformats a script: see `formatScript`. */
  format(script: string, pieces?: PieceLine[]): Promise<FormatResult> {
    return this.utility((connection) => formatScript(connection, script, pieces))
  }

  /**
   * Closes every query window's connection, which rolls back what each had left open. For
   * shutting down, once nothing is running in them and no attach, detach or USE is under way.
   */
  closeTabs(): void {
    for (const tabId of [...this.tabs.keys()]) this.dropConnection(tabId)
  }

  /**
   * Writes what was committed in each database file that is open read-write into the file itself,
   * so that none of it is left only in the file's .wal. One at a time, with `progress` called before
   * and after each, since a large one can take minutes. On a connection of its own: the utility
   * connection may be opening another database meanwhile, which DuckDB cannot be stopped in, and
   * one database does not wait for another to open. One that cannot be written now is left to
   * closing, which writes each database out as it closes it. Never rejects.
   */
  async checkpointAll(progress: () => void = () => undefined): Promise<void> {
    let connection: DuckDBConnection | undefined
    try {
      connection = await this.instance.connect()
      for (const database of await this.attachedDatabases(connection)) {
        // Only DuckDB's own files have a .wal; a database it cannot write to has nothing to write.
        if (database.readOnly || database.path === null || database.type.toLowerCase() !== 'duckdb') continue
        progress()
        try {
          await connection.run(`CHECKPOINT ${ident(database.name)}`)
        } catch (error) {
          // Detached meanwhile, or its drive is gone: the rest are still written.
          logFailure('Could not write a database out of its .wal file', error)
        }
        progress()
      }
    } catch (error) {
      logFailure('Could not write the databases out of their .wal files', error)
    } finally {
      connection?.closeSync()
    }
  }

  close(): void {
    try {
      this.closeTabs()
      this.utilityConnection?.closeSync()
      this.utilityConnection = undefined
      this.zonedCells.close()
      this.instance.closeSync()
    } finally {
      // Also when closing failed: the profiles in it hold the text of queries.
      this.profiling.close()
    }
  }

  /**
   * Where the connection looks for a table named without its schema: its
   * database and schema as `database.schema`, followed by the search path when
   * that names more schemas than the one. Null when the connection cannot say.
   */
  private async context(connection: DuckDBConnection): Promise<string | null> {
    try {
      // Nothing but DuckDB's own functions, named in full, and the names put together here: a function or
      // an operator named otherwise is looked up along the search path, where a macro of the database the
      // connection is in comes before DuckDB's own. As VALUES, which is not profiled.
      const reader = await connection.runAndReadAll(
        "VALUES (system.main.current_database(), system.main.current_schema(), system.main.current_setting('search_path'))"
      )
      const [database, schema, path] = reader.getRows()[0]
      const place = `${String(database)}.${String(schema)}`
      // The path of a connection in one schema is that schema, or nothing at all.
      return typeof path === 'string' && path.includes(',') ? `${place} (search path ${path})` : place
    } catch {
      return null
    }
  }

  /** How far each temporary sequence of the connection has got. */
  private async temporarySequences(connection: DuckDBConnection): Promise<string> {
    // DuckDB's own function, named in full: a table macro of that name in the database the connection is in
    // would otherwise answer in its place. Sorted here, since ordering is looked up along the search path too.
    const reader = await connection.runAndReadAll(
      'SELECT schema_name, sequence_name, last_value FROM system.main.duckdb_sequences() WHERE temporary'
    )
    return JSON.stringify((reader.getRowsJson() as CellValue[][]).map((row) => JSON.stringify(row)).sort())
  }

  /**
   * The connection's temporary tables, views and macros, each with DuckDB's number for it, which one
   * replaced under the same name does not keep: '' when it has none, null when it cannot say. Asked
   * as a query is recorded to be run again, and before it is; unprofiled, so that this lookup's profile
   * does not take the place of the user's query's in a file of theirs.
   */
  private async temporaryObjects(connection: DuckDBConnection): Promise<string | null> {
    // DuckDB's own functions, named in full, for the reason `context` gives; and sorted here, since
    // ordering is looked up along the search path too.
    const read = async (sql: string): Promise<string[]> =>
      ((await connection.runAndReadAll(sql)).getRowsJson() as CellValue[][]).map((row) => JSON.stringify(row))
    try {
      return await this.profiling.unprofiled(connection, async () => {
        const objects = await read(
          `SELECT 'table', schema_name, table_name, table_oid FROM system.main.duckdb_tables() WHERE database_name = 'temp'
           UNION ALL
           SELECT 'view', schema_name, view_name, view_oid FROM system.main.duckdb_views() WHERE database_name = 'temp'`
        )
        let macros = this.temporaryMacros.get(connection)
        if (macros === undefined) {
          macros = await read(
            `SELECT 'macro', schema_name, function_name, function_oid FROM system.main.duckdb_functions() WHERE database_name = 'temp'`
          )
          this.temporaryMacros.set(connection, macros)
        }
        const all = [...objects, ...macros].sort()
        return all.length > 0 ? JSON.stringify(all) : ''
      })
    } catch {
      return null
    }
  }

  /**
   * What the connection's variables, set with SET VARIABLE, hold: '' when it has none, null when it
   * cannot say. A digest, since a variable may hold a long list and this goes with every result.
   * Unprofiled, for the reason `temporaryObjects` gives.
   */
  private async variables(connection: DuckDBConnection): Promise<string | null> {
    try {
      // DuckDB's own function, named in full, and sorted here, for the reasons `temporaryObjects` gives.
      const reader = await this.profiling.unprofiled(connection, () =>
        connection.runAndReadAll('SELECT name, value, type FROM system.main.duckdb_variables()')
      )
      const all = (reader.getRowsJson() as Json[][]).map((row) => JSON.stringify(row)).sort()
      return all.length > 0 ? createHash('sha256').update(JSON.stringify(all)).digest('base64') : ''
    } catch {
      return null
    }
  }

  /**
   * What a query depends on that another query window can change as well as this one: the settings
   * of RESULT_SETTINGS, some of which hold for every connection, and what each attached name stands
   * for, which a window can detach and attach another file under. A database is known by its file,
   * so that one opened again from the same file, as Reopen does, is still the same; and one in
   * memory by DuckDB's number for it. Null when the connection cannot say. Unprofiled, for the
   * reason `temporaryObjects` gives.
   */
  private async sharedState(connection: DuckDBConnection): Promise<{ settings: string; databases: string } | null> {
    try {
      return await this.profiling.unprofiled(connection, async () => {
        // Picked out here, as the queries name nothing but DuckDB's own functions, for the reason `context` gives.
        const rows = async (sql: string): Promise<Json[][]> => (await connection.runAndReadAll(sql)).getRowsJson() as Json[][]
        const settings = (await rows('SELECT name, value FROM system.main.duckdb_settings()')).filter(([name]) =>
          RESULT_SETTINGS.includes(String(name))
        ) as SettingValue[]
        // The system and temporary catalogs cannot be detached, and the temporary one is the connection's own.
        const databases = (await rows('SELECT database_name, database_oid, path, type FROM system.main.duckdb_databases()'))
          .filter(([name]) => name !== 'system' && name !== 'temp')
          .map(([name, oid, path, type]): [string, string] => [
            String(name),
            typeof path === 'string' && path !== '' ? `${String(type)} ${path}` : `#${String(oid)}`
          ])
        return { settings: JSON.stringify(settings), databases: JSON.stringify(databases) }
      })
    } catch {
      return null
    }
  }

  /**
   * DuckDB's numbers for the databases attached now, each with its name and its file; null when the connection cannot say.
   * Asked just before and after a statement of the user's, whose profile is read after it:
   * unprofiled, so that this query's profile does not take its place, in the file actual
   * plans are read from or in a file of the user's own.
   */
  private async databaseOids(connection: DuckDBConnection): Promise<Map<string, { name: string; path: string | null }> | null> {
    try {
      const reader = await this.profiling.unprofiled(connection, () =>
        connection.runAndReadAll('SELECT database_oid, database_name, path FROM system.main.duckdb_databases()')
      )
      return new Map(
        (reader.getRowsJson() as Json[][]).map(([oid, name, path]) => [
          String(oid),
          { name: String(name), path: typeof path === 'string' && path !== '' ? path : null }
        ])
      )
    } catch {
      return null
    }
  }

  /** The time zone the connection writes a TIMESTAMPTZ in, which a script may SET. Null when it cannot say. */
  private async timeZone(connection: DuckDBConnection): Promise<string | null> {
    try {
      const reader = await connection.runAndReadAll("VALUES (system.main.current_setting('TimeZone'))")
      const zone = reader.getRows()[0][0]
      return typeof zone === 'string' ? zone : null
    } catch {
      return null
    }
  }

  /**
   * Runs `query`, a query of the user's or one as long, that a cancel of `run` must stop. DuckDB forgets
   * an interrupt that comes before a query has begun, and a query begins only when one of the threads Node
   * runs such work on takes it up: that may be a while after it was asked for, seconds when other query
   * windows' queries keep those threads busy. So once the run is cancelled, whether before the query was
   * asked for or while it runs, its connection is interrupted again and again until the query has ended.
   * Nothing else is asked of the connection meanwhile, and an interrupt that comes after the query has
   * ended is forgotten as the next one begins. A query whose result is streamed may be handed over as soon
   * as it has begun, with the rest of it to run as its rows are read: `run` sees to that one as it closes it.
   */
  private async stoppable<T>(run: ActiveRun, connection: DuckDBConnection, query: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setInterval> | undefined
    const stop = (): void => {
      connection.interrupt()
      timer ??= setInterval(() => connection.interrupt(), INTERRUPT_AGAIN_MS)
    }
    run.stop = stop
    try {
      const running = query()
      if (run.cancelled) stop()
      return await running
    } finally {
      run.stop = undefined
      clearInterval(timer)
    }
  }

  /**
   * The tab's connection. A new one starts in `database`; if that is not
   * attached this throws and the tab stays without a connection, so that a
   * script never runs in a database other than the one its window shows. So it
   * does when `file`, the file that the window knows `database` by, or null for
   * none, is not the one attached under the name now: undefined when the window
   * does not know. `saving` is for a save as Parquet.
   */
  private async connectionFor(tabId: string, database?: string, file?: string | null, saving = false): Promise<DuckDBConnection> {
    const existing = this.tabs.get(tabId)
    if (existing) return existing.connection
    const asked = database || this.database
    const connection = await this.instance.connect()
    try {
      await countProgress(connection)
      // A new connection starts in the home database, but in another one where a script has detached that.
      const start = await this.currentDatabase(connection)
      if (!start || !sameName(start, asked)) {
        await this.switchTo(connection, asked).catch(() => {
          throw notAttached(asked, saving)
        })
      }
      if (file !== undefined) {
        const path = (await this.currentEntry(connection))?.identity.path ?? null
        // As in `sameDatabase`: the file system is asked only where the texts differ.
        const same = path === file || (path !== null && file !== null && samePath(path, file))
        if (!same) throw replacedMeanwhile(asked, saving)
      }
    } catch (error) {
      connection.closeSync()
      throw error
    }
    this.tabs.set(tabId, { connection, stranded: false, strandedPath: '', variables: new Set() })
    await this.syncDatabase(tabId, connection)
    return connection
  }

  /**
   * Makes `database` the connection's current database, in that database's
   * default schema. Throws, with the connection where it was, when it cannot.
   *
   * `USE name` alone will not do: DuckDB takes the name for a schema of the
   * current database before it takes it for a database, and the script would
   * then run somewhere other than where its window says.
   *
   * A statement that fails inside an open transaction makes DuckDB abort it,
   * and a COMMIT after that throws its changes away. So what is attached is
   * read first, with a query that fails only where the transaction has failed
   * already, and only a USE that will go through is sent.
   */
  private switchTo(connection: DuckDBConnection, database: string): Promise<void> {
    // Unprofiled: what is asked here, and the USE, would each have a profile written in a file of the user's
    // under profiling_coverage = 'all', and a window is moved between runs, from the dropdown.
    return this.profiling.unprofiled(connection, () => this.switchToNow(connection, database))
  }

  /** What `switchTo` does, with the user's own profiling as it is. */
  private async switchToNow(connection: DuckDBConnection, database: string): Promise<void> {
    const where = async (): Promise<[string, string]> => {
      const reader = await connection.runAndReadAll('VALUES (system.main.current_database(), system.main.current_schema())')
      const [current, schema] = reader.getRows()[0]
      return [String(current), String(schema)]
    }
    // DuckDB's own function, named in full, and the names compared here: see `context`. DuckDB lists
    // the databases attached now, whatever transaction the connection is in, and a stranded connection
    // can read them too. One in a failed transaction cannot, and has nothing left to lose.
    const listed = await connection.runAndReadAll('SELECT database_name, type FROM system.main.duckdb_databases()').then(
      (reader) => reader.getRows().map(([name, type]) => ({ name: String(name), type: String(type) })),
      () => undefined
    )
    const entry = listed && byName(listed, (attached) => attached.name, database)
    // The name alone must not be tried for a database that is not there: it may be a
    // schema of the current database, and going there would replace the search path.
    if (listed && !entry) throw notAttached(database)
    // With the schema named too, the first name can only be a database. Every DuckDB file has a main,
    // which cannot be dropped. A database of another kind, as an attached Postgres one, may have none:
    // there it is tried only where a USE that fails costs nothing, outside a transaction.
    const main = !entry || entry.type.toLowerCase() === 'duckdb' || !(await this.inTransaction(connection))
    let used = false
    if (main) {
      used = await connection.run(`USE ${ident(database)}.main`).then(
        () => true,
        () => false
      )
    }
    let before: [string, string] | undefined
    if (!used) {
      // The name alone is all that reaches the default schema of a database without a main.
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
   * in the home database, and nothing may run there under another name. Throws as well, once, when the tab could not
   * have the search path it had, and so its schema: the script would find and change other tables than it did
   * before, and the user is told of that before it does and not after. The next run then goes ahead, in the main
   * schema. `saving` is for a save as Parquet, which leaves this to be said by the next run.
   */
  private async rejoin(tabId: string, connection: DuckDBConnection, saving = false): Promise<void> {
    const tab = this.tabs.get(tabId)
    if (!tab?.stranded) return
    const database = this.databaseOf(tabId)
    // Another database may have been opened under its name meanwhile, from a file of the same name in another
    // folder say. The connection is not taken there: it stays at home, and the tab stranded, until its window
    // picks a database. Where it cannot be told, the switch below fails as well.
    const recorded = tab.identity
    const now = await this.listedDatabases(connection).then(
      (listed) => byName(listed.databases, (entry) => entry.name, database),
      () => undefined
    )
    if (recorded && now && !sameDatabase(recorded, now.identity)) throw replacedMeanwhile(database, saving)
    await this.switchTo(connection, database).catch(() => {
      throw notAttached(database, saving)
    })
    const path = tab.strandedPath
    const restored = await this.restorePath(connection, database, path)
    // A run cancelled by now says only that it was, so this too is left for the next one.
    tab.stranded = !restored && (saving || this.runs.get(tabId)?.cancelled === true)
    if (restored || saving) return
    throw new Error(
      `This query window is in the main schema of "${database}" now, so nothing was run: the search path it had there` +
        `${path === null ? '' : `, ${path},`} could not be set again. Choose a schema with USE, or run the script again to run it in the main schema.`
    )
  }

  /**
   * Gives a connection that has just gone back into `database` the search path it had there, and with that its schema.
   * False, with the connection in the database's main schema, where that cannot be. `searchPath` is as in
   * `Tab.strandedPath`.
   */
  private async restorePath(connection: DuckDBConnection, database: string, searchPath: string | null): Promise<boolean> {
    if (searchPath === null) return false
    // Nothing to set, as for one that was in the main schema, where the connection is now.
    if (searchPath === '' || searchPath === (await this.searchPath(connection))) return true
    // A SET that fails, as where the schema has been dropped, would have DuckDB abort an open transaction.
    if (await this.inTransaction(connection)) return false
    try {
      // The path is as DuckDB gave it, with the database in every entry; its first entry is the current schema.
      // Unprofiled, as is everything a tab is asked, for the reason `switchTo` gives.
      await this.profiling.unprofiled(connection, () => connection.run(`SET search_path = ${literal(searchPath)}`))
    } catch {
      return false
    }
    // A path DuckDB reads otherwise than it wrote it must not take the tab out of its database.
    const current = await this.currentDatabase(connection)
    if (typeof current === 'string' && sameName(current, database)) return true
    await this.switchTo(connection, database).catch(() => undefined)
    return false
  }

  /**
   * Throws, and nothing is to run, when the connection's database has been detached, or when the database
   * attached under its name now is another than the one the tab went into: DuckDB would run the window's
   * script there, under the name its window shows. Where the connection cannot say, as inside a failed
   * transaction, the script is left to run, and fails there unless it ends the transaction. `saving` is for a
   * save as Parquet.
   */
  private async requireSameDatabase(tabId: string, connection: DuckDBConnection, saving = false): Promise<void> {
    const entry = await this.currentEntry(connection)
    if (entry === null) throw notAttached(this.databaseOf(tabId), saving)
    if (entry === undefined || !sameName(entry.name, this.databaseOf(tabId))) return
    const recorded = this.tabs.get(tabId)?.identity
    if (recorded && !sameDatabase(recorded, entry.identity)) throw replacedMeanwhile(entry.name, saving)
  }

  /**
   * Whether the tab's connection is in the database the tab went into, and not in another attached under its
   * name since, as `requireSameDatabase` asks. False where the connection cannot say, or its database has been
   * detached.
   */
  private async stillThere(tabId: string, connection: DuckDBConnection): Promise<boolean> {
    const entry = await this.currentEntry(connection)
    if (!entry) return false
    // Under another name, it is recorded as the window's whatever is said here: see `syncDatabase`.
    if (!sameName(entry.name, this.databaseOf(tabId))) return true
    const recorded = this.tabs.get(tabId)?.identity
    return !recorded || sameDatabase(recorded, entry.identity)
  }

  private dropConnection(tabId: string): void {
    const tab = this.tabs.get(tabId)
    if (!tab) return
    this.tabs.delete(tabId)
    tab.connection.closeSync()
    this.profiling.drop(tab.connection)
  }

  private databaseOf(tabId: string): string {
    return this.tabs.get(tabId)?.database ?? this.database
  }

  /** The file of the database the tab went into, null for one without a file. Left out where that is not known. */
  private fileOf(tabId: string): { file?: string | null } {
    const identity = this.tabs.get(tabId)?.identity
    return identity ? { file: identity.path } : {}
  }

  private placeIn(tabId: string, tab: Tab): WindowPlace {
    const temporary = this.temporaryTables.of(tab.connection)
    return {
      database: this.databaseOf(tabId),
      ...this.fileOf(tabId),
      ...schemaBesidesMain(tab.schema),
      ...(temporary.length > 0 ? { temporary } : {}),
      ...(tab.variables.size > 0 ? { variables: true } : {})
    }
  }

  /** The database and the schema of a query window as last seen, for after a switch of its database; undefined without a connection. */
  schemaOf(tabId: string): Pick<WindowPlace, 'database' | 'schema'> | undefined {
    const tab = this.tabs.get(tabId)
    return tab && { database: this.databaseOf(tabId), ...schemaBesidesMain(tab.schema) }
  }

  /**
   * Where a run leaves its tab, for the end of the run: see `WindowPlace`. A tab
   * without a connection, which is refused one where its database is gone or is another one now, is still
   * where its window has it. The file that has the name now is not said then: the window would take it for
   * its own, and the next run would go there.
   */
  private placeOf(request: RunRequest): WindowPlace {
    const { tabId, database, file } = request
    const tab = this.tabs.get(tabId)
    if (tab) return this.placeIn(tabId, tab)
    return { database: database ?? this.database, ...(file === undefined ? {} : { file }) }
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
    const entry = await this.currentEntry(connection)
    return entry && entry.name
  }

  /** As `currentDatabase`, with the identity of that database and the connection's current schema. */
  private async currentEntry(
    connection: DuckDBConnection
  ): Promise<{ name: string; identity: DatabaseIdentity; schema: string } | null | undefined> {
    try {
      const listed = await this.listedDatabases(connection)
      // current_database() echoes whatever spelling USE was given; report the attached name instead.
      const entry = byName(listed.databases, ({ name }) => name, listed.current)
      return entry ? { ...entry, schema: listed.schema } : null
    } catch {
      return undefined
    }
  }

  /**
   * The databases attached now, each with its identity, and the connection's current database and schema as
   * current_database() and current_schema() give them. Throws where the connection cannot say, as in a failed transaction.
   */
  private listedDatabases(
    connection: DuckDBConnection
  ): Promise<{ current: string; schema: string; databases: { name: string; identity: DatabaseIdentity }[] }> {
    return this.profiling.unprofiled(connection, async () => {
      // A connection still names a database that has been detached, so the attached ones are read with it.
      // Nothing but the three functions, named in full: anything else, an operator included, is looked up
      // along the search path, and fails when that names a detached database, be it the current one or not.
      const reader = await connection.runAndReadAll(
        'SELECT system.main.current_database(), system.main.current_schema(), database_name, database_oid, path, type FROM system.main.duckdb_databases()'
      )
      const rows = reader.getRowsJson() as Json[][]
      return {
        current: String(rows[0][0]),
        schema: String(rows[0][1]),
        databases: rows.map(([, , name, oid, path, type]) => ({ name: String(name), identity: identityOf(oid, path, type) }))
      }
    })
  }

  /**
   * Records the connection's current database and schema, if they can be told, and returns the recorded database. The database
   * a name stands for is noted as the tab goes into it, and also where `entered` says the tab chose it, or an
   * ATTACH OR REPLACE of its own that has just run may have put another under that name; not otherwise. A run that
   * ends where it began, or a statement that does not move the window, must not make another database
   * attached under the name meanwhile the window's own.
   */
  private async syncDatabase(tabId: string, connection: DuckDBConnection, entered = false): Promise<string> {
    const tab = this.tabs.get(tabId)
    // A stranded tab's connection is at home, but its window is not, and nothing has run there.
    if (!tab || tab.stranded) return this.databaseOf(tabId)
    const entry = await this.currentEntry(connection)
    if (entry) {
      if (entered || tab.database === undefined || !sameName(tab.database, entry.name) || !tab.identity) tab.identity = entry.identity
      tab.database = entry.name
      tab.schema = entry.schema
    }
    return this.databaseOf(tabId)
  }

  /**
   * Whether the connection is inside BEGIN ... COMMIT. Outside one, every
   * statement gets a transaction id of its own. Starts and ends nothing.
   */
  private async inTransaction(connection: DuckDBConnection): Promise<boolean> {
    try {
      // Named in full, so that it is found whatever the search path; and as VALUES, which is not profiled
      // under the default coverage. Unprofiled for 'all': this is asked between runs too.
      const id = async (): Promise<string> =>
        String((await connection.runAndReadAll('VALUES (system.main.txid_current())')).getRows()[0][0])
      return await this.profiling.unprofiled(connection, async () => (await id()) === (await id()))
    } catch {
      // A failed transaction refuses everything until it is rolled back.
      return true
    }
  }

  /**
   * Whether the connection is inside a transaction that has failed, which DuckDB
   * ends with a rollback whether it is told to commit or to roll back. Starts and
   * ends nothing, and asks nothing that could fail inside a healthy one.
   */
  private async failedTransaction(connection: DuckDBConnection): Promise<boolean> {
    try {
      // Unprofiled, for the reason `inTransaction` gives.
      await this.profiling.unprofiled(connection, () => connection.runAndReadAll('VALUES (system.main.txid_current())'))
      return false
    } catch (error) {
      // Told by DuckDB's wording, and not by the failure alone: a cancel that interrupts this fails it too.
      return ABORTED.test(errorText(error))
    }
  }

  /**
   * Throws unless it is safe to close a database's file: a running script may
   * be using it, and an open transaction keeps the file open inside DuckDB
   * even after DETACH, so that it could not be opened again. Which files a transaction has touched is
   * not known, so one is in the way whatever database its window is in. All that are in the way are told of.
   */
  private async requireQuiet(name: string): Promise<void> {
    // A tab being asked whether it is in a transaction is not running anything, and is done in a moment.
    await this.holdTabs()
    if (this.runs.size > 0) {
      throw new Error(`A query is running. Cancel it or wait for it to finish before closing "${name}".`)
    }
    const inOne: string[] = []
    for (const [tabId, tab] of this.tabs) {
      const { connection } = tab
      // A tab whose database a script detached answers nothing, which would look
      // like a failed transaction. Its connection is sent home to be asked, but its
      // window is not told, so the tab stays marked as stranded and runs nothing there.
      if ((await this.currentDatabase(connection)) === null) {
        // Its search path can still be asked for, but not once it is home. One that was stranded before has it already.
        const strandedPath = tab.stranded ? tab.strandedPath : await this.searchPath(connection)
        await this.switchTo(connection, this.database).then(
          () => Object.assign(tab, { stranded: true, strandedPath }),
          () => undefined
        )
      }
      if (await this.inTransaction(connection)) inOne.push(tabId)
    }
    if (inOne.length > 0) throw inTransactions(name, inOne)
  }

  /**
   * Waits until no tab, or only `tabId` when given, is being asked whether it
   * is in a transaction. Such a probe waits for nothing once it has started.
   */
  private async afterProbes(tabId?: string): Promise<void> {
    const probes = (): ActiveRun[] =>
      [...this.runs].flatMap(([tab, run]) => (run.probe && (tabId === undefined || tab === tabId) ? [run] : []))
    for (let pending = probes(); pending.length > 0; pending = probes()) {
      await Promise.all(pending.map((run) => run.finished))
    }
  }

  /**
   * For the admin task under way, before it goes through the tabs' connections: no tab starts being
   * asked whether it is in a transaction from now until the task is over, and those that are being
   * asked, all of them or only `tabId`'s, are let finish. The hold is taken before the wait, so that
   * no probe can start between the two.
   */
  private async holdTabs(tabId?: string): Promise<void> {
    if (!this.tabsHeld) {
      let release = (): void => undefined
      const released = new Promise<void>((resolve) => (release = resolve))
      this.tabsHeld = { released, release }
    }
    await this.afterProbes(tabId)
  }

  /** Runs attach, detach and USE one at a time, on the utility connection. */
  private admin<T>(task: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
    this.adminTasks++
    const next = this.adminQueue
      .then(() => this.utility(task))
      .finally(() => {
        this.adminTasks--
        this.tabsHeld?.release()
        this.tabsHeld = undefined
        // Each of them runs alone, so between two nothing is asking a tab's connection anything, but
        // for a tab being asked about its transaction, which `closeNow` leaves to finish first.
        // Dropped now and not after the last: the next one would take a closed window's open
        // transaction for a reason to refuse, and nobody can end that transaction any more.
        for (const tabId of this.closing) this.closeNow(tabId)
        this.closing.clear()
      })
    this.adminQueue = next.catch(() => undefined)
    return next
  }

  private attachedDatabases(connection: DuckDBConnection): Promise<AttachedDatabase[]> {
    return attachedDatabases(connection, this.unlistedOptions)
  }

  /**
   * Switches every tab that is on `name` to the home database and returns
   * them, each with the search path it had, for `moveTabsBack`.
   */
  private async moveTabsOff(name: string): Promise<MovedTab[]> {
    const moved: MovedTab[] = []
    for (const [tabId, { connection, database, schema, identity, stranded, strandedPath }] of [...this.tabs]) {
      if (database === undefined || !sameName(database, name)) continue
      // A stranded tab's connection has another path than the tab is to have again.
      const searchPath = stranded ? strandedPath : await this.searchPath(connection)
      moved.push({ tabId, searchPath, schema, ...(identity ? { identity } : {}) })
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
   * the database's main schema, and stays stranded, so that its next run says so.
   */
  private async moveTabsBack(moved: MovedTab[], database: string): Promise<void> {
    await this.moveTabsTo(
      moved.map((tab) => tab.tabId),
      database
    )
    // Back in the database they were in, or stranded where it could not be opened: in both, the one they knew.
    for (const { tabId, identity } of moved) {
      const tab = this.tabs.get(tabId)
      if (identity && tab) tab.identity = identity
    }
    for (const { tabId, searchPath, schema } of moved) {
      const tab = this.tabs.get(tabId)
      if (!tab) continue
      // Also of one whose path cannot be put back: its next run is refused, and says that it is in main from then on.
      tab.schema = schema
      tab.strandedPath = searchPath
      tab.stranded ||= !(await this.restorePath(tab.connection, database, searchPath))
    }
  }

  /** Has the tabs `moveTabsOff` moved be in `database` still, which has been detached since: see `Tab.stranded`. */
  private strand(moved: MovedTab[], database: string): void {
    for (const { tabId, identity, searchPath, schema } of moved) {
      const tab = this.tabs.get(tabId)
      if (tab) Object.assign(tab, { database, schema, identity, stranded: true, strandedPath: searchPath })
    }
  }

  /**
   * Takes a detached database out of the search path of every tab that still
   * names it there: DuckDB looks every name along the whole path, and fails
   * for one that is gone. The connections that were in it have been moved already;
   * the first entry of a path is the schema the tab is in, so one is left. A stranded tab
   * is to have its path again, without what was detached meanwhile: a file opened under that name
   * since may be another. Its own database stays in the path, as it is waited for.
   */
  private async dropFromSearchPaths(name: string): Promise<void> {
    for (const [tabId, tab] of this.tabs) {
      const { connection, stranded } = tab
      if (stranded && sameName(this.databaseOf(tabId), name)) continue
      const path = stranded ? tab.strandedPath : await this.searchPath(connection)
      if (!path) continue
      const entries = searchPathEntries(path)
      const kept = entries.filter((entry) => entry.database === undefined || !sameName(entry.database, name))
      if (kept.length === entries.length) continue
      const left = kept.map((entry) => entry.text).join(',')
      if (stranded) {
        tab.strandedPath = left
        continue
      }
      const reset = left !== '' ? `SET search_path = ${literal(left)}` : 'RESET search_path'
      await this.profiling.unprofiled(connection, () => connection.run(reset)).catch(() => undefined)
    }
  }

  /**
   * The connection's search path as DuckDB writes it, which is empty for one that was never set; null when it
   * cannot say. Unprofiled: it is asked of every window as a database is detached, between the user's runs.
   */
  private async searchPath(connection: DuckDBConnection): Promise<string | null> {
    try {
      const reader = await this.profiling.unprofiled(connection, () =>
        connection.runAndReadAll(`VALUES (system.main.current_setting('search_path'))`)
      )
      const path = reader.getRows()[0][0]
      return typeof path === 'string' ? path : null
    } catch {
      return null
    }
  }

  private async moveTabsTo(tabs: string[], database: string): Promise<void> {
    for (const tabId of tabs) {
      const tab = this.tabs.get(tabId)
      if (!tab) continue
      try {
        await this.switchTo(tab.connection, database)
        tab.stranded = false
        await this.syncDatabase(tabId, tab.connection)
      } catch {
        // The window shows `database`, or is about to, and the connection could not follow it there.
        // The database the tab knew is not this one, which is noted once the tab gets there. Kept, it would
        // tell a window put home by a detach, on its next run, that its home database had been replaced.
        // `moveTabsBack` gives a tab put back in the database it was in the one it knew there.
        tab.database = database
        tab.schema = undefined
        tab.identity = undefined
        tab.stranded = true
        tab.strandedPath = ''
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
}
