import { fileKind, fileName, isDataFile, otherWayToRead, previewName, previewScript } from '../../shared/files'
import { sameName } from '../../shared/names'
import { recentAttachMode } from './databaseOpening'
import type { Databases } from './databases'
import { dialogOpen, dialogsClosed } from './dialogs'
import type { Page } from './page'
import { forgetRecent, noteRecent, recentKind, recentReadOnly } from './recent'
import type { QueryRuns } from './runs'
import type { ScriptFiles } from './scriptFiles'
import type { Notice } from './state/model'
import { STORAGE_FULL, combinedNotice, noticesInTurns } from './state/notices'
import { tabOnFile } from './state/storage'
import { inTurns } from './turns'

/** Opening files of any kind: those dropped on the window or picked, and those the app is given. */
export function fileOpening(
  page: Page,
  databases: Pick<Databases, 'openFor' | 'endOpenFor' | 'attach'>,
  { openQueryWindow }: Pick<QueryRuns, 'openQueryWindow'>,
  scripts: Pick<ScriptFiles, 'open'>
) {
  const { state, dispatch, api, switches } = page

  /**
   * Opens a query window with a preview query for each data file among `paths`, and runs it, if there are any. It is in
   * `attached`, the database opened with them, or else in that of the window in front. Resolves to whether its text was kept.
   */
  const preview = async (paths: string[], attached?: string): Promise<boolean> => {
    const words = state().vocabulary.keywords
    const reserved = words.length === 0 ? null : new Set(words.filter((word) => word.reserved).map((word) => word.name))
    const sql = previewScript(paths, reserved)
    if (sql === '') return true
    // The preview's window starts in the database of the active one, which a switch of it that
    // is under way decides: it is waited for, and the database it left the window in is taken,
    // which the state may not have yet.
    const activeId = state().activeId
    const moved = switches.pending(activeId) ? (await switches.settled(activeId)).name : undefined
    const current = state()
    const active = moved ?? current.tabs.find((tab) => tab.id === activeId)?.database
    // The preview needs no particular database, so one that is not attached must not stop it.
    const usable = active !== undefined && current.catalog.some((entry) => sameName(entry.name, active))
    const database = attached ?? (usable ? active : current.engine.database || 'memory')
    for (const path of paths.filter(isDataFile)) noteRecent(path, 'data')
    return openQueryWindow(sql, database, true, undefined, previewName(paths))
  }

  /**
   * Opens files dropped on the window or picked in the Open dialog: a database
   * file is attached; a script gets a query window; data files get a new query
   * window with a preview query for each, which is run. `tabId` is the query window
   * they are opened for, the active one as they were asked for.
   */
  const openFiles = async (paths: string[], tabId: string): Promise<void> => {
    const notices: Notice[] = []
    // The database a dropped database file put the query window in, if any.
    let attached: string | undefined
    const databaseFiles = paths.filter((path) => fileKind(path) === 'database')
    if (databaseFiles.length > 0) {
      const request = databases.openFor(tabId)
      for (const path of databaseFiles) {
        const result = await databases.attach(path, 'open', request)
        notices.push(result.notice)
        attached = result.database ?? attached
      }
      await databases.endOpenFor(request)
    }

    const scriptNotices: Notice[] = []
    for (const path of paths) {
      if (fileKind(path) !== 'sql') continue
      const notice = await scripts.open(path)
      if (notice) scriptNotices.push(notice)
    }

    // Among the notices of the drop, or the one about a database opened with it would take its place.
    if (!(await preview(paths, attached))) notices.push(STORAGE_FULL)

    const unknown = paths.filter((path) => fileKind(path) === null)
    if (unknown.length > 0) {
      const names = unknown.map(fileName)
      const kinds =
        'Query Workshop opens SQL, CSV, TSV, TXT, JSON, Parquet and DuckDB database files. Click here for a query to try.'
      const text =
        names.length === 1 ? `Cannot open "${names[0]}": ${kinds}` : `Cannot open ${names.length} of the files: ${kinds}`
      notices.push({ text, detail: unknown.map((path) => `${path}\nTry in a query window: ${otherWayToRead(path)}`).join('\n\n'), error: true })
    }

    notices.push(...scriptNotices)

    // One notice for the whole drop, after the new window (which clears notices): problems first.
    const shown = combinedNotice(notices)
    if (shown) dispatch({ type: 'notice', notice: shown })
  }

  // One at a time, in the order asked for. Files given together when the app is started
  // arrive back to back: a script opened while a database was still being attached would
  // get a window in the database the attach was about to move the window before it out of.
  const openTurns = inTurns<Notice | null>()
  // What each had to say is said again after the ones behind it, whose windows clear the status bar.
  const openNotices = noticesInTurns((notice) => dispatch({ type: 'notice', notice }))
  /**
   * Opens a file picked from File > Open Recent, or with `launched` one the app is given: on its command line,
   * through "Open with" or by a double-click.
   */
  const openRecent = (path: string, launched: boolean): void => {
    openNotices.begin()
    // Opened as what it was last time, which its name need not say.
    const kind = recentKind(path)
    // Noted now, and not at its turn, for the query window the user is in now.
    const request = kind === 'database' ? databases.openFor(state().activeId) : null
    const open = async (): Promise<Notice | null> => {
      // Not while a dialog is in front, and not dropped either: a file given through
      // "Open with" is opened once the dialog is closed, and those after it in their order.
      await dialogsClosed(dialogOpen)
      // A script that is open in a window is gone to, whatever has become of its file.
      const shown = kind !== 'data' && tabOnFile(state().tabs, path) !== undefined
      if (!shown && (await api.fileIsGone(path).catch(() => false))) {
        forgetRecent(path)
        const text = `"${fileName(path)}" is no longer there. It has been taken off the recent list.`
        return { text, detail: path, error: true }
      }
      if (kind === 'data') return (await preview([path])) ? null : STORAGE_FULL
      return request
        ? (await databases.attach(path, recentAttachMode(launched, recentReadOnly(path)), request, launched)).notice
        : await scripts.open(path)
    }
    // Within the turn, so that a script given after a database starts where that has put the window.
    const turn = openTurns('', () => open().finally(() => (request ? databases.endOpenFor(request) : undefined)))
    // A turn that fails has nothing to say, and must still be counted as over.
    void turn.then(openNotices.end, () => openNotices.end(null))
  }

  return { openFiles, openRecent }
}
