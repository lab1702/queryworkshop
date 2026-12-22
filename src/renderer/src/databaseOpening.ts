import { sameName } from '../../shared/names'
import type { AttachResult, CatalogDatabase } from '../../shared/protocol'
import { refusedUntouched } from './engineErrors'
import { reasonOf } from './problems'
import type { Notice, QueryTab } from './state/model'
import { samePath } from './state/paths'
import type { Action } from './state/reducer'
import type { SwitchResult } from './switches'

/** How a database file is to be opened: read-write, read-only, or made anew. */
export type OpenMode = 'open' | 'readOnly' | 'create'

/**
 * How reopening a database file that was found open in another mode than it was asked for in went:
 * see `reopensReadWrite` and `reopensReadOnly`.
 */
export type ModeReopen = { reopened: true } | { error: string }

/**
 * What to say once a database file is open: that it was opened, or was open already, and if the
 * query window could not be put in it, why. `moved` is null when the window was not to be moved,
 * and says it was closed when it was closed before it could be. `reopen` says how reopening it
 * in the mode it was asked for in went, when it was found open in the other; `result` is then how
 * it is open now.
 */
export function attachNotice(
  path: string,
  result: AttachResult,
  moved: SwitchResult | null,
  reopen: ModeReopen | null = null
): Notice {
  const [now, other] = result.readOnly ? ['read-only', 'read-write'] : ['read-write', 'read-only']
  const opened =
    reopen && 'reopened' in reopen
      ? `"${result.name}" was open ${other}, and is now open ${now}`
      : result.alreadyAttached
        ? `"${result.name}" is already open${result.readOnly || reopen ? ` (${now})` : ''}`
        : `Opened "${result.name}"${result.readOnly ? ' read-only' : ''}`
  const notMoved = moved && 'error' in moved ? moved.error : null
  if (reopen && 'error' in reopen) {
    // Said first: whatever is written in it now fails, or is not kept from being written, which
    // matters more than where the window is.
    const text = `${opened}, and could not be reopened ${other}: ${reasonOf(reopen.error, path, result.path)}`
    return { text, detail: [path, reopen.error, ...(notMoved === null ? [] : [notMoved])].join('\n'), error: true }
  }
  if (notMoved === null) return { text: `${opened}.`, error: false }
  // Not told as a file that could not be opened: it is open, and the Object Explorer shows it. Only
  // the query window stays where it was, as one in a failed transaction that has not been rolled back does.
  const text = `${opened}, but this query window stays in its current database: ${reasonOf(notMoved, path, result.path)}`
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
  mode: OpenMode,
  result: AttachResult,
  chosenReadOnly: readonly string[]
): boolean {
  if (!launched || mode !== 'open' || !result.alreadyAttached || !result.readOnly) return false
  return !chosenReadOnly.some((path) => samePath(path, result.path))
}

/**
 * Whether a database file asked to be opened read-only is to be reopened so, having been found open
 * read-write. It is asked for to keep the file from being changed, also from File > Open Recent.
 */
export function reopensReadOnly(mode: OpenMode, result: AttachResult): boolean {
  return mode === 'readOnly' && result.alreadyAttached && !result.readOnly
}

/**
 * What opening a database file says of the user's own choice of its mode, for `reopensReadWrite`:
 * true when they opened it read-only, false when they opened it read-write, null when it says nothing.
 * A file found open already was opened in its mode before; but asking for it read-only and finding
 * it so is a choice of that mode all the same, also when the last session had left it so.
 */
export function readOnlyChoice(mode: OpenMode, result: AttachResult): boolean | null {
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
