import { closeWarnings } from '../../shared/closing'
import type { CloseRisks } from '../../shared/closing'
import { editorText, fileName } from '../../shared/files'
import { sameName } from '../../shared/names'
import type {
  CatalogDatabase,
  CellValue,
  ColumnInfo,
  EngineEvent,
  FileStamp,
  QueryPlan,
  ResultSource,
  ScriptPlace,
  TextEncoding,
  TextFile,
  Vocabulary
} from '../../shared/protocol'

export interface ResultSet {
  /** Key of this result's rows in `rowStore`. */
  key: string
  resultId: number
  columns: ColumnInfo[]
  rowCount: number
  done: boolean
  truncated: boolean
  /**
   * Set when the result ended before its last row: its query was cancelled or failed while
   * rows were arriving, or the engine stopped and the rest never came.
   */
  partial?: boolean
  /** The query the result is of, when it can be run again to save all of the result. */
  source?: ResultSource
}

export interface LogMessage {
  severity: 'info' | 'error'
  text: string
  /** Where in the script an error is, which the text then names after a "LINE". */
  place?: ScriptPlace
}

/** Which of the tabs under the editor is showing. */
export type ResultPane = 'results' | 'messages' | 'plan'

export type TabStatus = 'idle' | 'running' | 'ok' | 'error' | 'cancelled'

/** The script file a query window was opened from or saved to. */
export interface TabFile {
  path: string
  encoding: TextEncoding
  /**
   * The file as it was when the window's text was last read from it or written
   * to it. Missing for a window kept by a version that did not note it: then it
   * is not known whether the file has changed.
   */
  stamp?: FileStamp
  /**
   * Set for a file whose lines end in a CR on its own. The editor cannot hold
   * those: it has the lines with LF, and saving puts the CR back.
   */
  cr?: true
  /**
   * Set when a save failed part-way and what the file held could not be put
   * back, or the app was stopped while a save was under way (see `startSave`):
   * the file may hold only part of the text, and the window has the only
   * whole copy. The window counts as changed until a save succeeds, whatever is
   * undone, and is not shown the file again when the app starts.
   */
  incomplete?: true
  /**
   * Set with `incomplete` when `stamp` is from before the save that left the file so, as when the
   * app was stopped in the middle of it or the file could not be looked at after it failed: that
   * save wrote to the file after the stamp was taken, so a file that differs from it may differ by
   * this app's own unfinished write, and the next save's question says so.
   */
  unfinished?: true
}

/** The file as a save that succeeded leaves it: as it is now, and whole again. */
export function savedTabFile(file: TabFile, stamp: FileStamp): TabFile {
  return { path: file.path, encoding: file.encoding, stamp, ...(file.cr ? { cr: true } : {}) }
}

/**
 * The file as a save that left it incomplete leaves it. Known by how it looks now if it could be
 * looked at, so that saving again does not take this app's own failed write for another program's.
 */
export function incompleteTabFile(file: TabFile, stamp: FileStamp | undefined): TabFile {
  if (!stamp) return { ...file, incomplete: true, unfinished: true }
  const { unfinished: _before, ...rest } = file
  return { ...rest, stamp, incomplete: true }
}

/**
 * The file a query window kept from the last session is on, if the window is to show the file
 * as it is now when another program has changed it: only one without changes of its own, and not
 * one whose file a failed save of this app's left incomplete. That file is not another program's
 * change, and the window has the only whole copy of the text.
 */
export function refreshableFile(tab: QueryTab | undefined): TabFile | null {
  // Nor one whose file is being written to now, which may hold only part of the text until that is over.
  return tab && !tab.dirty && !tab.file?.incomplete && !savesUnderWay.has(tab.id) ? tab.file : null
}

/** The query windows whose file is being written to now, and the path each is being written to. */
const savesUnderWay = new Map<string, string>()

/**
 * Notes that a query window's file is about to be written to, and keeps that for the next launch
 * now, before the write is asked for: the main process sends it to disk before it writes, as the
 * browser would otherwise do so only some time later. The file is written over in place, so if the
 * app is stopped part-way it may hold only part of the text. The next launch then takes the window
 * as one whose file a failed save left incomplete: it keeps its text rather than showing the file,
 * and asks before the next save writes over the file.
 */
export function startSave(state: AppState, tabId: string, path: string): void {
  savesUnderWay.set(tabId, path)
  saveTabs(state)
}

/**
 * Notes that a save is over, and keeps the list of query windows without the note. `file` is the
 * window's file as the save left it, when the state does not have that yet: kept without it, a
 * save that left the file incomplete would not be known as one if the app stopped just then.
 */
export function endSave(state: AppState, tabId: string, file?: TabFile): void {
  if (!savesUnderWay.delete(tabId)) return
  saveTabs(file ? updateTab(state, tabId, (tab) => ({ ...tab, file })) : state)
}

/**
 * The query window that has the file at `path`, or is about to: one whose text is being written to
 * it now, by a first save or a Save As, is not on it until that is over. On a slow drive that takes
 * seconds, in which another window must not be put on the same file.
 */
export function tabOnFile(tabs: QueryTab[], path: string): QueryTab | undefined {
  return tabs.find((tab) => {
    const writing = savesUnderWay.get(tab.id)
    return (tab.file !== null && samePath(tab.file.path, path)) || (writing !== undefined && samePath(writing, path))
  })
}

/** The file record a query window is kept with: noted when a save of it is under way. */
function keptFile(tabId: string, file: TabFile | null): (TabFile & { saving?: true }) | null {
  const path = savesUnderWay.get(tabId)
  // A Save As to another file leaves the window's own file as it was.
  return file && path !== undefined && samePath(file.path, path) ? { ...file, saving: true } : file
}

/**
 * A file that was just read, as a query window holds it: the text for the
 * editor, and what the window has to know about the file to save it as it came.
 */
export function openedFile(path: string, read: TextFile): { text: string; file: TabFile } {
  const { text, cr } = editorText(read.text)
  return { text, file: { path, encoding: read.encoding, stamp: read.stamp, ...(cr ? { cr } : {}) } }
}

export interface QueryTab {
  id: string
  title: string
  /** Null for a query that has never been saved to a file. */
  file: TabFile | null
  /** True when the text differs from the file, or for an unsaved query, from how it started. */
  dirty: boolean
  /** The tab's current database, as in the dropdown of an SSMS query window. */
  database: string
  /**
   * The file of that database, by the path the engine gave, or null for one without a file. It
   * tells the database from another attached under its name since, which a window that has no
   * connection yet would otherwise run in. Undefined when it is not known, which keeps nothing
   * from running.
   */
  databaseFile?: string | null
  runId: string | null
  status: TabStatus
  results: ResultSet[]
  /** Set while a result of this tab is being saved by the engine: the id to cancel it by. */
  exporting: string | null
  /** True when the last run left a transaction open: work that closing the window would roll back. */
  transaction: boolean
  /** True when the last run only estimated plans and ran nothing. */
  planOnly: boolean
  /** The plans of the last run, when it was asked for them. */
  plans: (QueryPlan & { id: number })[]
  messages: LogMessage[]
  /** The whole script as it was when the last run began, which the places in `messages` are in. */
  script?: string
  startedAt: number | null
  elapsedMs: number | null
  pane: ResultPane
}

export interface EngineInfo {
  state: 'connecting' | 'ready' | 'failed'
  version: string
  database: string
}

/** A one-off note in the status bar about something other than a query run. */
export interface Notice {
  text: string
  /** Shown as a tooltip after the text, with what the bar has no room for. */
  detail?: string
  error: boolean
  /**
   * Set for news that also warns, as of a file that was saved but does not hold all of a result:
   * it is not a problem, but stays until the next action as one does, and not only for a moment.
   */
  stays?: true
}

export interface AppState {
  notice: Notice | null
  /**
   * True while Tab moves out of the editor and does not indent (Ctrl+Shift+M). Kept apart from
   * the notice, which the next action clears: the status bar says this for as long as it is so.
   */
  tabMovesFocus: boolean
  tabs: QueryTab[]
  activeId: string
  nextNumber: number
  resultsVisible: boolean
  engine: EngineInfo
  catalog: CatalogDatabase[]
  /** DuckDB's keywords and functions, once the engine has sent them. */
  vocabulary: Vocabulary
  /** Database files that should be open but could not be opened. */
  unavailable: UnavailableDatabase[]
  /**
   * Whether the engine has said which query windows are inside a transaction, which it does as
   * the page connects. After a reload the engine may have kept a transaction for a window, and
   * until it has said so the page does not know what closing would lose.
   */
  transactionsKnown: boolean
}

export type Action =
  | { type: 'engine'; event: EngineEvent; now: number }
  /** `databaseFile` is the file of `database`, where that is known and need not be the one the catalog has under its name. */
  | { type: 'newTab'; id: string; database?: string; databaseFile?: string | null; file?: TabFile }
  /** A query window that was closed, as it was then. */
  | { type: 'reopenTab'; id: string; closed: Pick<QueryTab, 'title' | 'database' | 'databaseFile' | 'dirty'> }
  | { type: 'tabFile'; tabId: string; file: TabFile }
  | { type: 'tabDirty'; tabId: string; dirty: boolean }
  | { type: 'exporting'; tabId: string; runId: string | null }
  /** `file` is the file of `database`, as `QueryTab.databaseFile` has it. */
  | { type: 'setTabDatabase'; tabId: string; database: string; file?: string | null }
  | { type: 'databaseDetached'; name: string; home: string }
  | { type: 'unavailable'; databases: UnavailableDatabase[] }
  | { type: 'reopenFailed'; database: CatalogDatabase; error: string }
  | { type: 'forgetDatabase'; path: string }
  /**
   * `database` is where the window that takes the place of the last one starts, if not where that one was.
   * `notice` is news of the closing, which does not cover what the window then in front is busy with.
   */
  | { type: 'closeTab'; id: string; replacementId: string; database?: string; notice?: Notice }
  | { type: 'activate'; id: string }
  /** `script` is as in `QueryTab`, also when only a part of it is run. */
  | { type: 'runStarted'; tabId: string; runId: string; now: number; planOnly?: boolean; script?: string }
  | { type: 'setPane'; tabId: string; pane: ResultPane }
  | { type: 'toggleResults' }
  | { type: 'notice'; notice: Notice | null }
  | { type: 'tabMovesFocus'; on: boolean }

/**
 * Result rows live outside React state: they arrive in large chunks and are
 * appended in place, while the state only tracks how many there are.
 */
export const rowStore = new Map<string, CellValue[][]>()

export interface GridView {
  scrollTop: number
  scrollLeft: number
  /** Column widths the user set by dragging, by column index. */
  resized: Record<number, number>
  /** The selected block of cells: where the selection started and where it reaches. */
  selection: GridSelection | null
}

export interface GridCell {
  row: number
  column: number
}

export interface GridSelection {
  anchor: GridCell
  focus: GridCell
  /**
   * Where the keyboard is, when that is not where the selection reaches: the first cell of
   * a whole column, a whole row or everything, which reach to the far end.
   */
  active?: GridCell
  /** Set for whole columns and Select All: the selection reaches the last row, however many arrive. */
  allRows?: boolean
}

/**
 * Resolves once no dialog is open in the page: at once when none is. `open` says whether one
 * is. It is asked again every so often and not told by an event, because a dialog can also go
 * by being taken off the page, which no event tells of.
 */
export async function dialogsClosed(open: () => boolean, everyMs = 200): Promise<void> {
  while (open()) await new Promise((resolve) => setTimeout(resolve, everyMs))
}

/** The result whose grid was used last, which is the one File > Save Results As saves. */
export const activeGrid = { key: '' }

/** Scroll position and column widths per result, so a grid comes back as it was left. */
export const gridViews = new Map<string, GridView>()

export function resultKey(runId: string, resultId: number): string {
  return `${runId}:${resultId}`
}

/**
 * Runs whose rows were dropped while more could still arrive. The page hears of
 * rows before it has drawn the state they belong to, so the state it has may
 * still show the run as wanted; this is what says it is not.
 */
const droppedRuns = new Set<string>()

/**
 * Lets go of the rows of a tab's results: the tab is closing, or running
 * something else. Rows of its run that arrive after this are not kept.
 */
export function dropRows(tab: QueryTab): void {
  for (const result of tab.results) {
    rowStore.delete(result.key)
    gridViews.delete(result.key)
  }
  if (tab.runId === null) return
  // By the run and not only by the results listed: a result that has just started
  // may have rows here before the state that lists it has been drawn.
  const ofRun = resultKey(tab.runId, 0).slice(0, -1)
  for (const key of [...rowStore.keys()]) {
    if (key.startsWith(ofRun)) rowStore.delete(key)
  }
  if (tab.status === 'running') droppedRuns.add(tab.runId)
}

/**
 * Puts the rows the engine sent where the grid finds them, and forgets a run
 * that has ended. `tabs` are the tabs as last drawn, which can be behind what
 * has been asked for since: rows of a run that was dropped are not kept even
 * if its tab is still there.
 */
export function keepRows(tabs: QueryTab[], event: EngineEvent): void {
  // Nothing of a run comes after its end.
  if (event.type === 'runEnd') droppedRuns.delete(event.runId)
  if (event.type !== 'rows' || droppedRuns.has(event.runId)) return
  const tab = tabs.find((t) => t.id === event.tabId)
  if (!tab || tab.runId !== event.runId) return
  const key = resultKey(event.runId, event.resultId)
  let rows = rowStore.get(key)
  if (!rows) rowStore.set(key, (rows = []))
  for (const row of event.rows) rows.push(row)
}

/**
 * What to show of several notices that came of one request: the problems if
 * there are any, and otherwise the last thing said. More than one problem is
 * told as the first, with the rest in the detail.
 */
export function combinedNotice(notices: Notice[]): Notice | null {
  const problems = notices.filter((notice) => notice.error)
  const shown = problems.length > 0 ? problems : notices.slice(-1)
  if (shown.length <= 1) return shown[0] ?? null
  const detail = shown.map((notice) => notice.detail ?? notice.text).join('\n\n')
  return { text: `${shown[0].text} (and ${shown.length - 1} more)`, detail, error: true }
}

/**
 * Notices of files that are opened one after the other, each in its own turn.
 * Opening a query window clears what the status bar says, so what one file had
 * to say would be gone as soon as the next one opened: after every turn all
 * that was said since the first of them is shown again, as one notice. `begin`
 * is called when a file is asked for and `end` when it has been dealt with;
 * once none is waiting, the next file starts afresh.
 */
export function noticesInTurns(show: (notice: Notice) => void): { begin(): void; end(notice: Notice | null): void } {
  let waiting = 0
  let said: Notice[] = []
  return {
    begin: () => void waiting++,
    end: (notice) => {
      if (notice) said.push(notice)
      const shown = combinedNotice(said)
      if (shown) show(shown)
      if (--waiting === 0) said = []
    }
  }
}

// --- persistence: tab list in one key, each tab's SQL in its own key ---

const TABS_KEY = 'queryworkshop.tabs'
const SQL_PREFIX = 'queryworkshop.sql.'
const sqlKey = (tabId: string): string => `${SQL_PREFIX}${tabId}`

/**
 * Text of new query windows that the editor has not shown yet. Kept here as
 * well as in storage, so a script too large for storage still opens.
 */
const stagedSql = new Map<string, string>()

/** What happens when a query's text does not fit in storage. Set by the app, to tell the user. */
export const sqlStorage: { onFull: (() => void) | null } = { onFull: null }

/** Query windows whose text, as it is now, did not fit in storage and will not be there at the next launch. */
const unkeptSql = new Set<string>()
/**
 * False while the list of query windows, as it is now, is not the one kept for the next launch:
 * it did not fit. The windows opened since the last list that did would not come back.
 */
let tabsKept = true

/**
 * Writes one of the lists kept for the next launch. Storage is limited, and
 * these are written while the page draws, where an error would take the whole
 * window down: when the list does not fit, the user is told and the last one
 * that did stays. False when it was not kept.
 */
function keep(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value)
    return true
  } catch {
    sqlStorage.onFull?.()
    return false
  }
}

export function loadSql(tabId: string): string {
  return stagedSql.get(tabId) ?? localStorage.getItem(sqlKey(tabId)) ?? ''
}

/** True if a query window's text was kept from the last session. */
function hasSavedSql(tabId: string): boolean {
  return localStorage.getItem(sqlKey(tabId)) !== null
}

/**
 * Keeps a query's text for the next launch. Storage is limited; false when the text did not fit,
 * which the user is told of unless `quiet`.
 */
export function saveSql(tabId: string, sql: string, quiet = false): boolean {
  try {
    localStorage.setItem(sqlKey(tabId), sql)
    unkeptSql.delete(tabId)
    return true
  } catch {
    unkeptSql.add(tabId)
    // Older text must not come back in place of this: better nothing than the wrong thing.
    localStorage.removeItem(sqlKey(tabId))
    if (!quiet) sqlStorage.onFull?.()
    return false
  }
}

/** Gives a new query window its text. False when the text could not also be kept for the next launch. */
export function stageSql(tabId: string, sql: string): boolean {
  stagedSql.set(tabId, sql)
  return saveSql(tabId, sql)
}

/** The editor has the staged text now. */
export function unstageSql(tabId: string): void {
  stagedSql.delete(tabId)
}

/**
 * Tries again to keep the text of the query windows whose text did not fit, for when there may be
 * room again: another window was closed, say. `textOf` gives a window's text as the editor has it,
 * or undefined for one the editor has not shown. The user was told that the text did not fit, and
 * is not told again.
 */
export function keepUnkeptSql(textOf: (tabId: string) => string | undefined): void {
  for (const tabId of [...unkeptSql]) {
    const sql = textOf(tabId) ?? stagedSql.get(tabId)
    if (sql !== undefined) saveSql(tabId, sql, true)
  }
}

export function forgetSql(tabId: string): void {
  stagedSql.delete(tabId)
  unkeptSql.delete(tabId)
  localStorage.removeItem(sqlKey(tabId))
}

/**
 * Removes the kept text of query windows that are no longer there. A window
 * that is closed takes its text with it, but one that was lost another way (the
 * app was stopped as it opened, or the saved list of windows could not be read)
 * would leave its text behind for good, using up the space the others need.
 * For when the app starts, with the windows it started with.
 */
export function forgetStraySql(tabIds: string[]): void {
  const open = new Set(tabIds)
  const stray: string[] = []
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index)
    if (!key?.startsWith(SQL_PREFIX)) continue
    const tabId = key.slice(SQL_PREFIX.length)
    if (!open.has(tabId) && !stagedSql.has(tabId)) stray.push(key)
  }
  for (const key of stray) localStorage.removeItem(key)
}

/**
 * What closing the app now would lose. Query text is not on the list as long
 * as it was kept for the next launch; changes that did not fit in storage are.
 */
export function closeRisks(tabs: QueryTab[]): CloseRisks {
  return {
    running: tabs.filter((tab) => tab.status === 'running').length,
    exporting: tabs.filter((tab) => tab.exporting !== null).length,
    // A running script may be about to commit or roll back; it is counted as running only.
    transactions: tabs.filter((tab) => tab.transaction && tab.status !== 'running').length,
    // Without its place on the kept list a window does not come back, though its text was kept.
    // Only one that is on a file and has no changes loses nothing by that.
    unsaved: tabs
      .filter((tab) => (tab.dirty && unkeptSql.has(tab.id)) || (!tabsKept && (tab.dirty || tab.file === null)))
      .map((tab) => tab.title)
  }
}

/**
 * What closing the app now would lose, as the page answers the main process. While the engine
 * has not yet said which query windows are inside a transaction, the answer says so: the main
 * process then asks the engine for those, and is still told of the rest, such as the windows
 * whose changes were not kept.
 */
export function pageCloseRisks(state: AppState): CloseRisks {
  const risks = closeRisks(state.tabs)
  return state.transactionsKnown ? risks : { ...risks, transactionsUnknown: true }
}

/**
 * Said of a query window that is closed before the engine has said whether it is inside a
 * transaction, and that has not run anything in this page to say so itself.
 */
export const UNKNOWN_TRANSACTION_WARNING =
  'The database engine has not yet said whether this query window has an open transaction. If it has, it will be rolled back.'

/**
 * What closing one query window now would lose, in the words used when the
 * app is closed: its running query or the work in its open transaction, which
 * go with its connection. Its text is not on the list: closing a window that
 * is not on a file does not ask, as Reopen Closed Query brings it back. `transactionsKnown`
 * false says that the engine has not yet said which windows it kept a transaction
 * for, as just after a reload.
 */
export function tabCloseWarnings(tab: QueryTab, transactionsKnown = true): string[] {
  const warnings = closeWarnings({ ...closeRisks([tab]), unsaved: [] })
  // A window that has run something here was told at the end of that run, and one that is
  // running is warned of already.
  if (!transactionsKnown && !tab.transaction && tab.runId === null) warnings.push(UNKNOWN_TRANSACTION_WARNING)
  return warnings
}

export interface SavedDatabase {
  name: string
  path: string
  readOnly: boolean
}

export interface UnavailableDatabase extends SavedDatabase {
  /** Why it could not be opened. */
  error: string
}

export function samePath(a: string, b: string): boolean {
  // Windows and, as it is usually set up, macOS do not tell upper and lower case apart in file names.
  return window.queryWorkshop.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase()
}

function notAttached(databases: UnavailableDatabase[], catalog: CatalogDatabase[]): UnavailableDatabase[] {
  return databases.filter((entry) => !catalog.some(({ path }) => path !== null && samePath(path, entry.path)))
}

/**
 * The names a file being opened must not take, each with its database's file: those listed as not
 * available, and those still being reopened from the last session. A reopening that is going to
 * fail is not listed as not available until all of them are done, and a file opened meanwhile
 * would otherwise be given the name the user's query windows mean another file by. One the user
 * has forgotten meanwhile has no name to keep.
 */
export function reservedDatabases(
  unavailable: UnavailableDatabase[],
  reopening: SavedDatabase[],
  forgotten: ReadonlySet<string>
): { name: string; path: string }[] {
  const reserved = unavailable.map(({ name, path }) => ({ name, path }))
  for (const { name, path } of reopening) {
    if (forgotten.has(path) || reserved.some((entry) => samePath(entry.path, path))) continue
    reserved.push({ name, path })
  }
  return reserved
}

const DATABASES_KEY = 'queryworkshop.databases'

/**
 * The query windows the engine holds a connection for that this page has no window for.
 * After a reload a window may not have come back, and nothing else would ever close its
 * connection: its temporary tables and the rest would be held for as long as the engine
 * runs, and a transaction it left open would stand in the way of detaching a database.
 * A window this page has asked the engine anything about is its own, also one opened so
 * recently that it is not in `tabs` yet; one it closed was closed then.
 */
export function strayTabs(tabs: QueryTab[], tabIds: string[], addressed: ReadonlySet<string>): string[] {
  return tabIds.filter((tabId) => !addressed.has(tabId) && !tabs.some((tab) => tab.id === tabId))
}

/**
 * The query windows an engine event says the engine has kept a connection for, from before
 * the page connected. `tabDatabases` names every one of them, `transactions` only those inside
 * a transaction: both are looked at, as either may be the only one sent.
 */
export function keptConnections(event: EngineEvent): string[] {
  if (event.type === 'tabDatabases') return event.databases.map(({ tabId }) => tabId)
  if (event.type === 'transactions') return event.tabIds
  return []
}

/** The database files that were attached when the app was last used. */
export function loadDatabases(): SavedDatabase[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(DATABASES_KEY) ?? '[]')
    if (!Array.isArray(saved)) return []
    return saved.filter(
      (entry): entry is SavedDatabase =>
        typeof entry?.name === 'string' && typeof entry?.path === 'string' && typeof entry?.readOnly === 'boolean'
    )
  } catch {
    return []
  }
}

/** Takes a database file off the remembered list right away, whatever state the engine is in. */
export function forgetSavedDatabase(path: string): void {
  const kept = loadDatabases().filter((entry) => !samePath(entry.path, path))
  keep(DATABASES_KEY, JSON.stringify(kept))
}

/**
 * True for the path of a file on this computer. A script can also attach a
 * database by address (`https://...`, `s3://...`, `md:...`), which DuckDB
 * reports as its path too. A drive letter is one character, a scheme is more.
 */
export function isLocalPath(path: string): boolean {
  return !/^[a-z][a-z0-9+.-]+:/i.test(path)
}

/**
 * Remembers the open database files. One that could not be opened stays on
 * the list, so a drive that was unplugged once does not make the app forget it.
 * A database a script attached by address is not remembered: it cannot be
 * opened again as a file, and would be reported as missing at every launch.
 * Nor is one attached as another kind of database, or with a key or other
 * options: it would fail to open at every launch. That holds for one that was
 * remembered before, too, once it is open and known to be such a database.
 */
export function saveDatabases(catalog: CatalogDatabase[], unavailable: UnavailableDatabase[]): void {
  const files: SavedDatabase[] = catalog.flatMap(({ name, path, readOnly, reopenable }) =>
    path === null || !isLocalPath(path) || reopenable === false ? [] : [{ name, path, readOnly }]
  )
  for (const { name, path, readOnly } of notAttached(unavailable, catalog)) files.push({ name, path, readOnly })
  keep(DATABASES_KEY, JSON.stringify(files))
}

/**
 * The file of the database attached as `name`: null for one without a file, and undefined when the
 * catalog does not list it, as before the engine has sent it.
 */
export function databaseFileOf(catalog: CatalogDatabase[], name: string): string | null | undefined {
  return catalog.find((database) => sameName(database.name, name))?.path
}

/**
 * What is kept of the file of a query window's database. Only the full path of a file on this
 * computer or its network: what another kind of database reports as its path can be what it was
 * connected with, a password included, which must not be left in the browser's storage.
 */
function keptDatabaseFile(file: string | null | undefined): string | null | undefined {
  return typeof file === 'string' && !/^([a-z]:)?[\\/]/i.test(file) ? undefined : file
}

/**
 * The file of a query window's database as the last session left it. A version that did not keep it
 * remembered the open databases by name, and the one of that name is the window's; where two have
 * the name it is not known which.
 */
function savedDatabaseFile(saved: unknown, database: string, remembered: SavedDatabase[]): string | null | undefined {
  if (saved === null || typeof saved === 'string') return saved
  const named = remembered.filter(({ name }) => sameName(name, database))
  return named.length === 1 ? named[0].path : undefined
}

export function saveTabs(state: AppState): void {
  const saved = {
    tabs: state.tabs.map(({ id, title, database, databaseFile, file, dirty }) => ({
      id,
      title,
      database,
      databaseFile: keptDatabaseFile(databaseFile),
      file: keptFile(id, file),
      dirty
    })),
    activeId: state.activeId,
    nextNumber: state.nextNumber
  }
  tabsKept = keep(TABS_KEY, JSON.stringify(saved))
}

/** Name of the database every session starts with. */
const DEFAULT_DATABASE = 'memory'

function blankTab(id: string, number: number, database = DEFAULT_DATABASE, databaseFile?: string | null): QueryTab {
  return {
    id,
    title: `SQLQuery${number}.sql`,
    file: null,
    dirty: false,
    database,
    databaseFile,
    runId: null,
    status: 'idle',
    results: [],
    exporting: null,
    transaction: false,
    planOnly: false,
    plans: [],
    messages: [],
    startedAt: null,
    elapsedMs: null,
    pane: 'results'
  }
}

const ENCODINGS: readonly string[] = ['utf8', 'utf8bom', 'utf16le', 'utf16be']

function savedFile(saved: unknown): TabFile | null {
  const file = saved as (Partial<TabFile> & { saving?: unknown }) | null
  if (typeof file?.path !== 'string' || typeof file.encoding !== 'string' || !ENCODINGS.includes(file.encoding)) return null
  const stamp = file.stamp as Partial<FileStamp> | null | undefined
  const known = typeof stamp?.mtimeMs === 'number' && typeof stamp.size === 'number'
  return {
    path: file.path,
    encoding: file.encoding,
    ...(known ? { stamp: { mtimeMs: stamp.mtimeMs!, size: stamp.size! } } : {}),
    ...(file.cr === true ? { cr: true } : {}),
    // A save the app was stopped in the middle of may have left the file holding part of the text.
    // The stamp kept is the one from before that save, so the next save asks before it writes over
    // the file as the stopped one left it, and says why it may differ.
    ...(file.incomplete === true || file.saving === true ? { incomplete: true } : {}),
    ...((file.incomplete === true && file.unfinished === true) || file.saving === true ? { unfinished: true } : {})
  }
}

export function initialState(): AppState {
  const base: Omit<AppState, 'tabs' | 'activeId' | 'nextNumber'> = {
    notice: null,
    tabMovesFocus: false,
    resultsVisible: true,
    engine: { state: 'connecting', version: '', database: '' },
    catalog: [],
    vocabulary: { keywords: [], functions: [] },
    unavailable: [],
    transactionsKnown: false
  }
  try {
    const saved = JSON.parse(localStorage.getItem(TABS_KEY) ?? 'null') as {
      tabs?: { id: string; title: string; database?: unknown; databaseFile?: unknown; file?: unknown; dirty?: unknown }[]
      activeId?: string
      nextNumber?: number
    } | null
    const remembered = loadDatabases()
    const tabs = (saved?.tabs ?? [])
      .filter((tab) => typeof tab?.id === 'string' && typeof tab?.title === 'string')
      .map((tab) => {
        const file = savedFile(tab.file)
        const database = typeof tab.database === 'string' ? tab.database : DEFAULT_DATABASE
        return {
          ...blankTab(tab.id, 0, database, savedDatabaseFile(tab.databaseFile, database, remembered)),
          title: tab.title,
          file,
          // A window whose file may be incomplete has changes until a save succeeds.
          dirty: tab.dirty === true || file?.incomplete === true
        }
      })
      // A window on a file whose text was not kept would come back empty, and a save would empty the file.
      .filter((tab) => tab.file === null || hasSavedSql(tab.id))
    if (tabs.length > 0) {
      const activeId = tabs.some((tab) => tab.id === saved?.activeId) ? saved!.activeId! : tabs[0].id
      const nextNumber = Number.isInteger(saved?.nextNumber) ? saved!.nextNumber! : tabs.length + 1
      return { ...base, tabs, activeId, nextNumber }
    }
  } catch {
    // Unreadable saved state: start fresh.
  }
  const first = blankTab(crypto.randomUUID(), 1)
  return { ...base, tabs: [first], activeId: first.id, nextNumber: 2 }
}

function updateTab(state: AppState, tabId: string, update: (tab: QueryTab) => QueryTab): AppState {
  return { ...state, tabs: state.tabs.map((tab) => (tab.id === tabId ? update(tab) : tab)) }
}

/**
 * A query window in the database the engine says it is in, and that database's file. Where the
 * engine could not say the file, the one known for a database of the same name still holds: a run
 * that was refused, because another file has the name now, leaves the window where it was.
 */
function inDatabase(tab: QueryTab, database: string, file: string | null | undefined): QueryTab {
  const known = sameName(database, tab.database) ? tab.databaseFile : undefined
  return { ...tab, database, databaseFile: file === undefined ? known : file }
}

/** Added to why the engine stopped, in a query window that had run BEGIN and not yet COMMIT or ROLLBACK. */
export const LOST_TRANSACTION =
  'The transaction that was open in this query window was rolled back. What you run here next is not part of it.'
/** The same for a window that was running something, which may have been past its COMMIT. */
export const MAYBE_LOST_TRANSACTION =
  'A transaction was open in this query window when this run began. Unless the run had committed it already, it was rolled back.'

function applyEngineEvent(state: AppState, event: EngineEvent, now: number): AppState {
  switch (event.type) {
    case 'ready':
      return { ...state, engine: { state: 'ready', version: event.duckdbVersion, database: event.database } }
    case 'catalog':
      return { ...state, catalog: event.catalog, unavailable: notAttached(state.unavailable, event.catalog) }
    case 'vocabulary':
      return { ...state, vocabulary: { keywords: event.keywords, functions: event.functions } }
    case 'formatted':
    case 'reply':
      // Answered through the engine client's promises, not through state.
      return state
    case 'transactions':
      // Only for a window that has run nothing in this page. The end of a run says whether it
      // left a transaction open, and says it of a later moment than this does.
      return {
        ...state,
        transactionsKnown: true,
        tabs: state.tabs.map((tab) =>
          tab.runId === null && event.tabIds.includes(tab.id) ? { ...tab, transaction: true } : tab
        )
      }
    case 'tabDatabases':
      // Only for a window that has run nothing in this page, as above: the end of a run says
      // where it left the window, and a window that is running is told then.
      return {
        ...state,
        tabs: state.tabs.map((tab) => {
          const said = tab.runId === null ? event.databases.find(({ tabId }) => tabId === tab.id) : undefined
          return said === undefined ? tab : inDatabase(tab, said.database, said.file)
        })
      }
    case 'fatal':
      return {
        ...state,
        engine: { ...state.engine, state: 'failed' },
        // The engine's transactions ended with it, or it never opened: none are kept.
        transactionsKnown: true,
        catalog: [],
        tabs: state.tabs.map((tab) => {
          const interrupted = tab.status === 'running'
          // The engine's transactions ended with it. A window that had one is told so, wherever the
          // user is: its next run would otherwise be taken for a part of it.
          if (!interrupted && !tab.transaction && tab.id !== state.activeId) return tab
          const lost: LogMessage[] = tab.transaction ? [{ severity: 'error', text: interrupted ? MAYBE_LOST_TRANSACTION : LOST_TRANSACTION }] : []
          return {
            ...tab,
            transaction: false,
            status: interrupted || tab.transaction ? 'error' : tab.status,
            elapsedMs: interrupted && tab.startedAt !== null ? now - tab.startedAt : tab.elapsedMs,
            // A result that was still arriving is short of its rows, and saving it must say so.
            results: tab.results.map((result) => (result.done ? result : { ...result, done: true, partial: true })),
            messages: [...tab.messages, { severity: 'error', text: event.text }, ...lost],
            pane: 'messages'
          }
        })
      }
  }

  // Everything else belongs to one run; ignore events from a run the tab no longer shows.
  return updateTab(state, event.tabId, (tab) => {
    if (tab.runId !== event.runId || tab.status !== 'running') return tab
    switch (event.type) {
      case 'resultStart':
        return {
          ...tab,
          pane: 'results',
          results: [
            ...tab.results,
            {
              key: resultKey(event.runId, event.resultId),
              resultId: event.resultId,
              columns: event.columns,
              rowCount: 0,
              done: false,
              truncated: false,
              source: event.source
            }
          ]
        }
      case 'rows':
        return {
          ...tab,
          results: tab.results.map((result) =>
            result.resultId === event.resultId
              ? { ...result, rowCount: result.rowCount + event.rows.length }
              : result
          )
        }
      case 'resultEnd':
        return {
          ...tab,
          results: tab.results.map((result) =>
            result.resultId === event.resultId
              ? { ...result, rowCount: event.rowCount, truncated: event.truncated, partial: event.partial, done: true }
              : result
          )
        }
      case 'message':
        return {
          ...tab,
          messages: [...tab.messages, { severity: event.severity, text: event.text, ...(event.place ? { place: event.place } : {}) }]
        }
      case 'plan':
        return { ...tab, plans: [...tab.plans, { ...event.plan, id: event.planId }] }
      case 'runEnd':
        return {
          ...inDatabase(tab, event.database, event.file),
          status: event.status,
          elapsedMs: event.elapsedMs,
          transaction: event.transaction === true,
          // Like SSMS: show Messages when something went wrong or there is no grid to show.
          // A run that only made plans shows those.
          pane:
            event.status === 'error'
              ? 'messages'
              : tab.results.length > 0
                ? tab.pane
                : tab.plans.length > 0
                  ? 'plan'
                  : 'messages'
        }
    }
  })
}

/**
 * A new query window, in `database` as the catalog has it now, or, when none is given, in the
 * database of the window `from`: that same one, also when another has been attached under its name.
 */
function startingTab(state: AppState, id: string, database: string | undefined, from: QueryTab | undefined): QueryTab {
  return database === undefined
    ? blankTab(id, state.nextNumber, from?.database, from?.databaseFile)
    : blankTab(id, state.nextNumber, database, databaseFileOf(state.catalog, database))
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'engine':
      return applyEngineEvent(state, action.event, action.now)
    case 'unavailable':
      return { ...state, unavailable: notAttached(action.databases, state.catalog) }
    case 'reopenFailed': {
      // Reopening read-only or read-write closes the file first. If it could be opened neither
      // way, it is no longer in the catalog, and the list of databases to remember would drop
      // it: it stays listed as not available instead, in the mode it was open in, so it can be
      // tried again or forgotten. Only one the app remembers at all, as saveDatabases says.
      // Not when the engine itself went away: its catalog is empty then, which says nothing
      // about the file, and the next engine opens the remembered databases again.
      const { name, path, readOnly, reopenable } = action.database
      if (state.engine.state !== 'ready') return state
      if (path === null || !isLocalPath(path) || reopenable === false) return state
      const lost: UnavailableDatabase = { name, path, readOnly, error: action.error }
      if (notAttached([lost], state.catalog).length === 0) return state
      return { ...state, unavailable: [...state.unavailable.filter((entry) => !samePath(entry.path, path)), lost] }
    }
    case 'forgetDatabase':
      return { ...state, unavailable: state.unavailable.filter((entry) => entry.path !== action.path) }
    case 'setTabDatabase':
      return updateTab(state, action.tabId, (tab) => ({ ...tab, database: action.database, databaseFile: action.file }))
    case 'databaseDetached':
      // Only the windows in that database, matched as DuckDB matches a name: "äpfel" is another
      // database from "Äpfel", and its windows stay where they are.
      return {
        ...state,
        tabs: state.tabs.map((tab) =>
          sameName(tab.database, action.name)
            ? { ...tab, database: action.home, databaseFile: databaseFileOf(state.catalog, action.home) }
            : tab
        )
      }
    case 'newTab': {
      // A new query window starts in the database of the one you were in, as in SSMS.
      const current = state.tabs.find((tab) => tab.id === state.activeId)
      const blank = startingTab(state, action.id, action.database, current)
      // A window on a file is named after the file and does not use up a query number.
      const named = action.file ? { ...blank, title: fileName(action.file.path), file: action.file } : blank
      const tab = action.databaseFile === undefined ? named : { ...named, databaseFile: action.databaseFile }
      const nextNumber = state.nextNumber + (action.file ? 0 : 1)
      return { ...state, notice: null, tabs: [...state.tabs, tab], activeId: tab.id, nextNumber }
    }
    case 'reopenTab': {
      // Under its own name, which no window made since has been given, and in the database it was in: as when
      // the app starts, one that is gone by now is told of when something is run in it.
      const { title, database, databaseFile, dirty } = action.closed
      const tab = { ...blankTab(action.id, 0, database, databaseFile), title, dirty }
      return { ...state, notice: null, tabs: [...state.tabs, tab], activeId: tab.id }
    }
    case 'closeTab': {
      const index = state.tabs.findIndex((tab) => tab.id === action.id)
      if (index === -1) return state
      const tabs = state.tabs.filter((tab) => tab.id !== action.id)
      const notice = action.notice ?? null
      if (tabs.length === 0) {
        // Never leave the window without a query tab.
        const tab = startingTab(state, action.replacementId, action.database, state.tabs[index])
        return { ...state, notice, tabs: [tab], activeId: tab.id, nextNumber: state.nextNumber + 1 }
      }
      const activeId =
        state.activeId === action.id ? tabs[Math.min(index, tabs.length - 1)].id : state.activeId
      const front = tabs.find((tab) => tab.id === activeId)
      const busy = front !== undefined && (front.status === 'running' || front.exporting !== null)
      return { ...state, notice: busy ? null : notice, tabs, activeId }
    }
    case 'tabFile':
      return updateTab(state, action.tabId, (tab) => ({ ...tab, file: action.file, title: fileName(action.file.path) }))
    case 'exporting':
      return {
        ...updateTab(state, action.tabId, (tab) => ({ ...tab, exporting: action.runId })),
        // As when a run starts: what the status bar said before would hide that this is going on.
        notice: action.runId !== null ? null : state.notice
      }
    case 'tabDirty':
      // Reported on every edit, so nothing changes unless the answer did.
      return state.tabs.some((tab) => tab.id === action.tabId && tab.dirty !== action.dirty)
        ? updateTab(state, action.tabId, (tab) => ({ ...tab, dirty: action.dirty }))
        : state
    case 'activate':
      return state.tabs.some((tab) => tab.id === action.id) ? { ...state, notice: null, activeId: action.id } : state
    case 'runStarted':
      return {
        ...updateTab(state, action.tabId, (tab) => ({
          ...tab,
          runId: action.runId,
          status: 'running',
          results: [],
          planOnly: action.planOnly === true,
          plans: [],
          messages: [],
          script: action.script,
          startedAt: action.now,
          elapsedMs: null
        })),
        notice: null,
        resultsVisible: true
      }
    case 'setPane':
      return updateTab(state, action.tabId, (tab) => ({ ...tab, pane: action.pane }))
    case 'toggleResults':
      return { ...state, resultsVisible: !state.resultsVisible }
    case 'notice':
      return { ...state, notice: action.notice }
    case 'tabMovesFocus':
      return {
        ...state,
        tabMovesFocus: action.on,
        // Turning it on is told as a problem, so that it is not missed: a press of the key by
        // mistake would otherwise leave Tab doing something else with little to say why.
        notice: {
          text: action.on
            ? 'Tab now moves out of the editor to the rest of the window. Ctrl+Shift+M makes it indent again.'
            : 'Tab indents again and takes a suggestion.',
          error: action.on
        }
      }
  }
}
