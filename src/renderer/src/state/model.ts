/** What the page's state is made of. The reducer changes it, and the files beside this one keep, close and fill it. */
import type { FileColumns } from '../../../shared/fileSources'
import { editorText } from '../../../shared/files'
import type {
  CatalogDatabase,
  CatalogObject,
  ColumnInfo,
  FileStamp,
  LostFile,
  QueryPlan,
  ResultSource,
  ScriptPlace,
  TextEncoding,
  TextFile,
  Vocabulary
} from '../../../shared/protocol'

export interface ResultSet {
  /** Key of this result's rows in `rowStore`. */
  key: string
  resultId: number
  columns: ColumnInfo[]
  rowCount: number
  done: boolean
  truncated: boolean
  /** What it was cut off for, where that is not the row limit. */
  truncatedBy?: 'memory'
  /**
   * Set when the result ended before its last row: its query was cancelled or failed while
   * rows were arriving, or the engine stopped and the rest never came.
   */
  partial?: boolean
  /** The query the result is of, when it can be run again to save all of the result. */
  source?: ResultSource
  /** Set for the plan of an EXPLAIN, which Messages has in a form that can be read. */
  explained?: true
}

export interface LogMessage {
  severity: 'info' | 'error'
  text: string
  /**
   * Where in the script an error is, which the text then names after a "LINE", or the statement that was cancelled, which
   * it names too, or that a count is of, which it does not.
   */
  place?: ScriptPlace
  /** Where the statements are that the text names by a "line 3" each, in the order it names them. */
  places?: ScriptPlace[]
  /** Set for a text whose lines are a drawing, as the plan of an EXPLAIN is, and are not to be broken. */
  drawn?: true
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
  /**
   * Set once the file was found to be gone, or emptied while the window has text, which the user is told once. The
   * window has the only copy of the text then, and counts as changed until it is saved or the file is found to have a
   * text again. `stamp` is still from before that, so that saving over a file that was emptied asks.
   */
  lost?: LostFile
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
  const { unfinished: _before, lost: _lost, ...rest } = file
  return { ...rest, stamp, incomplete: true }
}

/**
 * A file that was just read, as a query window holds it: the text for the
 * editor, and what the window has to know about the file to save it as it came.
 */
export function openedFile(path: string, read: TextFile): { text: string; file: TabFile } {
  const { text, cr } = editorText(read.text)
  return { text, file: { path, encoding: read.encoding, stamp: read.stamp, ...(cr ? { cr } : {}) } }
}

/** A plan, and which statement of the script it is of, from 1. */
export type NumberedPlan = QueryPlan & { id: number; number: number; place?: ScriptPlace }

export interface QueryTab {
  id: string
  title: string
  /**
   * The data file the window was opened to show, while it is named after it. It is no `file` of the window's: saving
   * asks where to.
   */
  previewOf?: string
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
  /** The window's current schema, as the engine last said; undefined where it is main, as in a window that has run nothing yet. */
  schema?: string
  /** The temporary tables and views of the window, which no other window sees; undefined when it has none. */
  temporary?: CatalogObject[]
  /** Set when it has run a SET VARIABLE. */
  variables?: true
  /** Set once the engine has stopped and this window was told so, until its next run. */
  stopped?: true
  /** Set with it where the user had the engine restarted. */
  restarted?: true
  /** The columns of the files its runs have read, by how each is written; undefined while none are known. */
  files?: FileColumns
  runId: string | null
  status: TabStatus
  /**
   * How a run ended while another window was in front, until this one is gone to. Not of a run that was cancelled,
   * which is no news to the user who did that.
   */
  unseen?: 'ok' | 'error'
  results: ResultSet[]
  /** Set while a result of this tab is being saved by the engine: the id to cancel it by. */
  exporting: string | null
  /** When that save began. */
  exportStartedAt?: number
  /** The run or save that was last asked to stop. It may take DuckDB a while to: see `isCancelling`. */
  cancelling?: string
  /** The run or save that has not stopped long after it was asked to: see `hasNotStopped`. */
  stuck?: string
  /** How far the statement under way is, or the save, where DuckDB can tell; `line` is where in a script of several it is. */
  progress?: { percent: number; line?: number }
  /** True when the last run left a transaction open: work that closing the window would roll back. */
  transaction: boolean
  /** True when DuckDB has aborted that transaction for an error: its changes are lost, and only ROLLBACK can be run. */
  transactionFailed?: boolean
  /** True when the last run only estimated plans and ran nothing. */
  planOnly: boolean
  /** True when not every statement of that run has a plan, though none failed. */
  unplanned?: boolean
  /** What is said of the last run when there was no statement in it. */
  nothing?: string
  /** True when the last run was asked for actual plans, which not every statement gives. */
  actualPlans?: boolean
  /** The plans of the last run, when it was asked for them. */
  plans: NumberedPlan[]
  /**
   * While a run asked for plans goes on that was started with the plans of the one before showing: those, which stay
   * until it has ended, so that the pane does not go back and forth.
   */
  earlierPlans?: NumberedPlan[]
  messages: LogMessage[]
  /** The whole script as it was when the last run began, which the places in `messages` are in. */
  script?: string
  startedAt: number | null
  elapsedMs: number | null
  pane: ResultPane
}

/** Whether the engine is running something for a query window: a script, or the query of a result again to save it. */
export const isBusy = (tab: Pick<QueryTab, 'status' | 'exporting'>): boolean => tab.status === 'running' || tab.exporting !== null

/** Whether what a query window is busy with has been asked to stop: by its id, so that it never holds for what comes after. */
export const isCancelling = (tab: Pick<QueryTab, 'status' | 'exporting' | 'runId' | 'cancelling'>): boolean =>
  tab.cancelling !== undefined && tab.cancelling === (tab.status === 'running' ? tab.runId : tab.exporting)

/** Whether what a query window is busy with was asked to stop so long ago that it may never, as in a file DuckDB reads in circles. */
export const hasNotStopped = (tab: Pick<QueryTab, 'status' | 'exporting' | 'runId' | 'cancelling' | 'stuck'>): boolean =>
  isCancelling(tab) && tab.stuck === tab.cancelling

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
  /**
   * The places in a script that the detail names after a "LINE", in their order, with the script they are in and the
   * query window it is of: the notice can still be there once another window is in front.
   */
  places?: { tabId: string; script: string; at: ScriptPlace[] }
  /** Statements to try, which the whole of the notice offers to open in a query window. They are in the detail too. */
  query?: string
  /** The data files that the query shows, when it is of those alone: its window is named after them. */
  queryOf?: string[]
  error: boolean
  /**
   * Set for news that also warns, as of a file that was saved but does not hold all of a result:
   * it is not a problem, but stays until the next action as one does, and not only for a moment.
   */
  stays?: true
  /** Set for the problem that text could not be put on the clipboard, which is taken back once text can. */
  notCopied?: true
  /**
   * Set for news found as the app gets the keyboard back, of scripts other programs changed meanwhile. The action that
   * brought the user back, a click on a tab or on Execute, likely comes just after it, before it could be read: that
   * one leaves it, and the next clears it as usual.
   */
  onReturn?: true
  /**
   * Of news said beside a problem, or beside other news that stays, what that said, which news found later is said
   * beside again: the user has not dealt with it yet, whatever else has happened to the files meanwhile.
   */
  besides?: Notice
  /**
   * Of news found as the user came back that a run started after, the run: what it ends with takes the place of the
   * news, as the user asked for that last.
   */
  untilRun?: string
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
  /** The same databases as the editor suggests names from them: see `withLastRead`. */
  namedCatalog: CatalogDatabase[]
  /** Why the engine could not read the catalog the last time, so that `catalog` may be out of date; null once it can. */
  catalogProblem: string | null
  /** DuckDB's keywords and functions, once the engine has sent them. */
  vocabulary: Vocabulary
  /** Database files that should be open but could not be opened. */
  unavailable: UnavailableDatabase[]
  /** Set while the database files of the last session are being opened again: one that is not in the catalog may still come. */
  reopening?: true
  /**
   * The databases of query windows that the catalog did not have when it last came. One that a run has just put its window
   * in is not among them: the catalog with it is still on its way.
   */
  absent?: string[]
  /**
   * Whether the engine has said which query windows are inside a transaction, which it does as
   * the page connects. After a reload the engine may have kept a transaction for a window, and
   * until it has said so the page does not know what closing would lose.
   */
  transactionsKnown: boolean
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

/** Name of the database every session starts with. */
export const DEFAULT_DATABASE = 'memory'

/** The name of a new query window, by its number. */
export const queryTitle = (number: number): string => `SQLQuery${number}.sql`

export function blankTab(id: string, number: number, database = DEFAULT_DATABASE, databaseFile?: string | null): QueryTab {
  return {
    id,
    title: queryTitle(number),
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

export function updateTab(state: AppState, tabId: string, update: (tab: QueryTab) => QueryTab): AppState {
  return { ...state, tabs: state.tabs.map((tab) => (tab.id === tabId ? update(tab) : tab)) }
}
