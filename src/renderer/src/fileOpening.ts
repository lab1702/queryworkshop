import { PREVIEW_ROWS, fileKind, fileName, isDataFile, oneColumnOnly, previewName, previewScript, rowsCutOff } from '../../shared/files'
import { sameName } from '../../shared/names'
import { recentAttachMode } from './databaseOpening'
import { withoutExcel } from '../../shared/hints'
import type { FileKeeping, FilePreview, FileReading, SkippedRows } from '../../shared/protocol'
import type { Databases } from './databases'
import { dialogOpen, dialogsClosed } from './dialogs'
import type { Page } from './page'
import { forgetRecent, noteRecent, recentKind, recentReadOnly } from './recent'
import type { QueryRuns, ShownResult } from './runs'
import type { ScriptFiles } from './scriptFiles'
import type { Notice } from './state/model'
import { NOT_KEPT, STORAGE_FULL, combinedNotice, mendedPreview, misreadNotice, noticesInTurns, unknownFilesNotice } from './state/notices'
import type { Misread } from './state/notices'
import { tabOnFile } from './state/storage'
import { inTurns } from './turns'

export type FileOpening = ReturnType<typeof fileOpening>

/** Opening files of any kind: those dropped on the window or picked, and those the app is given. */
export function fileOpening(
  page: Page,
  databases: Pick<Databases, 'openFor' | 'endOpenFor' | 'attach'>,
  { openQueryWindow }: Pick<QueryRuns, 'openQueryWindow'>,
  scripts: Pick<ScriptFiles, 'open'>
) {
  const { state, dispatch, api, engine, switches } = page

  /** The words that cannot stand as the name of a table without quotes, or null while they are not known. */
  const reservedWords = (): ReadonlySet<string> | null => {
    const words = state().vocabulary.keywords
    return words.length === 0 ? null : new Set(words.filter((word) => word.reserved).map((word) => word.name))
  }

  /** How many openings are not over yet, and the misread files of each since the first of them, in the order asked for. */
  let reading = 0
  let misread: Misread[][] = []
  /**
   * Notes that a file is to be opened, or several with one preview. What is returned is called once that is over, with
   * those of them that were misread. They are told of once no other is waited for, in one notice: files given to the app
   * together have a query window each, which clears what was said of the one before it.
   */
  const startReading = (): ((found?: Misread[]) => void) => {
    reading++
    const place = misread.push([]) - 1
    return (found = []) => {
      misread[place] = found
      if (--reading > 0) return
      const all = misread.flat()
      misread = []
      if (all.length > 0) dispatch({ type: 'notice', notice: misreadNotice(all, reservedWords()), joins: true })
    }
  }

  /** How a file can be read that is not as it is, or null when that is not known: see `fileReading` of the engine. */
  const readingOf = (path: string, padded: boolean): Promise<FileReading | null> =>
    engine.request<FileReading | null>({ type: 'fileReading', path, padded }).catch(() => null)

  /** What a file has that is not in its preview, or would not be in a table of it, with `known` of it, or null for nothing. */
  const keepingOf = async (path: string, known: string[] = []): Promise<Misread | null> => {
    const { notes = [], lacks, reading } = (await engine.request<FileKeeping | null>({ type: 'fileKeeping', path }).catch(() => null)) ?? {}
    const all = [...known, ...notes]
    if (lacks !== undefined) return { path, how: 'partly', lacks, reading, notes: all }
    return all.length === 0 && !reading ? null : { path, how: 'shown', notes: all, ...(reading ? { keeping: reading } : {}) }
  }

  /** How a file is to be read whose own query was not come to, so that the one offered for it does not fail or lack anything. */
  const waitingAs = async (path: string): Promise<Misread> => {
    const kind = fileKind(path)
    const waiting: Misread = { path, how: 'waiting' }
    if (kind !== 'csv' && kind !== 'excel') return waiting
    const reading = await readingOf(path, false)
    if (reading) return { ...waiting, reading }
    const shown = await engine.request<FilePreview>({ type: 'filePreview', path }).catch(() => undefined)
    const found = await misreadAs(path, shown)
    // What it would lack is said with its query where there is none that lacks nothing.
    if (found && !found.reading && found.how !== 'shown') return { ...waiting, keeping: NOT_KEPT, notes: [...(mendedPreview(found)?.notes ?? [])] }
    return { ...found, ...waiting }
  }

  /** What is wrong with the preview of a file that DuckDB read without an error, or null. */
  const misreadAs = async (path: string, preview: ShownResult | undefined): Promise<Misread | null> => {
    const kind = fileKind(path)
    if (!preview) return null
    if (kind === 'excel') return keepingOf(path)
    if (kind !== 'csv' && kind !== 'json') return null
    const { columns, rows } = preview
    // The column that DuckDB makes up for a file without anything in it. Another can be called that, and have no rows.
    if (rows.length === 0 && columns.length === 1 && columns[0] === (kind === 'csv' ? 'column0' : 'json')) {
      return (await engine.request<boolean>({ type: 'isBlank', path }).catch(() => false)) ? { path, how: 'blank' } : null
    }
    if (kind !== 'csv') return null
    if (oneColumnOnly(columns, rows)) return { path, how: 'unsplit', reading: await readingOf(path, true) }
    // The preview is there whether or not this can be told.
    const left = await engine.request<SkippedRows>({ type: 'skippedRows', path }).catch(() => null)
    const { notes = [], comments = false } = left ?? {}
    if (left === null || !rowsCutOff(left, preview)) {
      // What the preview has all of, DuckDB has read all of.
      return comments || rows.length >= PREVIEW_ROWS ? keepingOf(path, notes) : notes.length === 0 ? null : { path, how: 'shown', notes }
    }
    return { path, how: 'cut', skipped: left.rows, reading: await readingOf(path, true) }
  }

  /**
   * What is wrong with the previews of files whose run ended with the error `why`: those before the one it is of are as
   * after a run without one, and those behind it were not come to: see `waitingAs`.
   */
  const failedAs = async (paths: string[], results: ShownResult[], why: string): Promise<(Misread | null)[]> => {
    // The last result can be all of its file's, or what there was of the one with the error.
    const last = Math.max(0, results.length - 1)
    for (let at = last; at <= results.length && at < paths.length; at++) {
      const path = paths[at]
      const kind = fileKind(path)
      const missing = kind === 'excel' && withoutExcel(why)
      const reading = !missing && (kind === 'csv' || kind === 'excel') ? await readingOf(path, false) : null
      if (!missing && !reading) continue
      const before = await Promise.all(paths.slice(0, at).map((each, index) => misreadAs(each, results[index])))
      // Without the extension the next workbook fails too, and trying again is for the window that is there.
      const behind = missing ? [] : await Promise.all(paths.slice(at + 1).map(waitingAs))
      return [...before, { path, how: missing ? 'noExcel' : 'failed', reading }, ...behind]
    }
    return Promise.all(paths.slice(0, results.length).map((each, index) => misreadAs(each, results[index])))
  }

  /**
   * Has the statements of a preview that keep its files as tables keep all of their rows, where DuckDB leaves some out or
   * does not split them. Only in a window that still has the text it was given, `sql`.
   */
  const mend = (tabId: string, sql: string, paths: string[], found: Misread[], reserved: ReadonlySet<string> | null): void => {
    const options = new Map(
      found.flatMap((file) => {
        const mended = mendedPreview(file)
        return mended ? [[file.path, mended] as const] : []
      })
    )
    const editor = page.editor()
    if (options.size === 0 || !state().tabs.some(({ id }) => id === tabId) || editor?.snapshot(tabId).text !== sql) return
    // What is selected is let go where it changes: it could be the statement that would lose the rows.
    editor.replaceText(tabId, previewScript(paths, reserved, options), true)
  }

  /**
   * Opens a query window with a preview query for each data file among `paths`, and runs it, if there are any. It is in
   * `attached`, the database opened with them, or else in that of the window in front. Resolves to whether its text was kept.
   * `read` is what `startReading` gave for it.
   */
  const preview = async (paths: string[], attached?: string, read = startReading()): Promise<boolean> => {
    const reserved = reservedWords()
    const sql = previewScript(paths, reserved)
    if (sql === '') {
      read()
      return true
    }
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
    const shown = paths.filter(isDataFile)
    for (const path of shown) noteRecent(path, 'data')
    // A run that failed says what is wrong with the file itself. The results are in the order of the files.
    const ended = (status: string, tabId: string, results: ShownResult[], why?: string): void => {
      if (status !== 'ok' && (status !== 'error' || why === undefined)) return read()
      const told = status === 'ok' ? Promise.all(shown.map((path, index) => misreadAs(path, results[index]))) : failedAs(shown, results, why!)
      void told.then((all) => {
        const found = all.filter((each) => each !== null)
        mend(tabId, sql, paths, found, reserved)
        // One whose window alone has more to say is as it was asked for.
        read(found.filter(({ how }) => how !== 'shown'))
      })
    }
    return openQueryWindow(sql, database, true, ended, previewName(paths))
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
    if (unknown.length > 0) notices.push(unknownFilesNotice(unknown))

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
    const read = startReading()
    // A preview is over only once its rows are there, which it says itself.
    let previewed = false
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
      // One the app was given need not have been there: its name can be mistyped, or be of another folder.
      if (!shown && launched && (await api.fileIsMissing(path).catch(() => false))) {
        return { text: `"${fileName(path)}" was not found.`, detail: path, error: true }
      }
      if (!shown && (await api.fileIsGone(path).catch(() => false))) {
        forgetRecent(path)
        const text = `"${fileName(path)}" is no longer there. It has been taken off the recent list.`
        return { text, detail: path, error: true }
      }
      if (kind === 'data') {
        previewed = true
        return (await preview([path], undefined, read)) ? null : STORAGE_FULL
      }
      // One of a kind that is not opened, which only the app can be given: said as of one that is dropped.
      if (kind === null && !shown) return unknownFilesNotice([path])
      return request
        ? (await databases.attach(path, recentAttachMode(launched, recentReadOnly(path)), request, launched)).notice
        : await scripts.open(path)
    }
    // Within the turn, so that a script given after a database starts where that has put the window.
    const turn = openTurns('', () => open().finally(() => (request ? databases.endOpenFor(request) : undefined)))
    // A turn that fails has nothing to say, and must still be counted as over.
    void turn.then(openNotices.end, () => openNotices.end(null)).then(() => {
      if (!previewed) read()
    })
  }

  /**
   * Puts the query that a notice offers in a new query window, where it waits to be read, as New Query would open one.
   * One that shows data files is named after them, as their preview is.
   */
  const openOffered = (sql: string, files?: string[]): void => {
    const { tabs, activeId } = state()
    const database = switches.chosen(activeId) ?? tabs.find(({ id }) => id === activeId)?.database
    if (!openQueryWindow(`${sql}\n`, database, false, undefined, files && previewName(files))) dispatch({ type: 'notice', notice: STORAGE_FULL })
  }

  return { openFiles, openRecent, openOffered }
}
