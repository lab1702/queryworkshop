/**
 * Entry point of the engine: an Electron utility process that owns the DuckDB
 * instance. The main process hands it a message port per renderer connection;
 * requests and results then flow directly between renderer and engine.
 */
import type { MessagePortMain } from 'electron'
import { engineCloseRisks } from '../shared/closing'
import {
  ENGINE_CLOSE_RISKS,
  ENGINE_CLOSE_RISKS_ANSWER,
  ENGINE_INVALIDATED,
  ENGINE_SHUTDOWN,
  ENGINE_SHUTDOWN_DONE,
  ENGINE_SHUTDOWN_PROGRESS,
  RESULT_MEMORY_VARIABLE
} from '../shared/protocol'
import type { EngineEvent, EngineRequest, RunEvent } from '../shared/protocol'
import { errorText } from '../shared/text'
import { settledWithin } from '../shared/waits'
import type { Asking } from './catalog'
import { openTransaction, shutDown } from './closing'
import { logFailure, takeLogMark, transactionsInTheWay, wasUntouched } from './errors'
import type { FilesRead } from './filesRead'
import { EngineSession } from './session'
import { touchedBy } from './touched'
import { mayInvalidate } from './walCheck'

// Before anything is run that could read it.
takeLogMark()

let port: MessagePortMain | null = null
let lastCatalog = ''

/** Set by a test: see RESULT_MEMORY_VARIABLE. */
const resultMemory = Number(process.env[RESULT_MEMORY_VARIABLE])

const sessionReady = EngineSession.open(':memory:', resultMemory > 0 ? { resultMemory } : {})
/** The session once it is open, for what is answered without waiting for that. */
let openSession: EngineSession | null = null
// A failure is reported to the renderer when it connects; here it is only kept handled.
sessionReady.then(
  (session) => (openSession = session),
  () => undefined
)

function openFailure(error: unknown): string {
  return `Could not open the database: ${errorText(error)}`
}

function post(event: EngineEvent): void {
  port?.postMessage(event)
}

/** How long the page is waited for to have heard why the engine ends. One that is stuck itself does not keep it. */
const ENDING_WAIT_MS = 2000
/** Set once DuckDB has given up on its databases: see `endIfInvalidated`. Nothing that is asked is begun then. */
let ending = false
let endingHeard = (): void => undefined

/**
 * Has this process ended where `error` is, or follows on, one that made DuckDB give up on all its databases, as opening a
 * file with a .wal file that does not fit it can: every statement of every query window is then refused until DuckDB is
 * started again, and what was only in memory is gone. The page is let hear what it was told before that, and then the
 * main process ends this one and tells the page. Resolves to whether that is so.
 */
async function endIfInvalidated(session: EngineSession, error: string): Promise<boolean> {
  if (ending) return true
  if (shuttingDown || !mayInvalidate(error) || !(await session.isInvalidated())) return false
  // Asked for more than one window at a time, and answered for the other meanwhile.
  if (ending) return true
  ending = true
  logFailure('DuckDB cannot go on', error)
  if (port) {
    const heard = new Promise<void>((resolve) => (endingHeard = resolve))
    post({ type: 'ending' })
    await settledWithin([heard], ENDING_WAIT_MS)
  }
  process.parentPort.postMessage({ type: ENGINE_INVALIDATED })
  return true
}

/**
 * Sends what is in the databases, if it has changed or `force` says so. `asking` is as for `catalog` of the
 * session. Where nothing can be read, the page is told so, as the one it has may be out of date, and this rejects.
 */
async function sendCatalog(session: EngineSession, force: boolean, asking: Asking = false): Promise<void> {
  try {
    const catalog = await session.catalog(asking)
    const serialized = JSON.stringify(catalog)
    if (!force && serialized === lastCatalog) return
    lastCatalog = serialized
    post({ type: 'catalog', catalog })
  } catch (error) {
    // The next one is sent whatever is in it: that tells the page it can be read again.
    lastCatalog = ''
    logFailure('Catalog refresh failed', error)
    if (!(await endIfInvalidated(session, errorText(error)))) post({ type: 'catalogFailed', text: errorText(error) })
    throw error
  }
}

/** The readings of the catalog under way that nobody waits for, which closing waits for a moment: see `answerQuickly`. */
const reading = new Set<Promise<void>>()

/** As `sendCatalog`, for when nobody waits for an answer. */
async function pushCatalog(session: EngineSession, force: boolean, asking: Asking = false): Promise<void> {
  const read = sendCatalog(session, force, asking).catch(() => undefined)
  reading.add(read)
  await read
  reading.delete(read)
}

let lastVocabulary = ''

/** Sends DuckDB's keywords and functions if they changed: a script may load an extension. */
async function pushVocabulary(session: EngineSession, force: boolean): Promise<void> {
  try {
    const vocabulary = await session.vocabulary()
    const serialized = JSON.stringify(vocabulary)
    if (!force && serialized === lastVocabulary) return
    lastVocabulary = serialized
    post({ type: 'vocabulary', ...vocabulary })
  } catch (error) {
    // The editor then suggests names from the catalog only.
    logFailure('Could not read keywords and functions', error)
  }
}

/** Tells the page the columns of the files a run has read, for the editor to suggest in that query window. */
async function pushFileColumns(session: EngineSession, tabId: string, read: FilesRead[]): Promise<void> {
  try {
    const files = await session.learnFiles(read)
    if (Object.keys(files).length > 0) post({ type: 'fileColumns', tabId, files })
  } catch (error) {
    // The editor then suggests no columns of them.
    logFailure('Could not read the columns of files', error)
  }
}

/**
 * Tells the page that has just connected on `to` which database each query window's connection
 * is in, and which query windows are inside a transaction. A page that was reloaded comes back
 * with the windows it had, whose connections are still here, in the database a script left them
 * in and with what they left open: it must show the one, and ask before closing loses the other.
 * `unwinding` is the work that was under way for the page before it: a run of its that was
 * cancelled is over only once it has let go, and until then its window cannot be asked.
 *
 * Which windows are inside a transaction is said also when none are: until the page has heard
 * it, it leaves the question of what closing would lose to the engine, which knows.
 */
async function pushTransactions(session: EngineSession, to: MessagePortMain, unwinding: Promise<void>[], before: number): Promise<void> {
  try {
    await Promise.allSettled(unwinding)
    const databases = session.tabDatabaseList()
    if (port === to && databases.length > 0) post({ type: 'tabDatabases', databases })
    // The new page's own runs are not waited for: each says at its end whether its window is in one.
    const tabIds = await session.tabsInTransaction(before)
    const failed = tabIds.filter((tabId) => session.transactionFailed(tabId))
    if (port === to) post({ type: 'transactions', tabIds, ...(failed.length > 0 ? { failed } : {}) })
  } catch (error) {
    // Left unanswered, this would never count as finished, and closing would wait on it for good.
    logFailure('Could not tell which query windows are inside a transaction', error)
    // Every window kept from before is said to be in one: better asked about needlessly than
    // rolled back without a word.
    try {
      if (port === to) post({ type: 'transactions', tabIds: session.tabDatabaseList().map(({ tabId }) => tabId) })
    } catch {
      // The page goes on asking the engine, which answers for itself.
    }
  }
}

/** Runs a task and answers the request with its result or its error. */
async function reply(session: EngineSession, requestId: string, task: () => Promise<unknown>, refresh = false): Promise<void> {
  try {
    const value = await task()
    // The tree should already show the change by the time the reply arrives.
    if (refresh) await pushCatalog(session, false)
    post({ type: 'reply', requestId, ok: true, value: value ?? null })
  } catch (error) {
    // All that is waited for is told of the end of the engine then.
    if (await endIfInvalidated(session, errorText(error))) return
    if (refresh) await pushCatalog(session, false)
    // Said where the engine knows it, so that the page does not take a database that was gone before the
    // request, as one detached ahead of a reopen, for one that the request closed and could not open again.
    const untouched = wasUntouched(error) ? { untouched: true as const } : {}
    const transactions = transactionsInTheWay(error)
    post({ type: 'reply', requestId, ok: false, error: errorText(error), ...untouched, ...(transactions ? { transactions } : {}) })
  }
}

/** Tells the page which schema a query window is in. */
function postSchema(session: EngineSession, tabId: string): void {
  const place = session.schemaOf(tabId)
  if (place) post({ type: 'tabSchema', tabId, ...place })
}

async function handle(request: EngineRequest): Promise<void> {
  if (request.type === 'endingHeard') endingHeard()
  if (ending || request.type === 'endingHeard') return
  let session: EngineSession
  try {
    session = await sessionReady
  } catch (error) {
    // The database never opened. A run must still be answered, or its tab waits forever.
    if (request.type === 'run') {
      const scope = { tabId: request.tabId, runId: request.runId }
      post({ ...scope, type: 'message', severity: 'error', text: openFailure(error) })
      post({ ...scope, type: 'runEnd', status: 'error', elapsedMs: 0, database: request.database ?? 'memory' })
    } else if (request.type === 'format') {
      post({ type: 'formatted', requestId: request.requestId, sql: request.sql, problems: [{ text: openFailure(error) }] })
    } else if ('requestId' in request) {
      post({ type: 'reply', requestId: request.requestId, ok: false, error: openFailure(error) })
    }
    return
  }
  switch (request.type) {
    case 'run': {
      // The end of the run is held back until it is known whether it left a transaction open.
      let end: Extract<RunEvent, { type: 'runEnd' }> | undefined
      const stopRunning = noteRunning(request.tabId)
      /** The last error of the run. */
      let failure = ''
      const trace = await session
        .run(request, (event) => {
          if (event.type === 'message' && event.severity === 'error') failure = event.text
          if (event.type === 'runEnd') end = event
          else post(event)
        })
        .finally(stopRunning)
      // Asking gives the tab no connection: one that was closed meanwhile, or refused its database, stays without.
      if (end) {
        const transaction = await openTransaction(session, request.tabId)
        post({ ...end, transaction, ...(transaction && session.transactionFailed(request.tabId) ? { transactionFailed: true } : {}) })
      }
      if (await endIfInvalidated(session, failure)) break
      // A database left alone for having failed is asked again once a statement that read it has run to its
      // end, or failed with an error that shows DuckDB read it: the lock has been let go of, and the tree should
      // show what the user has just done in it.
      await pushCatalog(session, false, { touched: touchedBy(trace) })
      track(pushVocabulary(session, false))
      if (trace.files && !shuttingDown) track(pushFileColumns(session, request.tabId, trace.files))
      break
    }
    case 'cancel':
      session.cancel(request.tabId, request.runId)
      break
    case 'closeTab':
      session.closeTab(request.tabId)
      break
    case 'resultsHeld':
      session.noteHeld(request.tabs)
      break
    case 'format': {
      const unchanged = { type: 'formatted' as const, requestId: request.requestId, sql: request.sql }
      try {
        post({ ...unchanged, ...(await session.format(request.sql, request.pieces)) })
      } catch (error) {
        post({ ...unchanged, problems: [{ text: errorText(error) }] })
      }
      break
    }
    case 'attach':
      await openingOrClosing(reply(session, request.requestId, () => session.attach(request), true))
      break
    case 'detach':
      await openingOrClosing(reply(session, request.requestId, () => session.detach(request.name, request.discard), true))
      break
    case 'setReadOnly':
      await openingOrClosing(reply(session, request.requestId, () => session.setReadOnly(request.name, request.readOnly), true))
      break
    case 'useDatabase':
      await reply(session, request.requestId, () => session.useDatabase(request.tabId, request.database))
      postSchema(session, request.tabId)
      break
    case 'exportParquet': {
      // Counted as a run is: a save goes on after its page has crashed, and closing would lose the file.
      const stopExporting = noteExporting(request.tabId)
      try {
        await reply(session, request.requestId, () => session.exportParquet(request, post))
      } finally {
        stopExporting()
      }
      break
    }
    case 'script':
      await reply(session, request.requestId, () => session.script(request))
      break
    case 'scriptMacro':
      await reply(session, request.requestId, () => session.scriptMacro(request))
      break
    case 'scriptPart':
      await reply(session, request.requestId, () => session.scriptPart(request))
      break
    case 'copyTriggers':
      await openingOrClosing(reply(session, request.requestId, () => session.copyTriggers(request.from, request.to), true))
      break
    case 'skippedRows':
      await reply(session, request.requestId, () => session.skippedRows(request.path))
      break
    case 'fileReading':
      await reply(session, request.requestId, () => session.fileReading(request))
      break
    case 'fileKeeping':
      await reply(session, request.requestId, () => session.fileKeeping(request.path))
      break
    case 'filePreview':
      await reply(session, request.requestId, () => session.filePreview(request.path))
      break
    case 'isBlank':
      await reply(session, request.requestId, () => session.isBlank(request.path))
      break
    case 'refreshCatalog':
      await reply(session, request.requestId, () => sendCatalog(session, true, true))
      break
  }
}

/**
 * The query windows with a run under way, and how many each has. Kept for the main
 * process, which asks when the page cannot say what closing would lose: a run goes
 * on after its page has crashed, until a new page connects.
 */
const runningTabs = new Map<string, number>()
/** The query windows whose results are being saved as Parquet, kept for the same question. */
const exportingTabs = new Map<string, number>()

/** Counts one more piece of work for a query window, and returns what counts it done. */
function noteBusy(tabs: Map<string, number>, tabId: string): () => void {
  tabs.set(tabId, (tabs.get(tabId) ?? 0) + 1)
  return () => {
    const left = (tabs.get(tabId) ?? 1) - 1
    if (left > 0) tabs.set(tabId, left)
    else tabs.delete(tabId)
  }
}

const noteRunning = (tabId: string): (() => void) => noteBusy(runningTabs, tabId)
const noteExporting = (tabId: string): (() => void) => noteBusy(exportingTabs, tabId)

/**
 * How many database files are being opened or closed, by an attach, a detach or a reopen. DuckDB
 * cannot be stopped in one, and quitting waits for it, which is asked about first: opening a file
 * whose .wal file is large takes as long as reading all of it.
 */
let databaseWork = 0

async function openingOrClosing(work: Promise<void>): Promise<void> {
  databaseWork++
  try {
    await work
  } finally {
    databaseWork--
  }
}

/**
 * Answers the main process's question of what closing would lose. Always answered,
 * so that the user is not told the app is not responding when it is only that the
 * database never opened: then there is nothing to lose.
 */
async function answerCloseRisks(id: unknown): Promise<void> {
  let risks = { running: 0, exporting: 0, transactions: 0 }
  try {
    const session = await sessionReady
    const tabIds = session.tabDatabaseList().map(({ tabId }) => tabId)
    risks = await engineCloseRisks(
      tabIds,
      new Set(runningTabs.keys()),
      (tabId) => openTransaction(session, tabId),
      new Set(exportingTabs.keys())
    )
  } catch {
    // The database never opened: nothing is open in it.
  }
  const { running, exporting, transactions } = risks
  process.parentPort.postMessage({ type: ENGINE_CLOSE_RISKS_ANSWER, id, running, exporting, transactions })
}

/** How long the quick question waits for the catalog. Less than it is waited for itself: see CLOSE_ANSWER_MS. */
const CATALOG_WAIT_MS = 1000

/**
 * Answers the main process's quick question, which it asks every time the app is to close:
 * with what is known without asking any query window anything. The database files being opened
 * or closed are told only here, and so are the tables of the databases in memory. A table made just
 * now is in the catalog only once that has been read, which is waited for, but not for long: a
 * locked database can hold it up.
 */
async function answerQuickly(id: unknown): Promise<void> {
  if (reading.size > 0) await settledWithin([...reading], CATALOG_WAIT_MS)
  process.parentPort.postMessage({
    type: ENGINE_CLOSE_RISKS_ANSWER,
    id,
    running: runningTabs.size,
    exporting: exportingTabs.size,
    transactions: 0,
    databases: databaseWork,
    memoryTables: openSession?.memoryTables() ?? []
  })
}

/** Requests that are being worked on. Shutting down waits for them to let go of their connections. */
const working = new Set<Promise<void>>()
let shuttingDown = false

function track(work: Promise<void>): void {
  working.add(work)
  void work.then(() => working.delete(work))
}

/**
 * Closes every database, so that what was committed is in the files themselves
 * and not only in their .wal files, then tells the main process and ends.
 */
async function shutdown(): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  // Nothing more is taken from the page, and nothing more is said to it.
  port?.close()
  port = null
  // Each step it takes, and every second while a database file is being written, opened or closed, gives it
  // more time before the main process kills it.
  const progress = (): void => process.parentPort.postMessage({ type: ENGINE_SHUTDOWN_PROGRESS })
  try {
    await shutDown(await sessionReady, working, progress, () => databaseWork > 0)
  } catch (error) {
    // The database never opened, or would not close. There is nothing more to do about it here.
    logFailure('Engine shutdown failed', error)
  }
  process.parentPort.postMessage({ type: ENGINE_SHUTDOWN_DONE })
  // Not at once: the answer must be on its way first.
  setTimeout(() => process.exit(0), 50)
}

process.parentPort.on('message', (message) => {
  const data = message.data as { type?: unknown; id?: unknown; quick?: unknown } | null
  if (data?.type === ENGINE_SHUTDOWN) {
    void shutdown()
    return
  }
  if (data?.type === ENGINE_CLOSE_RISKS) {
    // Not once shutting down: the main process has decided to close by then, and no longer asks.
    if (shuttingDown) return
    if (data.quick === true) void answerQuickly(data.id)
    else void answerCloseRisks(data.id)
    return
  }
  const [newPort] = message.ports
  if (!newPort || shuttingDown) return

  // A new port means the renderer (re)connected; the old one is dead, and so
  // is every run it started: the new page knows nothing about them. The tabs'
  // connections stay, with any transaction left open in them, which the new
  // page is told of below.
  void sessionReady
    .then((session) => {
      session.cancelAll()
      // The results went with the page that showed them. One that still has some says so.
      session.noteHeld({})
    })
    .catch(() => undefined)
  const unwinding = [...working]
  port?.close()
  port = newPort
  newPort.on('message', (event) => {
    if (shuttingDown) return
    track(
      handle(event.data as EngineRequest).catch((error) => {
        logFailure('Engine request failed', error)
      })
    )
  })
  newPort.start()

  sessionReady.then(
    (session) => {
      if (port !== newPort) return
      post({ type: 'ready', duckdbVersion: session.duckdbVersion, database: session.database })
      track(pushCatalog(session, true))
      track(pushVocabulary(session, true))
      // Before anything the new page asks for: its requests are handled once the session is ready, after this.
      track(pushTransactions(session, newPort, unwinding, session.askedSoFar()))
    },
    (error) => {
      if (port !== newPort) return
      post({ type: 'fatal', text: openFailure(error) })
    }
  )
})
