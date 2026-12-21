import { useCallback, useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react'
import { fileKind, fileName, previewScript, savedText } from '../../shared/files'
import { quotedName, sameName } from '../../shared/names'
import { sameStamp } from '../../shared/protocol'
import { trimBlanks } from '../../shared/tokens'
import type {
  AppCommand,
  AttachResult,
  CatalogDatabase,
  ExportResult,
  FileStamp,
  PieceLine,
  RunRequest,
  RunStatus,
  WriteOutcome
} from '../../shared/protocol'
import { exportEnd, exportRows, exportStart, formatOf, parquetNotice, savedNotice } from '../../shared/results'
import { closedQueries } from './closedQueries'
import type { ClosedQuery } from './closedQueries'
import { Editor } from './components/Editor'
import type { EditorHandle, RunText } from './components/Editor'
import { ContextMenu } from './components/ContextMenu'
import type { MenuState } from './components/ContextMenu'
import { ObjectExplorer } from './components/ObjectExplorer'
import type { DatabaseActions } from './components/ObjectExplorer'
import { ResultsPane, tabTarget } from './components/ResultsPane'
import { StatusBar } from './components/StatusBar'
import { engine, refusedUntouched } from './engineClient'
import { EDIT_EVENT, SELECT_ALL_EVENT, editTextBox, letterOf, undoKey } from './keys'
import { clearRecent, forgetRecent, noteDatabase, noteRecent, noteScript, publishRecent, recentKind, recentReadOnly } from './recent'
import { databaseSwitches } from './switches'
import type { SwitchResult } from './switches'
import { currentTheme, onThemeChange } from './theme'
import { inTurns } from './turns'
import {
  activeGrid,
  combinedNotice,
  databaseFileOf,
  dialogsClosed,
  dropRows,
  endSave,
  forgetSql,
  forgetStraySql,
  incompleteTabFile,
  initialState,
  forgetSavedDatabase,
  keepRows,
  keptConnections,
  loadDatabases,
  refreshableFile,
  reservedDatabases,
  noticesInTurns,
  openedFile,
  pageCloseRisks,
  reducer,
  rowStore,
  samePath,
  saveDatabases,
  saveSql,
  savedTabFile,
  saveTabs,
  sqlStorage,
  stageSql,
  startSave,
  strayTabs,
  tabCloseWarnings,
  tabOnFile
} from './state'
import type { Notice, QueryTab, ResultSet } from './state'
import type { Action, AppState, SavedDatabase, TabFile } from './state'

const isMac = window.queryWorkshop.platform === 'darwin'

type CommandSource = 'key' | 'menu' | 'button'

/** Height of the document column that is not editor or results: tabs, editor minimum, splitter, status bar. */
const DOCUMENT_FIXED_HEIGHT = 26 + 60 + 4 + 22
const MIN_RESULTS_HEIGHT = 60
const MIN_EXPLORER_WIDTH = 120
const MIN_DOCUMENT_WIDTH = 260
/** How far an arrow key moves a splitter. */
const SPLITTER_STEP = 10
/** Rows written to a file per message to the main process. */
const EXPORT_CHUNK_ROWS = 5000
/**
 * How long closing a query window waits for the engine to say whether it is inside a transaction,
 * as just after a reload, before it asks the user without knowing. As long as the main process
 * waits for the page's answer when the app is closed.
 */
const TRANSACTIONS_WAIT_MS = 2000

/** What is said when a query window's text did not fit in the space kept between sessions. */
const STORAGE_FULL: Notice = {
  text: 'There is too much query text to keep between sessions. Save your queries to files before closing Query Workshop.',
  detail:
    'Query Workshop keeps the text of every query window so that it is there again the next time you start it. ' +
    'The space for that is used up, so a window whose text did not fit will not come back with its unsaved changes.',
  error: true
}

/** Maps a key press to a command, using the SSMS shortcuts. */
function commandForKey(event: KeyboardEvent): AppCommand | null {
  const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
  const modOnly = mod && !event.altKey && !event.shiftKey
  if (event.key === 'F5' && plain) return 'execute'
  if ((event.key === 'Pause' || event.key === 'Cancel') && event.altKey) return 'cancel'
  if (event.key === 'F4' && modOnly) return 'closeQuery'
  // Ctrl+Tab on every platform, as in browsers and SSMS.
  if (event.key === 'Tab' && event.ctrlKey && !event.metaKey && !event.altKey) {
    return event.shiftKey ? 'previousQuery' : 'nextQuery'
  }
  if (event.shiftKey && event.altKey && !event.ctrlKey && !event.metaKey && letterOf(event) === 'f') return 'format'
  // Ctrl+M as in SSMS; on macOS Cmd+M minimizes the window, so Shift is added there.
  if (mod && !event.altKey && event.shiftKey === isMac && letterOf(event) === 'm') return 'toggleActualPlan'
  if (modOnly) {
    const letter = letterOf(event)
    if (letter === 'l') return 'estimatedPlan'
    if (letter === 'e') return 'execute'
    if (letter === 'r') return 'toggleResults'
    if (letter === 'n') return 'newQuery'
    if (letter === 'o') return 'openFile'
    if (letter === 's') return 'saveFile'
  }
  if (mod && event.shiftKey && !event.altKey) {
    if (letterOf(event) === 's') return 'saveFileAs'
    if (letterOf(event) === 't') return 'reopenQuery'
  }
  return null
}

/**
 * The size a key gives the pane a splitter sizes, or null when the key does not move it. The
 * arrows move the splitter the way they point, a step at a time; Home makes the pane as small as
 * it can be and End as large. `grows` is 1 when moving the splitter right or down makes the pane
 * larger, as for a pane before it, and -1 when it makes it smaller, as for one after it.
 */
export function splitterSize(
  direction: 'vertical' | 'horizontal',
  grows: 1 | -1,
  key: string,
  size: number,
  min: number,
  max: number
): number | null {
  const [back, forward] = direction === 'vertical' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
  const clamp = (to: number): number => Math.min(max, Math.max(min, to))
  if (key === back) return clamp(size - grows * SPLITTER_STEP)
  if (key === forward) return clamp(size + grows * SPLITTER_STEP)
  if (key === 'Home') return min
  if (key === 'End') return max
  return null
}

/**
 * The largest the results pane can be in a document column `documentHeight` high, which leaves
 * the tabs, the least of the editor, the splitter and the status bar room.
 */
export function maxResultsHeight(documentHeight: number): number {
  return Math.max(MIN_RESULTS_HEIGHT, documentHeight - DOCUMENT_FIXED_HEIGHT)
}

/** The widest the Object Explorer can be in a window `windowWidth` wide, which leaves the document room. */
export function maxExplorerWidth(windowWidth: number): number {
  return Math.max(MIN_EXPLORER_WIDTH, Math.min(600, windowWidth - MIN_DOCUMENT_WIDTH))
}

/**
 * Handle between two panes, which sizes one of them: dragged with the mouse, or with the arrow
 * keys, Home and End once it has the keyboard. `size` is the pane's size and `max` the largest it
 * can be, which the page keeps up to date as the window changes size, so that nothing here has
 * to measure the window while the page is drawn.
 */
export function Splitter({ direction, label, grows, size, min, max, onResize }: {
  direction: 'vertical' | 'horizontal'
  label: string
  grows: 1 | -1
  size: number
  min: number
  max: number
  onResize(size: number): void
}) {
  const origin = useRef<{ at: number; size: number } | null>(null)
  const position = (e: ReactPointerEvent): number => (direction === 'vertical' ? e.clientX : e.clientY)
  const clamp = (to: number): number => Math.min(max, Math.max(min, to))
  // As it is shown: a pane sized for a larger window is only as large as this one allows.
  const shown = clamp(size)
  return (
    <div
      className={`splitter splitter-${direction}`}
      role="separator"
      aria-orientation={direction}
      aria-label={label}
      aria-valuenow={Math.round(shown)}
      aria-valuemin={min}
      aria-valuemax={Math.round(max)}
      tabIndex={0}
      onPointerDown={(e) => {
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        origin.current = { at: position(e), size: shown }
      }}
      onPointerMove={(e) => {
        if (origin.current !== null) onResize(clamp(origin.current.size + grows * (position(e) - origin.current.at)))
      }}
      onPointerUp={() => (origin.current = null)}
      onPointerCancel={() => (origin.current = null)}
      onKeyDown={(e) => {
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
        const next = splitterSize(direction, grows, e.key, shown, min, max)
        if (next === null) return
        e.preventDefault()
        onResize(next)
      }}
    />
  )
}

/**
 * The databases the database box lists, and the one it shows. The query window's own database is
 * listed even if it is not attached (any more), so the box never lies. A name is matched as DuckDB
 * matches it, whatever its case, and shown as the catalog spells it, which is how the box lists it.
 */
export function databaseChoices(attached: string[], database: string): { names: string[]; value: string } {
  const listed = attached.find((name) => sameName(name, database))
  return listed === undefined ? { names: [database, ...attached], value: database } : { names: attached, value: listed }
}

/** What was done with the keys in the tab strip, which is to leave the keyboard there. */
export type TabKeys = { activated: string } | { closed: string }

/**
 * Whether what was done with the keys in the tab strip has come about: the tab gone to is
 * showing, or the tab closed is gone. Until then the keyboard is not to be put back in the strip.
 */
export function tabKeysDone(keys: TabKeys | null, activeId: string, tabs: { id: string }[]): boolean {
  if (!keys) return false
  return 'activated' in keys ? keys.activated === activeId : !tabs.some((tab) => tab.id === keys.closed)
}

/**
 * What a key with no modifier does in the query tab strip, from the tab `fromId`, the one that has
 * the keyboard: close it, go to the tab at an index, or nothing (null). Delete closes the tab, and
 * so does Backspace on a Mac, whose key labelled delete sends it.
 */
export function queryTabKey(
  tabs: { id: string }[],
  fromId: string,
  key: string,
  mac: boolean
): { close: string } | { activate: number } | null {
  const index = tabs.findIndex((tab) => tab.id === fromId)
  if (index === -1) return null
  if (key === 'Delete' || (mac && key === 'Backspace')) return { close: fromId }
  const next = tabTarget(tabs.length, index, key)
  return next === -1 ? null : { activate: next }
}

/** Whether a query's file does not have its text as it is now. One without a file is not marked: it never has. */
const changed = (tab: QueryTab): boolean => tab.file !== null && tab.dirty

/**
 * The query tabs above the editor, which is their panel, `panelId`. Tab stops at the tab that is
 * showing, and the arrow keys, Home and End go between the tabs as in the results pane; Delete
 * (or Backspace on a Mac) closes the tab the keyboard is on. The close buttons are for the mouse,
 * so they are left out of the Tab order and out of the tab list a screen reader is told of: Delete
 * and Ctrl+F4 do what they do. The tabs keep their width, and a strip too narrow for them all
 * scrolls: the button after it lists every query.
 * `byKeys` says that a tab was gone to or closed with the keys, and not with the mouse.
 */
export function QueryTabs({ tabs, activeId, panelId, tabIdOf, onActivate, onClose }: {
  tabs: QueryTab[]
  activeId: string
  panelId: string
  /** The id of a tab's element, which the panel is labelled by. */
  tabIdOf(id: string): string
  onActivate(id: string, byKeys: boolean): void
  onClose(id: string, byKeys: boolean): void
}) {
  const stripRef = useRef<HTMLDivElement>(null)
  const [list, setList] = useState<MenuState | null>(null)
  // The press that is to close the list closes it before the button hears of it, and must not open it again.
  const listClosed = useRef(false)
  const closeList = (): void => {
    setList(null)
    listClosed.current = true
    setTimeout(() => (listClosed.current = false))
  }
  const leaveClosed = useRef(false)

  // A tab the keyboard moved to, a new one, or one gone to with Ctrl+Tab may be scrolled out of
  // a strip too narrow for all of them: it is brought into view. So is one that a mark makes wider, but not
  // one that loses a mark: a query that ends must not take the strip from under the pointer.
  const active = tabs.find((tab) => tab.id === activeId)
  const place = `${activeId}\n${tabs.length}\n${active?.title}`
  const marks = active ? Number(changed(active)) + Number(active.status === 'running') : 0
  const last = useRef({ place: '', marks: 0 })
  useEffect(() => {
    const was = last.current
    last.current = { place, marks }
    if (was.place === place && marks <= was.marks) return
    stripRef.current?.querySelector('.doc-tab.is-active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [place, marks])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    // The tab the keys go from is the one that has the keyboard, which a right-click can put on a
    // tab that is not showing. Anywhere else in the strip they go from the tab that is showing.
    const focused = (event.target as Element).closest<HTMLElement>('[role="tab"]')?.dataset.tabId
    const action = queryTabKey(tabs, focused ?? activeId, event.key, isMac)
    if (!action) return
    event.preventDefault()
    if ('close' in action) {
      onClose(action.close, true)
      return
    }
    onActivate(tabs[action.activate].id, true)
    event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[action.activate]?.focus()
  }

  const strip = (
    <div
      className="doc-tabs"
      role="tablist"
      aria-label="Queries"
      ref={stripRef}
      onKeyDown={onKeyDown}
      // The strip only scrolls sideways, and a mouse wheel only turns the other way.
      onWheel={(event) => {
        if (event.deltaX !== 0 || event.deltaY === 0) return
        event.currentTarget.scrollLeft += event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY
      }}
    >
      {tabs.map((tab) => {
        const active = tab.id === activeId
        const running = tab.status === 'running'
        return (
          <div
            key={tab.id}
            role="presentation"
            className={'doc-tab' + (active ? ' is-active' : '')}
            onAuxClick={(e) => e.button === 1 && onClose(tab.id, false)}
          >
            <button
              role="tab"
              id={active ? tabIdOf(tab.id) : undefined}
              aria-selected={active}
              aria-controls={active ? panelId : undefined}
              aria-keyshortcuts={isMac ? 'Delete Backspace' : 'Delete'}
              data-tab-id={tab.id}
              tabIndex={active ? 0 : -1}
              className={'doc-tab-title' + (running ? ' is-running' : '') + (changed(tab) ? ' is-changed' : '')}
              // Says the whole of a long name that is cut short, and what the marks beside it are.
              title={[tab.file?.path ?? tab.title, ...(changed(tab) ? ['Unsaved changes'] : []), ...(running ? ['Executing'] : [])].join('\n')}
              onClick={() => onActivate(tab.id, false)}
            >
              {running && <span className="doc-tab-running" role="img" aria-label="Executing" />}
              <span className="doc-tab-name">{tab.title}</span>
              {changed(tab) && <span className="doc-tab-changed">*</span>}
            </button>
            <button
              className="doc-tab-close"
              aria-hidden="true"
              tabIndex={-1}
              title={`Close ${tab.title}`}
              // The keyboard stays where it is, as a click on a tab's close button in a browser leaves it.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onClose(tab.id, false)}
            >
              ×
            </button>
          </div>
        )
      })}
    </div>
  )

  return (
    <div className="doc-tab-bar">
      {strip}
      {tabs.length > 1 && (
        <button
          className="doc-tab-list"
          aria-haspopup="menu"
          aria-expanded={list !== null}
          aria-label="Open queries"
          title="Open queries"
          // As on a tab's close button: chosen or not, the keyboard goes back to where it was.
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={() => (leaveClosed.current = listClosed.current)}
          onClick={(e) => {
            const leave = leaveClosed.current
            leaveClosed.current = false
            if (leave) return
            const { left, bottom } = e.currentTarget.getBoundingClientRect()
            const items = tabs.map((tab) => ({
              label: `${tab.title}${changed(tab) ? '*' : ''}${tab.status === 'running' ? ' (executing)' : ''}`,
              title: tab.file?.path,
              current: tab.id === activeId,
              run: () => onActivate(tab.id, false)
            }))
            setList({ x: left, y: bottom, below: true, items })
          }}
        />
      )}
      {list && <ContextMenu menu={list} onClose={closeList} />}
    </div>
  )
}

/**
 * How reopening read-write a database file that was asked to be opened read-write, and was found
 * open read-only, went: see `reopensReadWrite`.
 */
export type ReadWriteReopen = { reopened: true } | { error: string }

/**
 * What to say once a database file is open: that it was opened, or was open already, and if the
 * query window could not be put in it, why. `moved` is null when the window was not to be moved,
 * and says it was closed when it was closed before it could be. `reopen` says how reopening it
 * read-write went, when it was found open read-only and was to be open read-write; `result` is
 * then how it is open now.
 */
export function attachNotice(
  path: string,
  result: AttachResult,
  moved: SwitchResult | null,
  reopen: ReadWriteReopen | null = null
): Notice {
  const opened =
    reopen && 'reopened' in reopen
      ? `"${result.name}" was open read-only, and is now open read-write`
      : result.alreadyAttached
        ? `"${result.name}" is already open${result.readOnly ? ' (read-only)' : ''}`
        : `Opened "${result.name}"${result.readOnly ? ' read-only' : ''}`
  const notMoved = moved && 'error' in moved ? moved.error : null
  if (reopen && 'error' in reopen) {
    // Said first: whatever is written in it now fails, which matters more than where the window is.
    const text = `${opened}, and could not be reopened read-write: ${reopen.error.split('\n')[0]}`
    return { text, detail: [path, reopen.error, ...(notMoved === null ? [] : [notMoved])].join('\n'), error: true }
  }
  if (notMoved === null) return { text: `${opened}.`, error: false }
  // Not told as a file that could not be opened: it is open, and the Object Explorer shows it. Only
  // the query window stays where it was, as one in a failed transaction that has not been rolled back does.
  const text = `${opened}, but this query window stays in its current database: ${notMoved.split('\n')[0]}`
  return { text, detail: `${path}\n${notMoved}`, error: true }
}

/**
 * Whether a database file asked to be opened is to be reopened read-write, having been found open
 * read-only already. Only one the app was launched with: on the command line, through "Open with"
 * or by a double-click, which opens it read-write even if it was open read-only last time. As the
 * app starts, the databases open last time are opened again first, in the mode they were in, and
 * the file is found among them. Not one the user has opened read-only, or made so, since the page
 * started (`chosenReadOnly`, by the paths DuckDB knows them by): that was their own choice.
 */
export function reopensReadWrite(
  launched: boolean,
  mode: 'open' | 'readOnly' | 'create',
  result: AttachResult,
  chosenReadOnly: readonly string[]
): boolean {
  if (!launched || mode !== 'open' || !result.alreadyAttached || !result.readOnly) return false
  return !chosenReadOnly.some((path) => samePath(path, result.path))
}

/**
 * What opening a database file says of the user's own choice of its mode, for `reopensReadWrite`:
 * true when they opened it read-only, false when they opened it read-write, null when it says nothing.
 * A file found open already was opened in its mode before; but asking for it read-only and finding
 * it so is a choice of that mode all the same, also when the last session had left it so.
 */
export function readOnlyChoice(mode: 'open' | 'readOnly' | 'create', result: AttachResult): boolean | null {
  if (!result.alreadyAttached) return mode === 'readOnly'
  return mode === 'readOnly' && result.readOnly ? true : null
}

/** Where the files the user has opened read-only are kept, so that a reload of the page does not forget them. */
const CHOSEN_READ_ONLY_KEY = 'queryworkshop.chosenReadOnly'

/**
 * The database files the user has opened read-only, or made so, since the app started. Kept for
 * the page's session only: the engine, and with it the databases, outlives a reload of the page,
 * but not the app.
 */
export function loadChosenReadOnly(): string[] {
  try {
    const kept: unknown = JSON.parse(sessionStorage.getItem(CHOSEN_READ_ONLY_KEY) ?? '[]')
    return Array.isArray(kept) ? kept.filter((path): path is string => typeof path === 'string') : []
  } catch {
    return []
  }
}

export function saveChosenReadOnly(paths: readonly string[]): void {
  try {
    sessionStorage.setItem(CHOSEN_READ_ONLY_KEY, JSON.stringify(paths))
  } catch {
    // Kept for this page only, then.
  }
}

/**
 * Whether a database file just opened is to put `tab` in it, the query window that was active
 * when it was asked for. Not a window that is gone, busy, or waiting to run something. Nor one
 * whose database has been chosen since (`chosenSince`): in its dropdown, by opening another file
 * for it, or by a USE run in it. The database chosen last is the one the window is to end in, and
 * what is run in it next runs there. Switches of it chosen before the file was asked for and still
 * pending do not keep it out: the move is made after them, as the file was asked for after them.
 */
export function movesToOpened(tab: QueryTab | undefined, since: { chosenSince: boolean; waiting: boolean }): tab is QueryTab {
  if (!tab || tab.status === 'running' || tab.exporting) return false
  return !since.chosenSince && !since.waiting
}

/**
 * Whether a run that has ended in `database` has put its query window in another database than it
 * was in, as a USE does: a choice of the window's database, as one made in its dropdown is (see
 * `movesToOpened`). A run waits for the window's switches, so the window shows where it began.
 */
export function runMovedWindow(tab: QueryTab | undefined, database: string): boolean {
  return tab !== undefined && !sameName(tab.database, database)
}

/**
 * How a database file given to the app is opened. From File > Open Recent it opens as it was last
 * open: one that was open read-only may have been opened that way to be safe. One given on the
 * command line, through "Open with" or by a double-click is opened read-write, as a double-click
 * opens a file in any other program.
 */
export function recentAttachMode(launched: boolean, wasReadOnly: boolean): 'open' | 'readOnly' {
  return !launched && wasReadOnly ? 'readOnly' : 'open'
}

/**
 * Which of the toolbar's run buttons can be pressed for the active query window. `waiting` says a
 * run of it waits for its database switches to be over: Cancel calls that run off, as Alt+Break and
 * Query > Cancel do, and on a Mac the toolbar and the menu are the only ways to. Execute and
 * Estimated Plan would send nothing meanwhile, as one run at a time waits.
 */
export function runButtons(tab: QueryTab, waiting: boolean): { run: boolean; cancel: boolean } {
  // Also while a result is being saved as Parquet: the engine is running its query again.
  const busy = tab.status === 'running' || tab.exporting !== null || waiting
  return { run: !busy, cancel: busy }
}

/**
 * What a failed reopen of a database read-only or read-write leaves to be remembered: the database
 * as it was open before (`before`), listed as not available, as the engine closed its file and could
 * open it neither way. Nothing when the engine refused the reopen before closing anything, as when
 * the database had been detached by the time the reopen's turn came: the user let that file go,
 * and listing it would have it opened again at the next launch.
 */
export function reopenFailure(before: CatalogDatabase | undefined, error: unknown): Action | null {
  if (!before || refusedUntouched(error)) return null
  return { type: 'reopenFailed', database: before, error: error instanceof Error ? error.message : String(error) }
}

/** Database files asked for together, for one query window: see `openFor`. */
interface OpenRequest {
  tabId: string
  /** The mark of the window's database taken as they were asked for: see `DatabaseSwitches.mark`. */
  mark: number
  /** Set once one of them is open. */
  opened: boolean
}

/**
 * How a save of a query window went: not saved (false), saved, or saved with the window's text
 * changed while the file was written, so that what was typed meanwhile is not in the file.
 */
export type SaveResult = false | 'saved' | 'changedSince'

/** The questions closing a query window asks, and how saving its text goes: see `askToCloseTab`. */
export interface CloseQuestions {
  confirmClose(name: string, warnings: string[]): Promise<boolean>
  confirmSave(name: string, incomplete: boolean): Promise<'save' | 'discard' | 'cancel'>
  save(): Promise<SaveResult>
}

/**
 * Asks what closing a query window would lose, and resolves to whether to close it. `find` gives the
 * window as it is now, and `heard` whether the engine has said which windows have a transaction, as
 * for `tabCloseWarnings`. A window on a file with unsaved changes is asked about saving them.
 *
 * The window can still be used while its text is saved, which can take a while on a slow drive, or
 * behind a save already under way. What is typed meanwhile is not in the file, and a query run
 * meanwhile, or a Parquet save, would go with the window. So once it is saved it is looked at again,
 * and asked about again if it has changed again or has something new to lose. Whether it has
 * changed again is the save's word: `find` may not have caught up with the save yet, and would
 * still say it has the changes that were just saved.
 */
export async function askToCloseTab(find: () => QueryTab | undefined, heard: boolean, ask: CloseQuestions): Promise<boolean> {
  // What the user has agreed to lose already, which is not asked about twice.
  const agreed = new Set<string>()
  // How the last save here went; none has been made yet.
  let saved: SaveResult | null = null
  for (;;) {
    const known = find()
    if (!known) return false
    // Its running query, export and open transaction go with its connection, as when the app is
    // closed, and are asked about as they are then.
    const warnings = tabCloseWarnings(known, heard)
    if (warnings.some((warning) => !agreed.has(warning))) {
      if (!(await ask.confirmClose(known.title, warnings))) return false
      for (const warning of warnings) agreed.add(warning)
    }
    // A query that was never a file is closed without asking: Reopen Closed Query brings it back.
    const asked = find()
    if (!asked) return false
    if (!asked.file || !(saved === null ? asked.dirty : saved === 'changedSince')) return true
    // A file a failed save left incomplete stays so if the changes are not saved, and the question
    // says so. One saved here since is whole.
    const answer = await ask.confirmSave(asked.title, saved === null && asked.file.incomplete === true)
    if (answer === 'cancel') return false
    if (answer === 'discard') return true
    saved = await ask.save()
    if (!saved) return false
  }
}

export function App() {
  const [state, dispatch] = useReducer(reducer, undefined, initialState)
  const stateRef = useRef<AppState>(state)
  // The windows the page started with. Only these can have a connection the engine kept from an
  // earlier page; a window made since has an id the engine has never seen.
  const startingTabIds = useRef(new Set(state.tabs.map((t) => t.id)))
  stateRef.current = state
  const editorRef = useRef<EditorHandle>(null)
  const documentRef = useRef<HTMLDivElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)

  const [explorerWidth, setExplorerWidth] = useState(260)
  const [resultsHeight, setResultsHeight] = useState(300)
  // The largest the two panes can be, measured when the window or the document column changes
  // size rather than each time the page is drawn, which is as often as rows arrive.
  const [explorerMax, setExplorerMax] = useState(() => maxExplorerWidth(window.innerWidth))
  const [resultsMax, setResultsMax] = useState(() => maxResultsHeight(800))
  useEffect(() => {
    const measure = (): void => setExplorerMax(maxExplorerWidth(window.innerWidth))
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])
  useEffect(() => {
    const column = documentRef.current
    if (!column) return
    const measure = (): void => setResultsMax(maxResultsHeight(column.clientHeight))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(column)
    return () => observer.disconnect()
  }, [])
  // Whether executing also shows each query's plan. The ref is for the command handler.
  const [actualPlan, setActualPlan] = useState(false)
  // Set by the main process, from this button or View > Dark Mode; heard here as the window changes.
  const [theme, setTheme] = useState(currentTheme)
  useEffect(() => onThemeChange(setTheme), [])
  const actualPlanRef = useRef(false)

  const activeTab = state.tabs.find((tab) => tab.id === state.activeId) ?? state.tabs[0]
  // Also while a result is being saved as Parquet: the engine is running its query again.
  const running = activeTab.status === 'running' || activeTab.exporting !== null

  const failed = useCallback((what: string, error: unknown) => {
    const text = error instanceof Error ? error.message : String(error)
    dispatch({ type: 'notice', notice: { text: `${what}: ${text.split('\n')[0]}`, detail: text, error: true } })
  }, [])

  /**
   * A fresh engine has nothing attached: open again what was open last time.
   * Runs as the connection opens, so these requests reach the engine before
   * any query does, and a query never finds its database missing.
   * While this is under way the catalog is incomplete and must not be saved.
   */
  const restoring = useRef(0)
  /** Database files the user chose to forget while their reopening was under way. */
  const forgotten = useRef(new Set<string>())
  /**
   * The remembered databases whose reopening has not been seen to succeed, until the list of
   * those not available has them. A file opened meanwhile must not be given one of their names:
   * a query window that shows the name means that database, and so does the remembered list.
   */
  const reopening = useRef(new Set<SavedDatabase>())
  const restoreDatabases = useCallback(() => {
    const saved = loadDatabases()
    if (saved.length === 0) return
    restoring.current++
    for (const database of saved) reopening.current.add(database)
    const attempts = saved.map((database) =>
      engine
        .request({ type: 'attach', path: database.path, readOnly: database.readOnly, create: false, alias: database.name })
        .then(
          () => {
            // It is attached under its name now, and the engine keeps that name from any other file.
            reopening.current.delete(database)
            return null
          },
          (error: unknown) => ({ ...database, error: error instanceof Error ? error.message : String(error) })
        )
    )
    void Promise.all(attempts).then((results) => {
      // Not those the user chose to forget while this was under way.
      const failed = results.flatMap((result) => (result && !forgotten.current.has(result.path) ? [result] : []))
      restoring.current--
      for (const database of reopening.current) if (forgotten.current.has(database.path)) reopening.current.delete(database)
      // Only for what was under way: a file that is opened again later is no longer forgotten.
      if (restoring.current === 0) forgotten.current.clear()
      // Those that failed stay listed, so they can be tried again or forgotten.
      dispatch({ type: 'unavailable', databases: failed })
      if (failed.length > 0) {
        dispatch({
          type: 'notice',
          notice: {
            text: `Could not reopen "${failed[0].name}": ${failed[0].error.split('\n')[0]}`,
            detail: failed.map((entry) => `${entry.name} (${entry.path})\n${entry.error}`).join('\n\n'),
            error: true
          }
        })
      }
    })
  }, [])

  /** What is to be told how a run ends, by the run: `stopped` when the engine stopped with it. */
  const awaited = useRef(new Map<string, (status: RunStatus | 'stopped') => void>())

  // Engine events: rows go to the row store, everything goes through the reducer.
  useEffect(() => {
    const unsubscribe = engine.subscribe((event) => {
      // The connections the engine has kept from before a reload. A window that did not come
      // back has nothing that could ever close its connection, which holds its temporary tables
      // and maybe a transaction that is in the way of detaching a database: it is closed, as
      // when a window is closed. Closing it counts as asking about it, so the second list does
      // not close it again.
      const kept = keptConnections(event)
      for (const tabId of strayTabs(stateRef.current.tabs, kept, engine.addressedTabs)) engine.send({ type: 'closeTab', tabId })
      keepRows(stateRef.current.tabs, event)
      // Told before the window shows it: a file being opened for the window must not then move it.
      if (event.type === 'runEnd' && runMovedWindow(stateRef.current.tabs.find((t) => t.id === event.tabId), event.database)) {
        switches.current.mark(event.tabId)
      }
      dispatch({ type: 'engine', event, now: Date.now() })
      if (event.type === 'fatal') {
        const stopped = [...awaited.current.values()]
        awaited.current.clear()
        for (const ended of stopped) ended('stopped')
      } else if (event.type === 'runEnd') {
        const ended = awaited.current.get(event.runId)
        awaited.current.delete(event.runId)
        ended?.(event.status)
      }
    })
    engine.onConnected = restoreDatabases
    engine.connect()
    return () => {
      engine.onConnected = null
      unsubscribe()
    }
  }, [restoreDatabases])

  // Those that failed are listed as not available once this render is done, and reserved from there on.
  useEffect(() => {
    if (restoring.current === 0) reopening.current.clear()
  }, [state.unavailable])

  // Remember which database files are open, once the engine's list is complete.
  useEffect(() => {
    if (state.engine.state !== 'ready' || restoring.current > 0) return
    saveDatabases(state.catalog, state.unavailable)
  }, [state.engine.state, state.catalog, state.unavailable])

  // Text left behind by query windows that did not come back would use up the space for good.
  useEffect(() => forgetStraySql(stateRef.current.tabs.map((tab) => tab.id)), [])

  const tabsSignature = state.tabs
    .map((tab) => `${tab.id}\n${tab.title}\n${tab.database}\n${tab.databaseFile}\n${tab.file?.path}\n${tab.file?.encoding}\n${tab.file?.stamp?.mtimeMs}\n${tab.file?.stamp?.size}\n${tab.file?.cr}\n${tab.file?.incomplete}\n${tab.file?.unfinished}\n${tab.dirty}`)
    .join('\n')
  useEffect(() => {
    saveTabs(stateRef.current)
  }, [tabsSignature, state.activeId, state.nextNumber])

  // A save that has been written but is not in the state yet: the file as the state
  // had it then, and as the save left it. The next save must go by the second, or it
  // would take its own earlier write for another program's.
  const written = useRef(new Map<string, { before: TabFile | null; after: TabFile }>())
  const saveNow = useCallback(
    async (tabId: string, as: boolean): Promise<SaveResult> => {
      const tab = stateRef.current.tabs.find((t) => t.id === tabId)
      if (!tab) return false
      const last = written.current.get(tabId)
      const current = last && last.before === tab.file ? last.after : tab.file
      let file = current
      // How the file should look if nobody else has touched it. Not known for a file this window was never on.
      let expected = current?.stamp
      // Whether the window's text was changed while the file was written, which the file then lacks.
      let changedSince = false
      try {
        if (!file || as) {
          // With the file's own path, so that the dialog opens in the folder the file is in.
          const path = await window.queryWorkshop.chooseSavePath(current?.path ?? tab.title)
          if (path === null) return false
          // Two windows on one file would overwrite each other's work without a word.
          // Nor onto a file another window is still being saved to, which it is not on yet.
          const others = stateRef.current.tabs.filter((t) => t.id !== tabId)
          if (tabOnFile(others, path)) {
            const text = `"${fileName(path)}" is open in another query window. Close that window first, or choose another name.`
            dispatch({ type: 'notice', notice: { text, detail: path, error: true } })
            return false
          }
          file = { path, encoding: current?.encoding ?? 'utf8', ...(current?.cr ? { cr: true } : {}) }
          // The Save As dialog has already asked about a file that is there.
          expected = undefined
        }
        const editor = editorRef.current
        if (!editor) return false
        // What is written is the text as it is now; typing while the file is being written stays unsaved.
        const { text: shown, version } = editor.snapshot(tabId)
        // With the line endings the file came in, where the editor could not hold them.
        const text = savedText(shown, file.cr === true)
        // The window's text is kept as it is now, and the save is noted as under way, before the
        // file is written to: if the app is stopped part-way, the next launch keeps that text and
        // does not show it the file, which may then hold only part of it.
        editor.flushSaves()
        const writing = file
        const write = (stamp?: FileStamp): Promise<WriteOutcome> => {
          startSave(stateRef.current, tabId, writing.path)
          return window.queryWorkshop.writeTextFile(writing.path, text, writing.encoding, stamp)
        }
        // The window's file as the save left it, for the note that it is under way to be taken off with.
        let leftFile: TabFile | undefined
        try {
          let outcome = await write(expected)
          if (!outcome.written && outcome.incomplete === undefined) {
            // Another program changed the file. Nothing was written; the user says which text stays.
            // Nor is anything being written while the user is asked.
            endSave(stateRef.current, tabId)
            // A save of this app's that did not finish may be what changed it: then the question says so.
            if (!(await window.queryWorkshop.confirmOverwrite(fileName(file.path), file.unfinished === true))) return false
            outcome = await write()
          }
          if (!outcome.written) {
            if (outcome.incomplete !== undefined) {
              // The write failed part-way, and what the file held could not be put back. The window
              // has the only whole copy of the text now: it stays changed, whatever is undone, until
              // a save succeeds, and the next save goes to this file as the failed one left it.
              const left = incompleteTabFile(file, outcome.stamp)
              const open = stateRef.current.tabs.find((t) => t.id === tabId)
              if (open) {
                leftFile = left
                written.current.set(tabId, { before: open.file, after: left })
                dispatch({ type: 'tabFile', tabId, file: left })
                editor.markUnsaved(tabId)
              }
              const reason = outcome.incomplete
              dispatch({
                type: 'notice',
                notice: {
                  text: `Could not save "${fileName(file.path)}", and the file on disk may now be incomplete: ${reason.split('\n')[0]}`,
                  detail:
                    `${file.path}\n${reason}\n\nThe save failed part-way, and what the file held before could not be put back. ` +
                    'This query window has the only whole copy of the text. Save again, or use Save As to save it to another file.',
                  error: true
                }
              })
            }
            return false
          }
          file = savedTabFile(file, outcome.stamp)
          const open = stateRef.current.tabs.find((t) => t.id === tabId)
          if (open) {
            leftFile = file
            written.current.set(tabId, { before: open.file, after: file })
            dispatch({ type: 'tabFile', tabId, file })
            // Told by the editor, as the page state is not up to date with the save until it is drawn
            // again. A window that had not been shown had no version when its text was taken, but it
            // may have been shown, and typed in, while the file was written: then its text says.
            const now = editor.snapshot(tabId)
            changedSince = version === null ? now.version !== null && now.text !== shown : now.version !== version
            // Its version from before it was shown is not one the editor knows, so that the text it
            // has now would be taken for what was saved: it stays changed until it is saved again.
            if (version === null && changedSince) editor.markUnsaved(tabId)
            else editor.markSaved(tabId, version)
            // A window on a file is only restored if its text was kept, even when that text is empty.
            saveSql(tabId, now.text)
          }
        } finally {
          endSave(stateRef.current, tabId, leftFile)
        }
        noteRecent(file.path, 'sql')
      } catch (error) {
        failed(`Could not save "${file ? fileName(file.path) : tab.title}"`, error)
        return false
      }
      dispatch({ type: 'notice', notice: { text: `Saved ${file.path}.`, error: false } })
      return changedSince ? 'changedSince' : 'saved'
    },
    [failed]
  )

  /**
   * Saves a query window's text to its file, asking for a file first if it has
   * none or `as` is set. Resolves to whether it was saved, as `SaveResult` says. Saves of one window
   * take turns: two at once would each write over the file the other knew.
   */
  const saveTurns = useRef(inTurns<SaveResult>())
  const saveTab = useCallback(
    (tabId: string, as: boolean): Promise<SaveResult> => saveTurns.current(tabId, () => saveNow(tabId, as)),
    [saveNow]
  )

  /**
   * The tab last gone to or closed with the keys in the tab strip, which is to have the keyboard
   * once that is done. Only set for a close as it is done: one that was asked about and called off
   * leaves the keyboard where it is.
   */
  const tabKeys = useRef<TabKeys | null>(null)

  /**
   * Resolves to true once the engine has said which query windows are inside a transaction, which
   * it does as the page connects, or once there is no engine to have kept one. It may not say for
   * a while: it says so once its database is open and the work of the page before this one has
   * let go, which a long Parquet save or the opening of a database can put off. Resolves to false
   * after TRANSACTIONS_WAIT_MS, so that closing a window is not put off for good, nor with nothing
   * to show for it.
   */
  const transactionsWaiting = useRef<(() => void)[]>([])
  useEffect(() => {
    if (state.transactionsKnown) for (const resolve of transactionsWaiting.current.splice(0)) resolve()
  }, [state.transactionsKnown])
  const transactionsHeard = useCallback(
    (): Promise<boolean> =>
      stateRef.current.transactionsKnown
        ? Promise.resolve(true)
        : new Promise((resolve) => {
            const heard = (): void => {
              clearTimeout(timer)
              resolve(true)
            }
            const timer = setTimeout(() => {
              transactionsWaiting.current = transactionsWaiting.current.filter((waiting) => waiting !== heard)
              resolve(false)
            }, TRANSACTIONS_WAIT_MS)
            transactionsWaiting.current.push(heard)
          }),
    []
  )

  /**
   * The database last chosen for each query window that has a switch the engine has not answered
   * yet, which the dropdown shows meanwhile. The engine makes a switch in turn with its other work
   * on databases, such as opening a large file for another window, so that can take seconds.
   */
  const [switching, setSwitching] = useState<ReadonlyMap<string, string>>(() => new Map())
  /** Every move of a query window's database goes through here: see `useTabDatabase`. */
  const switches = useRef(
    databaseSwitches((tabId, chosen) =>
      setSwitching((now) => {
        const next = new Map(now)
        if (chosen === null) next.delete(tabId)
        else next.set(tabId, chosen)
        return next
      })
    )
  )
  /**
   * The run of each query window that waits for its database switches to be over, as when F5 is
   * pressed just after a database is chosen. One at a time: pressing F5 again meanwhile sends no
   * second run. Taken out when the run is called off or its window is closed, and then not run.
   */
  const waitingRuns = useRef(new Map<string, object>())
  /**
   * The query windows with a run waiting, which the status bar says for as long as it waits: that
   * can be seconds, longer than a notice is shown.
   */
  const [waitingTabs, setWaitingTabs] = useState<ReadonlySet<string>>(() => new Set())
  /** Notes the run that waits in a query window, or with null that none does. */
  const setWaitingRun = (tabId: string, waiting: object | null): void => {
    if (waiting) waitingRuns.current.set(tabId, waiting)
    else if (!waitingRuns.current.delete(tabId)) return
    setWaitingTabs(new Set(waitingRuns.current.keys()))
  }

  /** The query windows closed last, for Reopen Closed Query. */
  const [closed] = useState(() => closedQueries())
  const closing = useRef(new Set<string>())
  const closeTab = useCallback(
    async (tabId: string, byKeys = false) => {
      const tab = stateRef.current.tabs.find((t) => t.id === tabId)
      if (!tab || closing.current.has(tabId)) return
      // Asked about once, however many times closing is tried while a question is open.
      closing.current.add(tabId)
      try {
        // After a reload the engine may have kept a transaction for this window, which it says
        // as the page connects. Until it has, the window's warnings would leave that out. One that
        // has run something here was told at the end of the run, and the engine's word is not for it;
        // nor is it for one made since the page started.
        const heard = tab.runId !== null || !startingTabIds.current.has(tabId) || (await transactionsHeard())
        // Not heard in time, the user is told that it may have a transaction, rather than kept
        // waiting or told nothing. Asked about until nothing new has come up while it was saved.
        const close = await askToCloseTab(() => stateRef.current.tabs.find((t) => t.id === tabId), heard, {
          confirmClose: (name, warnings) => window.queryWorkshop.confirmClose(name, warnings),
          confirmSave: (name, incomplete) => window.queryWorkshop.confirmSave(name, incomplete),
          save: () => saveTab(tabId, false)
        })
        if (!close) return
      } finally {
        closing.current.delete(tabId)
      }
      const current = stateRef.current.tabs.find((t) => t.id === tabId)
      if (!current) return
      // A run waiting for a database switch goes with the window, and is never sent. Nor are the
      // window's switches that are still to be sent: they would come after the window is closed.
      // The window that takes its place, if it was the last, is in the database chosen for it.
      const database = switches.current.chosen(tabId)
      // Taken from the editor, which has what was typed a moment ago. A window with nothing in it is not kept.
      const sql = editorRef.current?.snapshot(tabId).text ?? ''
      const { title, file, dirty } = current
      const scratch = file === null && trimBlanks(sql) !== ''
      if (file !== null || scratch) {
        const place =
          database === undefined
            ? { database: current.database, databaseFile: current.databaseFile }
            : { database, databaseFile: databaseFileOf(stateRef.current.catalog, database) }
        closed.add({ title, dirty, sql, ...place, ...(file ? { path: file.path } : {}) })
      }
      setWaitingRun(tabId, null)
      switches.current.close(tabId)
      engine.send({ type: 'closeTab', tabId })
      passedOver.current.delete(tabId)
      dropRows(current)
      forgetSql(tabId)
      written.current.delete(tabId)
      if (byKeys) tabKeys.current = { closed: tabId }
      // Its text is nowhere else, and it was closed without a question.
      const notice = scratch
        ? { text: `Closed ${title}. ${isMac ? '⇧⌘T' : 'Ctrl+Shift+T'} brings it back.`, error: false }
        : undefined
      dispatch({ type: 'closeTab', id: tabId, replacementId: crypto.randomUUID(), database, notice })
    },
    [closed, saveTab, transactionsHeard]
  )

  /**
   * Makes `database` the current database of a tab. Resolves to its name, or to the reason it failed.
   * Every move of a window's database goes through here, the dropdown's and that of a database file
   * just opened, and is pending until the engine has answered: after the window's switches before
   * it, and before whatever is to run in the window then. `opened` is for a file just opened: which
   * it is, where the catalog may not have it yet, and the mark of the request it was opened for.
   */
  const useTabDatabase = (tabId: string, database: string, opened?: { file: string; mark: number }): Promise<SwitchResult> => {
    const send = async (): Promise<SwitchResult> => {
      try {
        const name = await engine.request<string>({ type: 'useDatabase', tabId, database })
        const file = opened ? opened.file : databaseFileOf(stateRef.current.catalog, name)
        dispatch({ type: 'setTabDatabase', tabId, database: name, file })
        return { name }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }
    return switches.current.begin(tabId, database, send, opened?.mark)
  }

  const switchDatabase = useCallback(
    async (tabId: string, database: string) => {
      const result = await useTabDatabase(tabId, database)
      if ('error' in result) failed(`Could not switch to "${database}"`, result.error)
    },
    [failed]
  )

  /**
   * The database files the user has opened read-only, or made so, since the page started, by the
   * paths DuckDB knows them by. A file the app is launched with leaves these as they are.
   */
  // Read once, and not at every render.
  const [chosenAtStart] = useState(loadChosenReadOnly)
  const chosenReadOnly = useRef<string[]>(chosenAtStart)
  const chooseReadOnly = (path: string, readOnly: boolean): void => {
    const others = chosenReadOnly.current.filter((other) => !samePath(other, path))
    chosenReadOnly.current = readOnly ? [...others, path] : others
    saveChosenReadOnly(chosenReadOnly.current)
  }

  /**
   * Reopens an attached database read-only or read-write. Resolves to null once it is, or to why
   * it is not. One that could be opened neither way stays listed as not available.
   */
  const reopenDatabase = useCallback(async (name: string, readOnly: boolean): Promise<string | null> => {
    // As it was open before: the engine closes the file to reopen it, and if it can open it
    // neither way, this is what must stay remembered.
    const before = stateRef.current.catalog.find((entry) => entry.name === name)
    try {
      await engine.request({ type: 'setReadOnly', name, readOnly })
      return null
    } catch (error) {
      // Not when the engine refused before closing the file, as for a database detached ahead of this.
      const lost = reopenFailure(before, error)
      if (lost) dispatch(lost)
      return error instanceof Error ? error.message : String(error)
    }
  }, [])

  /**
   * The database file each query window was not put in because another file had been asked for
   * since. That one is to have the window, but if it cannot be opened, this one is.
   */
  const passedOver = useRef(new Map<string, { mark: number; name: string; path: string }>())

  /**
   * Notes that database files are to be opened for the query window `tabId`, for all the files that
   * are asked for together. Taken as they are asked for, and not as each has its turn: a large file
   * takes a while to open, and a window the user has gone to meanwhile must not find itself in
   * another database. Counted as a choice of the window's database, so of two requests for it the
   * one made last wins. `end` is called once they have all been dealt with.
   */
  const openFor = (tabId: string): OpenRequest => ({ tabId, mark: switches.current.mark(tabId), opened: false })
  const endOpenFor = async ({ tabId, mark, opened }: OpenRequest): Promise<void> => {
    if (opened) return
    // Nothing was opened, so nothing was chosen: a file asked for before these may have the window.
    switches.current.withdraw(tabId, mark)
    const last = passedOver.current.get(tabId)
    if (!last || switches.current.chosenSince(tabId, last.mark)) return
    passedOver.current.delete(tabId)
    const tab = stateRef.current.tabs.find((t) => t.id === tabId)
    const since = { chosenSince: false, waiting: waitingRuns.current.has(tabId) }
    if (movesToOpened(tab, since)) await useTabDatabase(tabId, last.name, { file: last.path, mark: last.mark })
  }

  /**
   * Attaches a database file and puts the query window it was asked for in it. Reports
   * nothing itself: resolves to what to tell the user, and to the database the
   * query window is now in, if it moved. `launched` is for a file the app was
   * launched with, which is opened read-write: see `reopensReadWrite`.
   *
   * The window stays where it is if the user has chosen another database for it
   * since the file was asked for: see `movesToOpened`.
   */
  const attachDatabase = useCallback(
    async (
      path: string,
      mode: 'open' | 'readOnly' | 'create',
      request: OpenRequest,
      launched = false
    ): Promise<{ notice: Notice; database?: string }> => {
      const problem = (text: string): Notice => ({
        text: `Could not open "${fileName(path)}": ${text.split('\n')[0]}`,
        detail: `${path}\n${text}`,
        error: true
      })
      const { tabId, mark } = request
      try {
        const result = await engine.request<AttachResult>(() => ({
          type: 'attach',
          path,
          readOnly: mode === 'readOnly',
          create: mode === 'create',
          // A database that is not available keeps its name: query windows still refer to it.
          // If this is its file, it comes back under that name, and no other file is given it.
          // The engine tells which it is: it knows a file by its real name, whatever link or
          // mapped folder the path here goes through.
          // Made up as it is sent: if it starts the engine, the databases reopened as the
          // connection opens are sent first, and their names are reserved by then.
          unavailable: reservedDatabases(stateRef.current.unavailable, [...reopening.current], forgotten.current)
        }))
        request.opened = true
        let opened = result
        let reopen: ReadWriteReopen | null = null
        if (reopensReadWrite(launched, mode, result, chosenReadOnly.current)) {
          const why = await reopenDatabase(result.name, false)
          reopen = why === null ? { reopened: true } : { error: why }
          if (why === null) opened = { ...result, readOnly: false }
        } else {
          const readOnly = readOnlyChoice(mode, result)
          if (readOnly !== null) chooseReadOnly(result.path, readOnly)
        }
        const tab = stateRef.current.tabs.find((t) => t.id === tabId)
        const since = { chosenSince: switches.current.chosenSince(tabId, mark), waiting: waitingRuns.current.has(tabId) }
        // Kept for if the files asked for since cannot be opened. Of those passed over, the last asked for.
        if (since.chosenSince && mark >= (passedOver.current.get(tabId)?.mark ?? 0)) {
          passedOver.current.set(tabId, { mark, name: result.name, path: result.path })
        }
        // After the window's switches that are still pending, all of them chosen before the file was asked for.
        const moved = movesToOpened(tab, since) ? await useTabDatabase(tab.id, result.name, { file: result.path, mark }) : null
        // As it is open now, which is not what was asked for if it was open already. Noted even when
        // the query window could not be put in it: the file is open all the same, and is reopened next time.
        noteDatabase(path, opened.path, opened.readOnly)
        const database = moved && 'name' in moved ? moved.name : undefined
        return { notice: attachNotice(path, opened, moved, reopen), database }
      } catch (error) {
        return { notice: problem(error instanceof Error ? error.message : String(error)) }
      }
    },
    [reopenDatabase]
  )

  /**
   * Opens a new query window holding `sql`, in `database`, and runs it if asked.
   * Returns whether its text was kept for the next session. Opening the window
   * clears what the status bar said, so it is for the caller to say when it was not.
   * `ended` is told how the run ended.
   */
  const openQueryWindow = useCallback((sql: string, database: string | undefined, run: boolean, ended?: (status: RunStatus | 'stopped') => void): boolean => {
    const id = crypto.randomUUID()
    const kept = stageSql(id, sql)
    dispatch({ type: 'newTab', id, database })
    if (run) {
      const runId = crypto.randomUUID()
      if (ended) awaited.current.set(runId, ended)
      dispatch({ type: 'runStarted', tabId: id, runId, now: Date.now(), script: sql })
      const file = database === undefined ? undefined : databaseFileOf(stateRef.current.catalog, database)
      engine.send({ type: 'run', tabId: id, runId, sql, database, file })
    }
    return kept
  }, [])

  /**
   * Opens a script file in a query window of its own, or goes to the window it is already open in,
   * or being saved to it from. Resolves to what to tell the user, if anything. `was` is the window it
   * was closed in, for one that is opened again: it goes back to its database, and its text is
   * what there is when the file cannot be read.
   */
  /** Files being read right now, so a second request for one of them does not open it twice. */
  const opening = useRef(new Set<string>())
  const openScript = useCallback(async (given: string, was?: ClosedQuery): Promise<Notice | null> => {
    const openIn = (path: string): boolean => {
      const open = tabOnFile(stateRef.current.tabs, path)
      if (open) {
        dispatch({ type: 'activate', id: open.id })
        // By the name the window has the file under. One it is still being saved to is noted once it is.
        if (open.file && samePath(open.file.path, path)) noteScript(given, open.file.path)
      }
      return open !== undefined
    }
    const keyOf = (path: string): string => (window.queryWorkshop.platform === 'linux' ? path : path.toLowerCase())
    if (openIn(given)) return null
    const key = keyOf(given)
    // Should the file prove to be gone, the text it is being reopened for is still kept.
    const beingOpened = (): null => {
      if (was) closed.add(was)
      return null
    }
    if (opening.current.has(key)) return beingOpened()
    opening.current.add(key)
    const keys = [key]
    try {
      const file = await window.queryWorkshop.readTextFile(given)
      // Known from here on by its real name, which a dropped file or a link to it need not be given by.
      // Under that name it may be open already, or being opened by another way of spelling it.
      const path = file.path ?? given
      if (keyOf(path) !== key) {
        if (openIn(path) || opening.current.has(keyOf(path))) return beingOpened()
        opening.current.add(keyOf(path))
        keys.push(keyOf(path))
      } else if (openIn(path)) {
        // Another window has been saved to it, or is being, since it was asked for.
        return null
      }
      const id = crypto.randomUUID()
      const opened = openedFile(path, file)
      const kept = stageSql(id, opened.text)
      // It starts in the database the window it is opened from was last put in, as a new query does.
      const place = was
        ? { database: was.database, databaseFile: was.databaseFile }
        : { database: switches.current.chosen(stateRef.current.activeId) }
      dispatch({ type: 'newTab', id, file: opened.file, ...place })
      noteScript(given, path)
      if (!kept) {
        // Said again here, because opening the window cleared what the status bar said.
        return {
          text: `"${fileName(path)}" is open, but there is too much query text to keep between sessions. Save your changes to it before closing Query Workshop.`,
          detail: path,
          error: true
        }
      }
      if (!file.converted) return null
      // Marked as a problem so that it stays on screen: it is the only word the user gets about this.
      return {
        text: `"${fileName(path)}" is not UTF-8. It was read as Windows-1252 and will be saved as UTF-8.`,
        detail: `${path}\nIt was read as Windows-1252 and will be saved as UTF-8.`,
        error: true
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      const problem = `Could not open "${fileName(given)}": ${text.split('\n')[0]}`
      const detail = `${given}\n${text}`
      if (was === undefined || trimBlanks(was.sql) === '') return { text: problem, detail, error: true }
      const id = crypto.randomUUID()
      const kept = stageSql(id, was.sql)
      dispatch({ type: 'reopenTab', id, closed: { ...was, dirty: true } })
      const rest = kept ? '' : ' There is too much query text to keep between sessions, so save it before closing Query Workshop.'
      return { text: `${was.title} was opened with the text it had, not from its file. ${problem}${rest}`, detail, error: true }
    } finally {
      // The new window is in the state by the time anything else can run, so the check above takes over.
      setTimeout(() => keys.forEach((done) => opening.current.delete(done)), 0)
    }
  }, [])

  /** Opens the query window closed last again: from its file, or with the text it had. */
  const reopenClosed = useCallback(async () => {
    let last = closed.take()
    // One whose file has been opened again since is not closed any more.
    while (last?.path !== undefined && tabOnFile(stateRef.current.tabs, last.path)) last = closed.take()
    if (!last) {
      dispatch({ type: 'notice', notice: { text: 'There is no closed query to reopen.', error: false } })
      return
    }
    if (last.path !== undefined) {
      const notice = await openScript(last.path, last)
      if (notice) dispatch({ type: 'notice', notice })
      return
    }
    const id = crypto.randomUUID()
    const kept = stageSql(id, last.sql)
    dispatch({ type: 'reopenTab', id, closed: last })
    if (!kept) dispatch({ type: 'notice', notice: STORAGE_FULL })
  }, [closed, openScript])

  // A query window on a file comes back with the text it had. If another program has changed
  // the file since, a window without changes of its own shows the file as it is now. One with
  // changes keeps them: saving it asks first. Looked into after the window is up, not before.
  useEffect(() => {
    const refresh = async (tabId: string): Promise<void> => {
      // Not a window with changes, nor one whose file a failed save of this app's left incomplete.
      const found = (): TabFile | null => refreshableFile(stateRef.current.tabs.find((t) => t.id === tabId))
      const kept = found()
      if (!kept) return
      const onDisk = await window.queryWorkshop.fileStamp(kept.path)
      // A file that is gone or out of reach leaves the window as it is.
      if (!onDisk || (kept.stamp && sameStamp(kept.stamp, onDisk))) return
      const file = await window.queryWorkshop.readTextFile(kept.path)
      // By its real name from now on: one kept from an earlier session may have been opened by another.
      const opened = openedFile(file.path ?? kept.path, file)
      // Meanwhile the window may have been typed in, closed or saved elsewhere.
      const now = found()
      if (!now || now.path !== kept.path || !editorRef.current?.reload(tabId, opened.text)) return
      dispatch({ type: 'tabFile', tabId, file: opened.file })
      if (file.converted) {
        const text = `"${fileName(kept.path)}" is not UTF-8. It was read as Windows-1252 and will be saved as UTF-8.`
        dispatch({ type: 'notice', notice: { text, detail: `${kept.path}\n${text}`, error: true } })
      }
    }
    // A file that cannot be read now is not a problem to report: the window still has its text.
    for (const tab of stateRef.current.tabs) void refresh(tab.id).catch(() => {})
  }, [])

  /** Asks for a database file and opens it. */
  const openDatabase = useCallback(
    async (mode: 'open' | 'readOnly' | 'create') => {
      const tabId = stateRef.current.activeId
      const path = await window.queryWorkshop.chooseDatabase(mode === 'create' ? 'create' : 'open')
      if (path === null) return
      const request = openFor(tabId)
      const { notice } = await attachDatabase(path, mode, request)
      await endOpenFor(request)
      dispatch({ type: 'notice', notice })
    },
    [attachDatabase]
  )

  /**
   * Opens files dropped on the window or picked in the Open dialog: a database
   * file is attached; a script gets a query window; data files get a new query
   * window with a preview query for each, which is run. `tabId` is the query window
   * they are opened for, the active one as they were asked for.
   */
  const openFiles = useCallback(
    async (paths: string[], tabId: string) => {
      const notices: Notice[] = []
      // The database a dropped database file put the query window in, if any.
      let attached: string | undefined
      const databases = paths.filter((path) => fileKind(path) === 'database')
      if (databases.length > 0) {
        const request = openFor(tabId)
        for (const path of databases) {
          const result = await attachDatabase(path, 'open', request)
          notices.push(result.notice)
          attached = result.database ?? attached
        }
        await endOpenFor(request)
      }

      const scriptNotices: Notice[] = []
      for (const path of paths) {
        if (fileKind(path) !== 'sql') continue
        const notice = await openScript(path)
        if (notice) scriptNotices.push(notice)
      }

      const sql = previewScript(paths)
      if (sql !== '') {
        // The preview's window starts in the database of the active one, which a switch of it that
        // is under way decides: it is waited for, and the database it left the window in is taken,
        // which the state may not have yet.
        const activeId = stateRef.current.activeId
        const moved = switches.current.pending(activeId) ? (await switches.current.settled(activeId)).name : undefined
        const current = stateRef.current
        const active = moved ?? current.tabs.find((tab) => tab.id === activeId)?.database
        // The preview needs no particular database, so one that is not attached must not stop it.
        const usable = active !== undefined && current.catalog.some((entry) => sameName(entry.name, active))
        const database = attached ?? (usable ? active : current.engine.database || 'memory')
        // Among the notices of the drop, or the one about a database opened with it would take its place.
        if (!openQueryWindow(sql, database, true)) notices.push(STORAGE_FULL)
      }

      const unknown = paths.filter((path) => fileKind(path) === null)
      if (unknown.length > 0) {
        const names = unknown.map(fileName)
        const kinds = 'Query Workshop opens SQL, CSV, TSV, JSON, Parquet and DuckDB database files.'
        const text =
          names.length === 1 ? `Cannot open "${names[0]}": ${kinds}` : `Cannot open ${names.length} of the files: ${kinds}`
        notices.push({ text, detail: unknown.join('\n'), error: true })
      }

      notices.push(...scriptNotices)

      // One notice for the whole drop, after the new window (which clears notices): problems first.
      const shown = combinedNotice(notices)
      if (shown) dispatch({ type: 'notice', notice: shown })
    },
    [attachDatabase, openQueryWindow, openScript]
  )

  // Files dragged in from the desktop or a file manager. Handled ahead of the
  // editor, which would otherwise take the drop and insert the file's text.
  const [dropping, setDropping] = useState(false)
  useEffect(() => {
    const hasFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes('Files') ?? false
    // Said on dragenter too. The browser sends that alone when what is under the pointer has changed,
    // be it that the pointer moved or that the editor drew itself anew, and files let go right then
    // are dropped only if it was answered: with dragover alone, such a drop was lost without a word.
    const onDragOver = (event: DragEvent): void => {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer!.dropEffect = 'copy'
      setDropping(true)
    }
    const onDragLeave = (event: DragEvent): void => {
      // Leaving the window, not moving between elements inside it.
      if (event.relatedTarget === null) setDropping(false)
    }
    const onDrop = (event: DragEvent): void => {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      setDropping(false)
      const files = Array.from(event.dataTransfer?.files ?? [])
      const paths = files.map((file) => window.queryWorkshop.pathForFile(file)).filter((path) => path !== '')
      if (paths.length > 0) void openFiles(paths, stateRef.current.activeId)
      else dispatch({ type: 'notice', notice: { text: 'Only files on this computer can be dropped here.', error: true } })
    }
    window.addEventListener('dragenter', onDragOver, true)
    window.addEventListener('dragover', onDragOver, true)
    window.addEventListener('dragleave', onDragLeave, true)
    window.addEventListener('drop', onDrop, true)
    return () => {
      window.removeEventListener('dragenter', onDragOver, true)
      window.removeEventListener('dragover', onDragOver, true)
      window.removeEventListener('dragleave', onDragLeave, true)
      window.removeEventListener('drop', onDrop, true)
    }
  }, [openFiles])

  const databaseActions: DatabaseActions = {
    open: (mode) => void openDatabase(mode),
    refresh: () => engine.send({ type: 'refreshCatalog' }),
    newQuery: (database) => dispatch({ type: 'newTab', id: crypto.randomUUID(), database }),
    saveToFile: async (name) => {
      const path = await window.queryWorkshop.chooseDatabase('create')
      if (path === null) return
      try {
        const result = await engine.request<AttachResult>(() => ({
          type: 'attach',
          path,
          readOnly: false,
          create: true,
          unavailable: reservedDatabases(stateRef.current.unavailable, [...reopening.current], forgotten.current)
        }))
        // Without a copy the file is an empty database, in the way of trying again under the same name.
        const ended = async (status: RunStatus | 'stopped'): Promise<void> => {
          const problem = (text: string, why?: string): void =>
            dispatch({ type: 'notice', notice: { text, detail: why === undefined ? path : `${path}\n${why}`, error: true } })
          if (status === 'ok' || status === 'stopped') noteDatabase(path, result.path, result.readOnly)
          if (status === 'ok') return
          if (status === 'stopped') {
            return problem(`The database engine stopped before the copy to "${fileName(path)}" was done. The new file is still there, and may be empty.`)
          }
          const nothing = `Nothing was saved to "${fileName(path)}": the copy ${status === 'cancelled' ? 'was cancelled' : 'failed, as Messages says'}.`
          try {
            const left = await engine.request<string | null>({ type: 'detach', name: result.name, discard: result.path })
            dispatch({ type: 'databaseDetached', name: result.name, home: stateRef.current.engine.database || 'memory' })
            problem(`${nothing} The new file ${left === null ? 'was' : 'could not be'} deleted.`, left ?? undefined)
          } catch (error) {
            const attached = stateRef.current.catalog.some((database) => database.path !== null && samePath(database.path, result.path))
            if (attached) noteDatabase(path, result.path, result.readOnly)
            const why = error instanceof Error ? error.message : String(error)
            problem(`${nothing} The new file is still there${attached ? ', and open' : ''}.`, why)
          }
        }
        // What a transaction has not committed no other connection sees, and so neither does the copy.
        const open = stateRef.current.tabs.filter((tab) => tab.transaction).map((tab) => tab.title.replace(/[\r\n]/g, ' '))
        // Run in a query window, where it can be seen and cancelled, and says what went wrong.
        const sql =
          '-- Copies the in-memory database to the new database file. What you change in memory after this is not in the file.\n' +
          (open.length > 0 ? `-- Not copied: what is not committed yet in the open transaction of ${open.join(', ')}.\n` : '') +
          `COPY FROM DATABASE ${quotedName(name)} TO ${quotedName(result.name)};\n`
        const kept = openQueryWindow(sql, result.name, true, (status) => void ended(status))
        if (!kept) dispatch({ type: 'notice', notice: STORAGE_FULL })
        else if (open.length > 0) {
          const text = 'What an open transaction has not committed is not copied. Commit it and save again to have it in a file.'
          dispatch({ type: 'notice', notice: { text, detail: open.join('\n'), error: false, stays: true } })
        }
      } catch (error) {
        failed(`Could not create "${fileName(path)}"`, error)
      }
    },
    script: async (action, database, object) => {
      try {
        const sql = await engine.request<string>({
          type: 'script',
          action,
          database,
          schema: object.schema,
          name: object.name
        })
        // Looking at data runs at once, as in SSMS; a script waits to be read first.
        const kept = openQueryWindow(`${sql}\n`, database, action === 'selectTop' || action === 'summarize')
        if (!kept) dispatch({ type: 'notice', notice: STORAGE_FULL })
      } catch (error) {
        failed(`Could not script "${object.schema}.${object.name}"`, error)
      }
    },
    scriptMacro: async (action, database, macro) => {
      try {
        const { schema, name, table } = macro
        const sql = await engine.request<string>({ type: 'scriptMacro', action, database, schema, name, table })
        // Every script of a macro waits to be read: a call has values to fill in first.
        const kept = openQueryWindow(`${sql}\n`, database, false)
        if (!kept) dispatch({ type: 'notice', notice: STORAGE_FULL })
      } catch (error) {
        failed(`Could not script "${macro.schema}.${macro.name}"`, error)
      }
    },
    detach: async (name) => {
      try {
        await engine.request({ type: 'detach', name })
        dispatch({ type: 'databaseDetached', name, home: stateRef.current.engine.database || 'memory' })
        dispatch({ type: 'notice', notice: { text: `Detached "${name}". Its file is released.`, error: false } })
      } catch (error) {
        failed(`Could not detach "${name}"`, error)
      }
    },
    retry: async (database) => {
      try {
        const { name, path, readOnly } = database
        const result = await engine.request<AttachResult>({ type: 'attach', path, readOnly, create: false, alias: name })
        const text = `Opened "${result.name}"${result.readOnly ? ' read-only' : ''}.`
        dispatch({ type: 'notice', notice: { text, error: false } })
      } catch (error) {
        failed(`Could not open "${database.name}"`, error)
      }
    },
    forget: (database) => {
      if (restoring.current > 0) forgotten.current.add(database.path)
      forgetSavedDatabase(database.path)
      dispatch({ type: 'forgetDatabase', path: database.path })
    },
    setReadOnly: async (name, readOnly) => {
      const why = await reopenDatabase(name, readOnly)
      if (why !== null) return failed(`Could not reopen "${name}"`, why)
      // Open Recent opens it as it was last open, and this is how it is open now.
      const path = stateRef.current.catalog.find((entry) => entry.name === name)?.path
      if (path) {
        noteRecent(path, 'database', readOnly)
        chooseReadOnly(path, readOnly)
      }
      const text = `"${name}" is now open ${readOnly ? 'read-only' : 'read-write'}.`
      dispatch({ type: 'notice', notice: { text, error: false } })
    }
  }

  /**
   * Parquet is written by DuckDB, which runs the query again for it. That saves
   * all rows, also those past the row limit, and each column with its type; a
   * type Parquet lacks is written as the nearest one, which the notice then says.
   */
  const saveParquet = useCallback(
    async (result: ResultSet, path: string, part: string) => {
      const problem = (text: string): void => dispatch({ type: 'notice', notice: { text, error: true } })
      const found = (): QueryTab | undefined =>
        stateRef.current.tabs.find((candidate) => candidate.results.some((other) => other.key === result.key))
      let tab = found()
      if (!tab) return problem('These results are no longer there. Run the query again.')
      if (result.source === undefined) {
        return problem('Only the result of a query can be saved as Parquet, because DuckDB runs it again to write the file. Save this one as CSV or JSON.')
      }
      // The query runs again in the window's database, which a switch of it that is under way
      // decides: it is waited for, and the database it left the window in is taken, which the
      // state may not have yet. Meanwhile the window may have been closed or run something else.
      let moved: string | undefined
      if (switches.current.pending(tab.id)) {
        moved = (await switches.current.settled(tab.id)).name
        tab = found()
        if (!tab) return problem('These results are no longer there. Run the query again.')
      }
      if (tab.status === 'running' || tab.exporting) {
        return problem('This query window is busy. Save the results as Parquet when it has finished.')
      }
      const runId = crypto.randomUUID()
      dispatch({ type: 'exporting', tabId: tab.id, runId })
      try {
        const saved = await engine.request<ExportResult>({
          type: 'exportParquet',
          tabId: tab.id,
          runId,
          source: result.source,
          path,
          part,
          database: moved ?? tab.database,
          file: moved === undefined || sameName(moved, tab.database) ? tab.databaseFile : undefined
        })
        // One that warns names the file without its path, which is in the tooltip, so that the bar
        // has room for the warning, and stays until the next action so that it is not missed.
        const warns = !saved.cancelled && (saved.retyped?.length ?? 0) > 0
        const notice: Notice = warns
          ? { text: parquetNotice(saved, fileName(path)), detail: path, error: false, stays: true }
          : { text: parquetNotice(saved, path), error: false }
        dispatch({ type: 'notice', notice })
      } catch (error) {
        failed(`Could not save the results to ${path}`, error)
      } finally {
        dispatch({ type: 'exporting', tabId: tab.id, runId: null })
      }
    },
    [failed]
  )

  const saveResults = useCallback(
    async (result: ResultSet | undefined) => {
      if (!result) {
        dispatch({ type: 'notice', notice: { text: 'There are no results to save. Run a query first.', error: true } })
        return
      }
      if (!result.done) {
        dispatch({ type: 'notice', notice: { text: 'The query is still running. Save the results when it has finished.', error: true } })
        return
      }
      // Held on to here, so the rows stay the same if the query window runs something else meanwhile.
      const rows = rowStore.get(result.key) ?? []
      let target: { id: number | null; path: string; part?: string } | null
      try {
        target = await window.queryWorkshop.startExport('results.csv')
      } catch (error) {
        failed('Could not save the results', error)
        return
      }
      if (!target) return
      const format = formatOf(target.path)
      const { id } = target
      if (format === 'parquet' || id === null) {
        const part = target.part ?? `${target.path}.part`
        try {
          await saveParquet(result, target.path, part)
        } finally {
          window.queryWorkshop.parquetDone(part)
        }
        return
      }
      try {
        await window.queryWorkshop.writeExport(id, exportStart(format, result.columns))
        for (let from = 0; from < rows.length; from += EXPORT_CHUNK_ROWS) {
          const to = Math.min(rows.length, from + EXPORT_CHUNK_ROWS)
          await window.queryWorkshop.writeExport(id, exportRows(format, result.columns, rows, from, to))
        }
        await window.queryWorkshop.writeExport(id, exportEnd(format))
        await window.queryWorkshop.endExport(id, true)
      } catch (error) {
        await window.queryWorkshop.endExport(id, false).catch(() => {})
        failed(`Could not save the results to ${target.path}`, error)
        return
      }
      const short = result.truncated ? 'truncated' : result.partial ? 'partial' : undefined
      // One that warns is told as in `saveParquet`.
      const notice: Notice = short
        ? { text: savedNotice(rows.length, fileName(target.path), short), detail: target.path, error: false, stays: true }
        : { text: savedNotice(rows.length, target.path), error: false }
      dispatch({ type: 'notice', notice })
    },
    [failed, saveParquet]
  )

  /** Runs a script, or the pieces of one that are selected, in a query window, in `database`, which is where the window is. */
  const startRun = (tab: QueryTab, { sql, pieces, script }: RunText, plan: RunRequest['plan'], database: string): void => {
    const runId = crypto.randomUUID()
    dropRows(tab)
    dispatch({ type: 'runStarted', tabId: tab.id, runId, now: Date.now(), planOnly: plan === 'estimated', script })
    // Not known where the window has just been switched: it has a connection then, which knows.
    const file = sameName(database, tab.database) ? tab.databaseFile : undefined
    engine.send({ type: 'run', tabId: tab.id, runId, sql, database, file, pieces, plan })
  }

  const lastShortcut = useRef<{ command: AppCommand; source: CommandSource; at: number } | null>(null)
  const runCommand = useCallback(
    (command: AppCommand, source: CommandSource) => {
      // On some platforms a shortcut reaches both the key listener and the menu; act on the first only.
      if (source !== 'button') {
        const now = performance.now()
        const last = lastShortcut.current
        if (last && last.command === command && last.source !== source && now - last.at < 150) return
        lastShortcut.current = { command, source, at: now }
      }

      // Not held back by an open dialog: the menu has already changed its tick, and must agree with what happens.
      if (command === 'toggleActualPlan') {
        const on = !actualPlanRef.current
        actualPlanRef.current = on
        setActualPlan(on)
        window.queryWorkshop.setActualPlan(on)
        return
      }
      // Nor is this: it needs no query window, and main counts it done once it is sent.
      if (command === 'clearRecent') {
        clearRecent()
        return
      }
      // Nor this, as the text in a dialog can be selected too. It is for what has the keyboard, and
      // where neither the grid nor the editor does, for the browser's own Select All.
      if (command === 'selectAll') {
        const asked = new CustomEvent(SELECT_ALL_EVENT, { bubbles: true, cancelable: true })
        if ((document.activeElement ?? document.body).dispatchEvent(asked)) document.execCommand('selectAll')
        return
      }
      if (command === 'undo' || command === 'redo' || command === 'delete') {
        const asked = new CustomEvent(EDIT_EVENT, { bubbles: true, cancelable: true, detail: command })
        if ((document.activeElement ?? document.body).dispatchEvent(asked)) editTextBox(command)
        return
      }
      if (document.querySelector('dialog[open]')) return
      const current = stateRef.current
      const tab = current.tabs.find((t) => t.id === current.activeId)
      if (!tab) return
      switch (command) {
        case 'execute':
        case 'estimatedPlan': {
          if (tab.status === 'running' || tab.exporting || waitingRuns.current.has(tab.id)) return
          const script = editorRef.current?.getRunText()
          if (!script || trimBlanks(script.sql) === '') return
          const plan = command === 'estimatedPlan' ? 'estimated' : actualPlanRef.current ? 'actual' : undefined
          if (!switches.current.pending(tab.id)) {
            startRun(tab, script, plan, tab.database)
            break
          }
          // A database just chosen in the dropdown is not the window's until the engine has said so.
          // Sent now, the run would go to the database the window is leaving, and the switch would
          // then fail for the run under way. It waits for that switch and any chosen after it, and
          // runs the text as it was when it was asked for, in the database the window ended up in.
          // The status bar says it waits, for as long as it does. What it said before is cleared, as
          // when a run starts.
          const waiting = {}
          setWaitingRun(tab.id, waiting)
          dispatch({ type: 'notice', notice: null })
          void switches.current.settled(tab.id).then(({ failed, name }) => {
            // Called off meanwhile, or its window closed.
            if (waitingRuns.current.get(tab.id) !== waiting) return
            setWaitingRun(tab.id, null)
            // Not after the last switch failed, which the user is told of: the window is not in the
            // database chosen last, where the run was meant for.
            if (failed) return
            const now = stateRef.current.tabs.find((t) => t.id === tab.id)
            if (!now) return
            // Nor in a window being closed, or one that has started something else, which is said:
            // the status bar no longer says the run waits, and must not leave the user thinking it ran.
            const why = closing.current.has(now.id) ? 'being closed' : now.status === 'running' || now.exporting ? 'busy' : null
            if (why) {
              const text = `The query was not run: this query window was ${why} when it had switched databases.`
              dispatch({ type: 'notice', notice: { text, error: true } })
              return
            }
            // The state may not have the database the switch put the window in yet: the switch says it.
            startRun(now, script, plan, name ?? now.database)
          })
          break
        }
        case 'cancel':
          if (tab.status === 'running' && tab.runId) engine.send({ type: 'cancel', tabId: tab.id, runId: tab.runId })
          else if (tab.exporting) engine.send({ type: 'cancel', tabId: tab.id, runId: tab.exporting })
          else if (waitingRuns.current.has(tab.id)) {
            setWaitingRun(tab.id, null)
            const text = 'The query was not run. It was waiting for this query window to switch databases.'
            dispatch({ type: 'notice', notice: { text, error: false } })
          }
          break
        case 'newQuery':
          // It starts in the database the window was last put in, as its dropdown shows, also while
          // the engine has not yet made that switch.
          dispatch({ type: 'newTab', id: crypto.randomUUID(), database: switches.current.chosen(tab.id) })
          break
        case 'closeQuery':
          void closeTab(tab.id)
          break
        case 'reopenQuery':
          void reopenClosed()
          break
        case 'openFile':
          void window.queryWorkshop.chooseFiles().then(
            (paths) => (paths.length > 0 ? openFiles(paths, tab.id) : undefined),
            (error: unknown) => failed('Could not open', error)
          )
          break
        case 'saveFile':
          void saveTab(tab.id, false)
          break
        case 'saveFileAs':
          void saveTab(tab.id, true)
          break
        case 'nextQuery':
        case 'previousQuery': {
          const index = current.tabs.indexOf(tab)
          const step = command === 'nextQuery' ? 1 : current.tabs.length - 1
          dispatch({ type: 'activate', id: current.tabs[(index + step) % current.tabs.length].id })
          break
        }
        case 'toggleResults':
          // Hiding the pane takes away a grid, a tab or the splitter above it that has focus, and
          // the keys would then reach nothing at all. The editor has them instead.
          if (current.resultsVisible && resultsRef.current?.contains(document.activeElement)) editorRef.current?.focus()
          dispatch({ type: 'toggleResults' })
          break
        case 'format':
          editorRef.current?.format()
          break
        case 'openDatabase':
          void openDatabase('open')
          break
        case 'openDatabaseReadOnly':
          void openDatabase('readOnly')
          break
        case 'newDatabase':
          void openDatabase('create')
          break
        case 'saveResults':
          void saveResults(tab.results.find((result) => result.key === activeGrid.key) ?? tab.results[0])
          break
      }
    },
    [closeTab, failed, openDatabase, openFiles, reopenClosed, saveResults, saveTab]
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      // Undone and redone by the editor itself: the menu, where the key reaches it too, must not do so again.
      const undone = undoKey(event)
      if (undone && (event.target as Element | null)?.closest?.('.monaco-editor')) {
        lastShortcut.current = { command: undone, source: 'key', at: performance.now() }
      }
      const command = commandForKey(event)
      if (!command) return
      // A dialog is in front: the shortcuts are for what is behind it.
      if (document.querySelector('dialog[open]')) return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) runCommand(command, 'key')
    }
    // Capture phase, so the shortcuts win over the editor's own bindings.
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [runCommand])

  const formatSql = useCallback((sql: string, pieces?: PieceLine[]) => engine.format(sql, pieces), [])
  const onFormatted = useCallback(({ changed, problems }: { changed: boolean; problems: string[] }) => {
    const [problem] = problems
    if (problem) {
      dispatch({
        type: 'notice',
        notice: {
          text: `${changed ? 'Partly formatted' : 'Not formatted'}: ${problem.split('\n')[0]}`,
          detail: problems.join('\n\n'),
          error: true
        }
      })
    } else {
      dispatch({ type: 'notice', notice: { text: changed ? 'Formatted.' : 'Already formatted.', error: false } })
    }
  }, [])

  useEffect(() => {
    sqlStorage.onFull = () => dispatch({ type: 'notice', notice: STORAGE_FULL })
    return () => {
      sqlStorage.onFull = null
    }
  }, [])

  // Before the window closes, the main process asks what would be lost.
  useEffect(() => {
    window.queryWorkshop.onCloseRequested(() => {
      // What was typed a moment ago is kept first, or is known not to fit.
      editorRef.current?.flushSaves()
      // So is the list of query windows, for which there may be room again as well.
      saveTabs(stateRef.current)
      // While the engine has not said which windows are inside a transaction, as just after a
      // reload, the answer says so: the main process asks the engine for those, which knows.
      return pageCloseRisks(stateRef.current)
    })
  }, [])

  // "Formatted." is only news for a moment; a problem, or news that warns, stays until the next action.
  useEffect(() => {
    if (!state.notice || state.notice.error || state.notice.stays) return
    const timer = setTimeout(() => dispatch({ type: 'notice', notice: null }), 4000)
    return () => clearTimeout(timer)
  }, [state.notice])

  useEffect(() => window.queryWorkshop.onCommand((command) => runCommand(command, 'menu')), [runCommand])

  // File > Open Recent.
  useEffect(() => publishRecent(), [])
  // The menu outlives the page; a new page starts with actual plans off.
  useEffect(() => window.queryWorkshop.setActualPlan(actualPlanRef.current), [])
  // One at a time, in the order asked for. Files given together when the app is started
  // arrive back to back: a script opened while a database was still being attached would
  // get a window in the database the attach was about to move the window before it out of.
  const openTurns = useRef(inTurns<Notice | null>())
  // What each had to say is said again after the ones behind it, whose windows clear the status bar.
  const openNotices = useRef(noticesInTurns((notice) => dispatch({ type: 'notice', notice })))
  useEffect(
    () =>
      window.queryWorkshop.onOpenRecent((path, launched) => {
        const notices = openNotices.current
        notices.begin()
        // Opened as what it was last time, which its name need not say.
        const kind = recentKind(path)
        // Noted now, and not at its turn, for the query window the user is in now.
        const request = kind === 'database' ? openFor(stateRef.current.activeId) : null
        const open = async (): Promise<Notice | null> => {
          // Not while a dialog is in front, and not dropped either: a file given through
          // "Open with" is opened once the dialog is closed, and those after it in their order.
          await dialogsClosed(() => document.querySelector('dialog[open]') !== null)
          // A script that is open in a window is gone to, whatever has become of its file.
          const shown = tabOnFile(stateRef.current.tabs, path) !== undefined
          if (!shown && (await window.queryWorkshop.fileIsGone(path).catch(() => false))) {
            forgetRecent(path)
            const text = `"${fileName(path)}" is no longer there. It has been taken off the recent list.`
            return { text, detail: path, error: true }
          }
          return request
            ? (await attachDatabase(path, recentAttachMode(launched, recentReadOnly(path)), request, launched)).notice
            : await openScript(path)
        }
        // Within the turn, so that a script given after a database starts where that has put the window.
        const turn = openTurns.current('', () => open().finally(() => (request ? endOpenFor(request) : undefined)))
        // A turn that fails has nothing to say, and must still be counted as over.
        void turn.then(notices.end, () => notices.end(null))
      }),
    [attachDatabase, openScript]
  )

  // Kept in the state and not only said once: the status bar says it for as long as it is so.
  const onTabMovesFocus = useCallback((on: boolean) => dispatch({ type: 'tabMovesFocus', on }), [])
  const startsDirty = useCallback((tabId: string) => stateRef.current.tabs.find((tab) => tab.id === tabId)?.dirty ?? false, [])
  const onDirty = useCallback((tabId: string, dirty: boolean) => dispatch({ type: 'tabDirty', tabId, dirty }), [])

  const tabIds = state.tabs.map((tab) => tab.id)
  const tabIdsKey = tabIds.join('|')
  const stableTabIds = useRef(tabIds)
  if (stableTabIds.current.join('|') !== tabIdsKey) stableTabIds.current = tabIds

  // While a switch is pending the box shows the database chosen, where what is run next will run,
  // and not the one the window is leaving. It goes back if the switch fails.
  const databaseBox = databaseChoices(
    state.catalog.map((database) => database.name),
    switching.get(activeTab.id) ?? activeTab.database
  )
  // A run waiting for the window's switches can be called off from the toolbar too.
  const buttons = runButtons(activeTab, waitingTabs.has(activeTab.id))
  const panelId = `${useId()}-panel`
  const tabIdOf = (id: string): string => `${panelId}-tab-${id}`

  // A run that starts or ends disables the toolbar control it was started, stopped or waited for
  // with, and a control that is disabled loses the keyboard: what is typed next would reach
  // nothing. The editor has it then, as after F5. Focus that is anywhere else is left alone.
  useLayoutEffect(() => {
    const held = document.activeElement
    if (held && toolbarRef.current?.contains(held) && held.matches(':disabled')) editorRef.current?.focus()
  }, [buttons.run, buttons.cancel, running])

  // The editor takes the keyboard whenever its tab changes, which is what a click on a tab is for.
  // A tab gone to with the arrow keys, or closed with Delete, leaves the keyboard in the strip
  // instead, so the keys can go on from there. This runs after the editor's own effects, being
  // the page's.
  useEffect(() => {
    if (!tabKeysDone(tabKeys.current, state.activeId, state.tabs)) return
    tabKeys.current = null
    document.getElementById(tabIdOf(state.activeId))?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.activeId, state.tabs])

  return (
    <div className="app">
      <div
        className="toolbar"
        role="toolbar"
        ref={toolbarRef}
        // A click on a button leaves the keyboard where it is, in the editor or the results, as F5
        // does. The dropdown takes it, as its list is gone through with the keys too.
        onMouseDown={(e) => {
          if (!(e.target as Element).closest('select')) e.preventDefault()
        }}
        // A disabled button, as the second click of a double click on Execute finds it, is told of no
        // mouse button, and the click takes the keyboard away all the same: it is given back.
        onPointerDown={(e) => {
          const held = document.activeElement
          if ((e.target as Element).closest('button:disabled') && held instanceof HTMLElement) setTimeout(() => held.focus())
        }}
      >
        <button
          className="tool-button"
          onClick={() => runCommand('newQuery', 'button')}
          title={`New Query (${isMac ? '⌘' : 'Ctrl+'}N)`}
        >
          <span className="tool-glyph glyph-new" aria-hidden="true" />
          New Query
        </button>
        <span className="toolbar-separator" />
        <select
          className="database-box"
          title="Current database of this query window"
          aria-label="Current database"
          value={databaseBox.value}
          // Only while the window is busy, and not while a switch is pending: a box that is disabled
          // loses the keyboard, and the next arrow key would not choose the next database. The
          // switches are made in the order they were chosen. Nor while a run waits for them: it
          // waits for a database chosen meanwhile too, and runs there.
          disabled={running}
          onChange={(e) => void switchDatabase(activeTab.id, e.target.value)}
        >
          {databaseBox.names.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        <button
          className="tool-button"
          disabled={!buttons.run}
          onClick={() => runCommand('execute', 'button')}
          title="Execute (F5)"
        >
          <span className="tool-glyph glyph-run" aria-hidden="true" />
          Execute
        </button>
        <button
          className="tool-button"
          disabled={!buttons.cancel}
          onClick={() => runCommand('cancel', 'button')}
          title={isMac ? 'Cancel Executing Query' : 'Cancel Executing Query (Alt+Break)'}
          aria-label="Cancel Executing Query"
        >
          <span className="tool-glyph glyph-stop" aria-hidden="true" />
        </button>
        <span className="toolbar-separator" />
        <button
          className="tool-button"
          disabled={!buttons.run}
          onClick={() => runCommand('estimatedPlan', 'button')}
          title={`Display Estimated Execution Plan (${isMac ? '⌘' : 'Ctrl+'}L). The statements are not executed.`}
        >
          <span className="tool-glyph glyph-plan" aria-hidden="true" />
          Estimated Plan
        </button>
        <button
          className={'tool-button' + (actualPlan ? ' is-on' : '')}
          aria-pressed={actualPlan}
          onClick={() => runCommand('toggleActualPlan', 'button')}
          title={`Include Actual Execution Plan (${isMac ? '⇧⌘' : 'Ctrl+'}M). Each query you execute also shows its plan.`}
        >
          <span className="tool-glyph glyph-plan" aria-hidden="true" />
          Actual Plan
        </button>
        <span className="toolbar-separator" />
        <button
          className="tool-button"
          onClick={() => runCommand('format', 'button')}
          title="Format SQL (Shift+Alt+F), using DuckDB's own formatter"
        >
          Format
        </button>
        <span className="toolbar-spacer" />
        <button
          className={'tool-button' + (theme === 'dark' ? ' is-on' : '')}
          aria-pressed={theme === 'dark'}
          aria-label="Dark Mode"
          onClick={() => window.queryWorkshop.setTheme(theme === 'dark' ? 'light' : 'dark')}
          title={theme === 'dark' ? 'Dark Mode is on. Switch to the light theme.' : 'Dark Mode. Switch to the dark theme.'}
        >
          <span className="tool-glyph glyph-theme" aria-hidden="true" />
        </button>
      </div>

      <div className="workspace">
        <div className="explorer-wrap" style={{ width: explorerWidth }}>
          <ObjectExplorer
            engine={state.engine}
            catalog={state.catalog}
            unavailable={state.unavailable}
            actions={databaseActions}
          />
        </div>
        <Splitter
          direction="vertical"
          label="Object Explorer width"
          grows={1}
          size={explorerWidth}
          min={MIN_EXPLORER_WIDTH}
          max={explorerMax}
          onResize={setExplorerWidth}
        />

        <div className="document" ref={documentRef}>
          <QueryTabs
            tabs={state.tabs}
            activeId={activeTab.id}
            panelId={panelId}
            tabIdOf={tabIdOf}
            onActivate={(id, byKeys) => {
              // The tab that is showing already keeps the keyboard: the editor does not take it.
              tabKeys.current = byKeys && id !== activeTab.id ? { activated: id } : null
              dispatch({ type: 'activate', id })
            }}
            onClose={(id, byKeys) => {
              tabKeys.current = null
              void closeTab(id, byKeys)
            }}
          />

          <div className="editor-wrap" role="tabpanel" id={panelId} aria-labelledby={tabIdOf(activeTab.id)}>
            <Editor
              ref={editorRef}
              tabIds={stableTabIds.current}
              activeId={state.activeId}
              formatSql={formatSql}
              onFormatted={onFormatted}
              catalog={state.catalog}
              database={activeTab.database}
              vocabulary={state.vocabulary}
              startsDirty={startsDirty}
              onDirty={onDirty}
              onTabMovesFocus={onTabMovesFocus}
            />
          </div>

          {state.resultsVisible && (
            // All that goes when the pane is hidden, the splitter too, so that a toggle can tell
            // whether the keyboard goes with it. It takes no room of its own in the layout.
            <div className="results-part" ref={resultsRef} style={{ display: 'contents' }}>
              <Splitter
                direction="horizontal"
                label="Results height"
                grows={-1}
                size={resultsHeight}
                min={MIN_RESULTS_HEIGHT}
                max={resultsMax}
                onResize={setResultsHeight}
              />
              <div className="results-wrap" style={{ height: resultsHeight }}>
                <ResultsPane
                  key={activeTab.id}
                  tab={activeTab}
                  onPane={(pane) => dispatch({ type: 'setPane', tabId: activeTab.id, pane })}
                  onSave={saveResults}
                  onProblem={(text) => dispatch({ type: 'notice', notice: { text, error: true } })}
                  onPlace={(place) => editorRef.current?.goTo(place, activeTab.script)}
                />
              </div>
            </div>
          )}
          <StatusBar
            engine={state.engine}
            tab={activeTab}
            notice={state.notice}
            tabMovesFocus={state.tabMovesFocus}
            waitingFor={waitingTabs.has(activeTab.id) ? switching.get(activeTab.id) : undefined}
          />
        </div>
      </div>
      {dropping && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-message">Drop SQL, CSV, Parquet, JSON or database files to open them</div>
        </div>
      )}
    </div>
  )
}
