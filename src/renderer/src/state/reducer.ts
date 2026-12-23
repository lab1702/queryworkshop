import { fileName } from '../../../shared/files'
import type { FileColumns } from '../../../shared/fileSources'
import { sameName } from '../../../shared/names'
import type { CatalogDatabase, EngineEvent, WindowPlace } from '../../../shared/protocol'
import { databaseFileOf, notAttached, withLastRead } from './databaseLists'
import { withConflict } from '../openTransactions'
import { lostInMemory, lostInWindow } from './lostWithEngine'
import { blankTab, isBusy, queryTitle, updateTab } from './model'
import type { AppState, LogMessage, Notice, QueryTab, ResultPane, TabFile, UnavailableDatabase } from './model'
import { joinedNotice, noPlanNotice } from './notices'
import { isLocalPath, samePath } from './paths'
import { resultKey } from './rows'

export type Action =
  | { type: 'engine'; event: EngineEvent; now: number }
  /** `databaseFile` is the file of `database`, where that is known and need not be the one the catalog has under its name. */
  | { type: 'newTab'; id: string; database?: string; databaseFile?: string | null; file?: TabFile; title?: string; previewOf?: string; at?: number }
  /** A query window that was closed, as it was then. `at` is the place it had among the others, as in `newTab`; the last one if not given. */
  | { type: 'reopenTab'; id: string; closed: Pick<QueryTab, 'title' | 'previewOf' | 'database' | 'databaseFile' | 'dirty'>; at?: number }
  | { type: 'tabFile'; tabId: string; file: TabFile }
  | { type: 'tabDirty'; tabId: string; dirty: boolean }
  | { type: 'exporting'; tabId: string; runId: string; now: number }
  /** The save is over. */
  | { type: 'exporting'; tabId: string; runId: null }
  /** The run or save `runId` was asked to stop. */
  | { type: 'cancelling'; tabId: string; runId: string }
  /** The run or save `runId` has not stopped long after it was asked to. */
  | { type: 'notStopped'; tabId: string; runId: string }
  /** `file` is the file of `database`, as `QueryTab.databaseFile` has it. */
  | { type: 'setTabDatabase'; tabId: string; database: string; file?: string | null }
  /** A database that is gone for good, its file with it: its query windows go home. The windows of one that can be opened again stay in it, and this is not sent. */
  | { type: 'databaseDetached'; name: string; home: string }
  | { type: 'reopening' }
  | { type: 'unavailable'; databases: UnavailableDatabase[] }
  | { type: 'reopenFailed'; database: CatalogDatabase; error: string }
  | { type: 'forgetDatabase'; path: string }
  /**
   * `database` is where the window that takes the place of the last one starts, if not where that one was.
   * `notice` is news of the closing, which does not cover what the window then in front is busy with.
   */
  | { type: 'closeTab'; id: string; replacementId: string; database?: string; notice?: Notice }
  /** With `quietly`, what the status bar says stays: it is not the user who goes there. */
  | { type: 'activate'; id: string; quietly?: true }
  /** `to` is the place the window has once it is moved. */
  | { type: 'moveTab'; id: string; to: number }
  /** Only a window without a file: one on a file has the file's name. */
  | { type: 'renameTab'; id: string; title: string }
  /** `script` is as in `QueryTab`, also when only a part of it is run. */
  | { type: 'runStarted'; tabId: string; runId: string; now: number; planOnly?: boolean; actualPlans?: boolean; script?: string }
  | { type: 'setPane'; tabId: string; pane: ResultPane }
  | { type: 'toggleResults' }
  /** With `joins`, it does not take the place of a problem or warning that the status bar has to say, and is said with it. */
  | { type: 'notice'; notice: Notice | null; joins?: true }
  | { type: 'tabMovesFocus'; on: boolean }

/**
 * A query window where the engine says it is, with the temporary tables it says it has. Where the
 * engine could not say the file, the one known for a database of the same name still holds: a run
 * that was refused, because another file has the name now, leaves the window where it was.
 */
function placedAt(tab: QueryTab, { database, file, schema, temporary, variables }: WindowPlace): QueryTab {
  const known = sameName(database, tab.database) ? tab.databaseFile : undefined
  return { ...tab, database, databaseFile: file === undefined ? known : file, schema, temporary, variables }
}

/** The most files a query window keeps the columns of: those its last runs read. */
const MOST_FILES = 200

/** The files a query window knows the columns of, with those just learnt last. */
function withFiles(before: FileColumns = {}, learnt: FileColumns): FileColumns {
  const older = Object.entries(before).filter(([file]) => !Object.hasOwn(learnt, file))
  return Object.fromEntries([...older, ...Object.entries(learnt)].slice(-MOST_FILES))
}

/** Added to why the engine stopped, in a query window that had run BEGIN and not yet COMMIT or ROLLBACK. */
export const LOST_TRANSACTION =
  'The transaction that was open in this query window was rolled back. What you run here next is not part of it.'
/** The same for a window that was running something, which may have been past its COMMIT. */
export const MAYBE_LOST_TRANSACTION =
  'A transaction was open in this query window when this run began. Unless the run had committed it already, it was rolled back.'

/**
 * What the status bar says once the user does something else: nothing, as what it said was of what went before. News
 * found as the user came back stays for this one action more, as `Notice.onReturn` says.
 */
function afterAction(notice: Notice | null): Notice | null {
  if (!notice?.onReturn) return null
  const { onReturn: _once, ...rest } = notice
  return rest
}

/** What is said as Tab begins to move out of the editor. */
const TAB_MOVES_FOCUS = 'Tab now moves out of the editor to the rest of the window. Ctrl+Shift+M makes it indent again.'

/** News that stays as a run starts, until what the run ends with is known: see `Notice.untilRun`. */
function untilRun(notice: Notice | null, runId: string): Notice | null {
  return notice && { ...notice, untilRun: runId }
}

/**
 * News found as the user came back, said where the status bar has something to say that stays until the next action, as
 * a problem does: both are said, as either would otherwise take the place of the other.
 */
function besideProblem(shown: Notice | null, news: Notice | null): Notice | null {
  // News said beside a problem already is replaced by the newer news, and the problem stays. So does news that is a
  // problem itself, as of a file that saving will put in another encoding, when the user comes back again: only that
  // one problem is ever said beside the news, so that what the bar says does not grow each time.
  const problem = shown?.besides ?? (shown?.onReturn && !shown.error ? null : shown)
  if (!news?.onReturn || !(problem?.error || problem?.stays) || problem.text === news.text) return news
  const detail = [problem.detail ?? problem.text, news.detail ?? news.text].join('\n\n')
  const places = problem.places ? { places: problem.places } : {}
  const query = problem.query === undefined ? {} : { query: problem.query, ...(problem.queryOf ? { queryOf: problem.queryOf } : {}) }
  return { text: `${problem.text} ${news.text}`, detail, ...places, ...query, error: problem.error || news.error, stays: true, onReturn: true, besides: problem }
}

/** The state once the window in front has been seen, and how its last run ended with it. */
function frontSeen(state: AppState): AppState {
  return state.tabs.some((tab) => tab.id === state.activeId && tab.unseen !== undefined)
    ? updateTab(state, state.activeId, ({ unseen: _seen, ...tab }) => tab)
    : state
}

/**
 * A name for a window without a file, with a number after it where another has that name already and no folder tells the
 * two apart: both show the same data file, or neither shows one. `previewOf` is the data file this one shows. In the
 * name of a script the number is before the extension, as the name is also the one Save suggests for its file.
 */
function freeTitle(tabs: QueryTab[], title: string, previewOf: string | undefined): string {
  const taken = (name: string): boolean =>
    tabs.some((tab) => {
      const path = tab.file?.path ?? tab.previewOf
      const alike = path === undefined || previewOf === undefined ? path === previewOf : samePath(path, previewOf)
      return alike && tab.title === name
    })
  if (!taken(title)) return title
  // One that is opened again can have a number already. In a name the user gave, it is a part of the name.
  const [, bare, extension = ''] = (previewOf === undefined ? /^(.+?)(\.sql)?$/i : /^(.+?)(?: \(\d+\))?$/).exec(title) ?? ['', title]
  let number = 2
  while (taken(`${bare} (${number})${extension}`)) number++
  return `${bare} (${number})${extension}`
}

/** The query windows with one more, which has the place `at` among them, or as near to it as there is one. */
function withTab(tabs: QueryTab[], tab: QueryTab, at = tabs.length): QueryTab[] {
  return tabs.toSpliced(Math.max(0, at), 0, tab)
}

function applyEngineEvent(state: AppState, event: EngineEvent, now: number): AppState {
  switch (event.type) {
    case 'ready':
      return { ...state, engine: { state: 'ready', version: event.duckdbVersion, database: event.database } }
    case 'catalog':
      return {
        ...state,
        catalog: event.catalog,
        namedCatalog: withLastRead(event.catalog, state.namedCatalog),
        catalogProblem: null,
        unavailable: notAttached(state.unavailable, event.catalog),
        absent: state.tabs.map((tab) => tab.database).filter((name) => databaseFileOf(event.catalog, name) === undefined)
      }
    case 'vocabulary': {
      const { keywords, functions, types, help, settings, pragmas } = event
      return { ...state, vocabulary: { keywords, functions, types, help, settings, pragmas } }
    }
    case 'catalogFailed':
      // The catalog the page has stays, as the last one that could be read.
      return { ...state, catalogProblem: event.text }
    case 'formatted':
    case 'reply':
    case 'ending':
      // Answered through the engine client's promises, not through state.
      return state
    case 'transactions':
      // Only for a window that has run nothing in this page. The end of a run says whether it
      // left a transaction open, and says it of a later moment than this does.
      return {
        ...state,
        transactionsKnown: true,
        tabs: state.tabs.map((tab) =>
          tab.runId === null && event.tabIds.includes(tab.id)
            ? { ...tab, transaction: true, transactionFailed: event.failed?.includes(tab.id) === true }
            : tab
        )
      }
    case 'tabDatabases':
      // Only for a window that has run nothing in this page, as above: the end of a run says
      // where it left the window, and a window that is running is told then.
      return {
        ...state,
        tabs: state.tabs.map((tab) => {
          const said = tab.runId === null ? event.databases.find(({ tabId }) => tabId === tab.id) : undefined
          return said === undefined ? tab : placedAt(tab, said)
        })
      }
    case 'tabSchema':
      // Of the database it names: the window may have been switched again since.
      return updateTab(state, event.tabId, (tab) => (sameName(tab.database, event.database) ? { ...tab, schema: event.schema } : tab))
    case 'fileColumns':
      return updateTab(state, event.tabId, (tab) => ({ ...tab, files: withFiles(tab.files, event.files) }))
    case 'fatal': {
      const inMemory = event.stopped ? lostInMemory(state.catalog, state.engine.database) : null
      return {
        ...state,
        engine: { ...state.engine, state: 'failed' },
        // The engine's transactions ended with it, or it never opened: none are kept.
        transactionsKnown: true,
        catalog: [],
        namedCatalog: [],
        catalogProblem: null,
        tabs: state.tabs.map((was) => {
          // Its next connection is a new one, which starts in the main schema and has nothing temporary.
          const begun = was.schema === undefined && was.temporary === undefined && was.variables === undefined
          const tab = begun ? was : { ...was, schema: undefined, temporary: undefined, variables: undefined }
          const gone = event.stopped ? lostInWindow(was) : null
          const interrupted = tab.status === 'running'
          // The engine's transactions ended with it. A window that had one is told so, wherever the
          // user is: its next run would otherwise be taken for a part of it. So is one that had something of its own.
          if (!interrupted && !tab.transaction && gone === null && tab.id !== state.activeId) return tab
          const transaction = tab.transaction ? (interrupted ? MAYBE_LOST_TRANSACTION : LOST_TRANSACTION) : null
          const lost = [transaction, gone, inMemory].flatMap((text): LogMessage[] => (text === null ? [] : [{ severity: 'error', text }]))
          return {
            ...tab,
            transaction: false,
            transactionFailed: false,
            status: interrupted || tab.transaction || event.stopped ? 'error' : tab.status,
            stopped: event.stopped,
            restarted: event.restarted,
            ...(tab.id === state.activeId ? {} : { unseen: 'error' as const }),
            elapsedMs: interrupted && tab.startedAt !== null ? now - tab.startedAt : tab.elapsedMs,
            // A result that was still arriving is short of its rows, and saving it must say so.
            results: tab.results.map((result) => (result.done ? result : { ...result, done: true, partial: true })),
            messages: [...tab.messages, { severity: 'error', text: event.text }, ...lost],
            earlierPlans: undefined,
            pane: 'messages'
          }
        })
      }
    }
  }

  // Of a save as Parquet too, which is no run of the page's and leaves the last one as it was.
  if (event.type === 'progress') {
    const { runId, percent, line } = event
    return updateTab(state, event.tabId, (tab) =>
      runId === (tab.status === 'running' ? tab.runId : tab.exporting)
        ? { ...tab, progress: percent === null ? undefined : { percent, ...(line === undefined ? {} : { line }) } }
        : tab
    )
  }

  // Everything else belongs to one run; ignore events from a run the tab no longer shows.
  return updateTab(state, event.tabId, (tab) => {
    if (tab.runId !== event.runId || tab.status !== 'running') return tab
    switch (event.type) {
      case 'resultStart':
        return {
          ...tab,
          pane: tab.earlierPlans && tab.pane === 'plan' ? 'plan' : 'results',
          results: [
            ...tab.results,
            {
              key: resultKey(event.runId, event.resultId),
              resultId: event.resultId,
              columns: event.columns,
              rowCount: 0,
              done: false,
              truncated: false,
              source: event.source,
              ...(event.explained ? { explained: true } : {})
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
              ? { ...result, rowCount: event.rowCount, truncated: event.truncated, truncatedBy: event.truncatedBy, partial: event.partial, done: true }
              : result
          )
        }
      case 'message':
        return {
          ...tab,
          messages: [
            ...tab.messages,
            {
              severity: event.severity,
              text: event.conflict ? withConflict(event.text, event.conflict, state.tabs) : event.text,
              ...(event.place ? { place: event.place } : {}),
              ...(event.places ? { places: event.places } : {}),
              ...(event.drawn ? { drawn: true } : {})
            }
          ]
        }
      case 'plan':
        return { ...tab, plans: [...tab.plans, { ...event.plan, id: event.planId, number: event.number, ...(event.place ? { place: event.place } : {}) }] }
      case 'runEnd':
        return {
          ...placedAt(tab, event),
          // An estimated plan that was refused was never begun: the status bar has a notice of it.
          status: event.refused ? 'idle' : event.status,
          unplanned: event.unplanned,
          nothing: event.nothing,
          unseen: tab.id === state.activeId || event.refused || event.nothing !== undefined || event.status === 'cancelled' ? undefined : event.status,
          elapsedMs: event.refused ? null : event.elapsedMs,
          transaction: event.transaction === true,
          transactionFailed: event.transactionFailed === true,
          earlierPlans: undefined,
          // Like SSMS: show Messages when something went wrong or there is no grid to show.
          // A run that only made plans shows those, and so does one that made some while plans were showing already.
          pane:
            event.status === 'error'
              ? 'messages'
              : tab.results.length > 0
                ? tab.pane === 'plan' && (tab.plans.length === 0 || (tab.earlierPlans && event.status !== 'ok'))
                  ? 'results'
                  : // Nothing but plans that a grid shows on one line: Messages has them as they are read.
                    tab.pane === 'results' && tab.results.every(({ explained }) => explained)
                    ? 'messages'
                    : tab.pane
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
    case 'engine': {
      const next = applyEngineEvent(state, action.event, action.now)
      // How the run ends is said in place of the news kept as it started, also when it ended with the engine.
      const { event } = action
      const ended = event.type === 'fatal' || (event.type === 'runEnd' && next.notice?.untilRun === event.runId)
      const told = ended && next.notice?.untilRun !== undefined ? { ...next, notice: null } : next
      // Known here only now, as after a reload: what the page knows of itself it does not ask the engine for.
      const refused = event.type === 'runEnd' && event.refused && event.tabId === state.activeId
      return refused ? { ...told, notice: noPlanNotice(event.transactionFailed) } : told
    }
    case 'reopening':
      return { ...state, reopening: true }
    case 'unavailable':
      return { ...state, reopening: undefined, unavailable: notAttached(action.databases, state.catalog) }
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
      // A window that chooses the database it is in stays in its schema, and in another it is in main unless `tabSchema` says otherwise.
      return updateTab(state, action.tabId, (tab) => ({
        ...tab,
        database: action.database,
        databaseFile: action.file,
        schema: sameName(tab.database, action.database) ? tab.schema : undefined
      }))
    case 'databaseDetached':
      // Only the windows in that database, matched as DuckDB matches a name: "äpfel" is another
      // database from "Äpfel", and its windows stay where they are.
      return {
        ...state,
        tabs: state.tabs.map((tab) =>
          sameName(tab.database, action.name)
            ? { ...tab, database: action.home, databaseFile: databaseFileOf(state.catalog, action.home), schema: undefined }
            : tab
        )
      }
    case 'newTab': {
      // A new query window starts in the database of the one you were in, as in SSMS.
      const current = state.tabs.find((tab) => tab.id === state.activeId)
      const blank = startingTab(state, action.id, action.database, current)
      // A window on a file is named after the file and does not use up a query number.
      const named = action.file ? { ...blank, title: fileName(action.file.path), file: action.file } : blank
      const placed = action.databaseFile === undefined ? named : { ...named, databaseFile: action.databaseFile }
      // Nor does one that is given a name.
      const { title, previewOf } = action
      if (action.file || title !== undefined) {
        const tab = title === undefined ? placed : { ...placed, title: freeTitle(state.tabs, title, previewOf), previewOf }
        return { ...state, notice: afterAction(state.notice), tabs: withTab(state.tabs, tab, action.at), activeId: tab.id }
      }
      // The user may have given another window the name with this number.
      let number = state.nextNumber
      while (state.tabs.some((each) => !each.file && each.title === queryTitle(number))) number++
      const tab = { ...placed, title: queryTitle(number) }
      const nextNumber = number + 1
      return { ...state, notice: afterAction(state.notice), tabs: withTab(state.tabs, tab, action.at), activeId: tab.id, nextNumber }
    }
    case 'reopenTab': {
      // Under its own name, unless a window has been given that since, and in the database it was in: as when
      // the app starts, one that is gone by now is told of when something is run in it.
      const { title, previewOf, database, databaseFile, dirty } = action.closed
      const tab = { ...blankTab(action.id, 0, database, databaseFile), title: freeTitle(state.tabs, title, previewOf), previewOf, dirty }
      return { ...state, notice: afterAction(state.notice), tabs: withTab(state.tabs, tab, action.at), activeId: tab.id }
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
      const busy = front !== undefined && isBusy(front)
      return frontSeen({ ...state, notice: busy ? null : notice, tabs, activeId })
    }
    case 'tabFile':
      return updateTab(state, action.tabId, (tab) => ({
        ...tab,
        file: action.file,
        title: fileName(action.file.path),
        previewOf: undefined
      }))
    case 'moveTab': {
      const tab = state.tabs.find((each) => each.id === action.id)
      if (!tab) return state
      const tabs = state.tabs.filter((each) => each !== tab)
      tabs.splice(action.to, 0, tab)
      return { ...state, tabs }
    }
    case 'renameTab':
      return updateTab(state, action.id, (tab) => {
        const others = state.tabs.filter((each) => each !== tab)
        return tab.file ? tab : { ...tab, title: freeTitle(others, action.title, undefined), previewOf: undefined }
      })
    case 'exporting':
      return {
        ...updateTab(state, action.tabId, (tab) => ({
          ...tab,
          exporting: action.runId,
          exportStartedAt: action.runId === null ? undefined : action.now,
          progress: undefined
        })),
        // As when a run starts: what the status bar said before would hide that this is going on.
        notice: action.runId !== null ? afterAction(state.notice) : state.notice
      }
    case 'cancelling':
      return {
        ...updateTab(state, action.tabId, (tab) => ({ ...tab, cancelling: action.runId })),
        // What it said before would hide that the cancel was heard.
        notice: afterAction(state.notice)
      }
    case 'notStopped':
      return updateTab(state, action.tabId, (tab) => ({ ...tab, stuck: action.runId }))
    case 'tabDirty':
      // Reported on every edit, so nothing changes unless the answer did.
      return state.tabs.some((tab) => tab.id === action.tabId && tab.dirty !== action.dirty)
        ? updateTab(state, action.tabId, (tab) => ({ ...tab, dirty: action.dirty }))
        : state
    case 'activate':
      return state.tabs.some((tab) => tab.id === action.id)
        ? frontSeen({ ...state, notice: action.quietly ? state.notice : afterAction(state.notice), activeId: action.id })
        : state
    case 'runStarted':
      return {
        ...updateTab(state, action.tabId, (tab) => ({
          ...tab,
          runId: action.runId,
          status: 'running',
          unseen: undefined,
          results: [],
          stopped: undefined,
          restarted: undefined,
          planOnly: action.planOnly === true,
          unplanned: undefined,
          nothing: undefined,
          actualPlans: action.actualPlans === true,
          plans: [],
          earlierPlans: tab.pane === 'plan' && tab.plans.length > 0 && (action.planOnly || action.actualPlans) ? tab.plans : undefined,
          messages: [],
          script: action.script,
          startedAt: action.now,
          progress: undefined,
          elapsedMs: null
        })),
        notice: untilRun(afterAction(state.notice), action.runId),
        resultsVisible: true
      }
    case 'setPane':
      return updateTab(state, action.tabId, (tab) => ({ ...tab, pane: action.pane }))
    case 'toggleResults':
      return { ...state, resultsVisible: !state.resultsVisible }
    case 'notice':
      if (action.joins && action.notice && (state.notice?.error || state.notice?.stays)) return { ...state, notice: joinedNotice(action.notice, state.notice) }
      return { ...state, notice: besideProblem(state.notice, action.notice) }
    case 'tabMovesFocus': {
      // With the keyboard this is the way to a problem in the status bar, to read all of it: it must still be there. The
      // bar has a lasting item for this as well.
      const { notice } = state
      const kept = notice !== null && (notice.error || notice.stays) && notice.text !== TAB_MOVES_FOCUS
      return {
        ...state,
        tabMovesFocus: action.on,
        // Turning it on is told until the next action, so that it is not missed: a press of the key by
        // mistake would otherwise leave Tab doing something else with little to say why.
        notice: kept
          ? notice
          : action.on
            ? { text: TAB_MOVES_FOCUS, error: false, stays: true }
            : { text: 'Tab indents again and takes a suggestion.', error: false }
      }
    }
  }
}
