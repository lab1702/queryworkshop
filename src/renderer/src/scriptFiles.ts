import { fileName, namedInFolder, savedText, scriptFileName } from '../../shared/files'
import type { FileStamp, WriteOutcome } from '../../shared/protocol'
import { trimBlanks } from '../../shared/tokens'
import { askInFront } from './askInFront'
import type { ClosedQueries, ClosedQuery } from './closedQueries'
import type { Page } from './page'
import { problemNotice, reasonOf } from './problems'
import { noteRecent, noteScript } from './recent'
import { scriptsOnDisk } from './scriptsOnDisk'
import { incompleteTabFile, openedFile, savedTabFile } from './state/model'
import type { Notice, TabFile } from './state/model'
import { STORAGE_FULL, savedAllNotice } from './state/notices'
import { samePath } from './state/paths'
import { endSave, saveSql, stageSql, startSave, tabOnFile } from './state/storage'
import { inTurns } from './turns'
import type { SaveResult } from './windowClosing'

export type ScriptFiles = ReturnType<typeof scriptFiles>

/** The scripts of the query windows and the files they are in. `closed` has the windows closed last. */
export function scriptFiles(page: Page, closed: ClosedQueries) {
  const { state, dispatch, api, switches } = page

  // A save that has been written but is not in the state yet: the file as the state
  // had it then, and as the save left it. The next save must go by the second, or it
  // would take its own earlier write for another program's.
  const written = new Map<string, { before: TabFile | null; after: TabFile }>()
  const fileNow = (tabId: string): TabFile | null => {
    const tab = state().tabs.find((t) => t.id === tabId)
    const last = written.get(tabId)
    return tab && last && last.before === tab.file ? last.after : (tab?.file ?? null)
  }
  /** Gives a query window the file as a save or a reading of it has left it. */
  const took = (tabId: string, file: TabFile): void => {
    const open = state().tabs.find((t) => t.id === tabId)
    if (!open) return
    written.set(tabId, { before: open.file, after: file })
    dispatch({ type: 'tabFile', tabId, file })
  }
  /** The query windows that are being saved, from the dialog that asks where to until the file is written. */
  const saving = new Set<string>()
  const disk = scriptsOnDisk(page, { fileNow, saving: (tabId) => saving.has(tabId), took })

  /** Waits until the editor has shown a query window, which it does as the page is drawn with that one in front. */
  const shownInEditor = async (tabId: string): Promise<boolean> => {
    for (let tries = 0; tries < 100; tries++) {
      if (page.editor()?.snapshot(tabId).version != null) return true
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return false
  }
  /**
   * Puts what a file holds now in the place of a query window's text, although that has changes, as the user has
   * chosen: Undo brings them back. So the window is shown first, as only the text of one that has been can be undone.
   */
  const reloadOver = async (tabId: string, file: TabFile, tell: (notice: Notice) => void): Promise<void> => {
    const name = fileName(file.path)
    try {
      const read = await api.readTextFile(file.path)
      const opened = openedFile(read.path ?? file.path, read)
      if (state().activeId !== tabId) dispatch({ type: 'activate', id: tabId })
      const replaced = (await shownInEditor(tabId)) ? page.editor()?.replaceText(tabId, opened.text, true) : undefined
      if (replaced !== 'replaced' && replaced !== 'unselected') return
      took(tabId, opened.file)
      const converted = read.converted ? ' It is not UTF-8: it was read as Windows-1252 and will be saved as UTF-8.' : ''
      const letGo = replaced === 'unselected' ? ' The selection was let go, as the text in it changed.' : ''
      const text = `Reloaded "${name}" from disk. Undo brings your changes back.${letGo}${converted}`
      tell({ text, detail: opened.file.path, error: read.converted, stays: true })
    } catch (error) {
      tell(problemNotice(`Could not reload "${name}"`, error, file.path))
    }
  }

  /** Saves a query window as `save` does, once it is its turn. `tell` is given what there is to say of it. */
  const saveNow = async (tabId: string, as: boolean, tell: (notice: Notice) => void): Promise<SaveResult> => {
    const tab = state().tabs.find((t) => t.id === tabId)
    if (!tab) return false
    const current = fileNow(tabId)
    let file = current
    // How the file should look if nobody else has touched it. Not known for a file this window was never on.
    let expected = current?.stamp
    // Whether the window's text was changed while the file was written, which the file then lacks.
    let changedSince = false
    try {
      if (!file || as) {
        // With the file's own path, so that the dialog opens in the folder the file is in.
        const path = await askInFront(page, tabId, () => api.chooseSavePath(current?.path ?? scriptFileName(tab.title)))
        if (path === null) return false
        // Two windows on one file would overwrite each other's work without a word.
        // Nor onto a file another window is still being saved to, which it is not on yet.
        const others = state().tabs.filter((t) => t.id !== tabId)
        if (tabOnFile(others, path)) {
          const text = `"${fileName(path)}" is open in another query window. Close that window first, or choose another name.`
          tell({ text, detail: path, error: true })
          return false
        }
        file = { path, encoding: current?.encoding ?? 'utf8', ...(current?.cr ? { cr: true } : {}) }
        // The Save As dialog has already asked about a file that is there.
        expected = undefined
      }
      const editor = page.editor()
      if (!editor) return false
      // What is written is the text as it is now; typing while the file is being written stays unsaved.
      const { text: shown, version } = editor.snapshot(tabId, true)
      // With the line endings the file came in, where the editor could not hold them.
      const text = savedText(shown, file.cr === true)
      // The window's text is kept as it is now, and the save is noted as under way, before the
      // file is written to: if the app is stopped part-way, the next launch keeps that text and
      // does not show it the file, which may then hold only part of it.
      editor.flushSaves()
      const writing = file
      const write = (stamp?: FileStamp): Promise<WriteOutcome> => {
        startSave(state(), tabId, writing.path)
        return api.writeTextFile(writing.path, text, writing.encoding, stamp)
      }
      // The window's file as the save left it, for the note that it is under way to be taken off with.
      let leftFile: TabFile | undefined
      try {
        let outcome = await write(expected)
        if (!outcome.written && outcome.incomplete === undefined) {
          // Another program changed the file. Nothing was written; the user says which text stays.
          // Nor is anything being written while the user is asked.
          endSave(state(), tabId)
          // A save of this app's that did not finish may be what changed it: then the question says so.
          const answer = await askInFront(page, tabId, () => api.confirmOverwrite(fileName(writing.path), writing.unfinished === true))
          if (answer !== 'overwrite') {
            if (answer === 'reload') await reloadOver(tabId, file, tell)
            else await disk.askedAbout(tabId, file.path)
            return false
          }
          outcome = await write()
        }
        if (!outcome.written) {
          if (outcome.incomplete !== undefined) {
            // The write failed part-way, and what the file held could not be put back. The window
            // has the only whole copy of the text now: it stays changed, whatever is undone, until
            // a save succeeds, and the next save goes to this file as the failed one left it.
            const left = incompleteTabFile(file, outcome.stamp)
            const open = state().tabs.find((t) => t.id === tabId)
            if (open) {
              leftFile = left
              took(tabId, left)
              editor.markUnsaved(tabId)
            }
            const reason = outcome.incomplete
            tell({
              text: `Could not save "${fileName(file.path)}", and the file on disk may now be incomplete: ${reasonOf(reason, file.path)}`,
              detail:
                `${file.path}\n${reason}\n\nThe save failed part-way, and what the file held before could not be put back. ` +
                'This query window has the only whole copy of the text. Save again, or use Save As to save it to another file.',
              error: true
            })
          }
          return false
        }
        file = savedTabFile(file, outcome.stamp)
        const open = state().tabs.find((t) => t.id === tabId)
        if (open) {
          leftFile = file
          took(tabId, file)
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
        endSave(state(), tabId, leftFile)
      }
      noteRecent(file.path, 'sql')
    } catch (error) {
      tell(problemNotice(`Could not save "${file ? fileName(file.path) : tab.title}"`, error, ...(file ? [file.path] : [])))
      return false
    }
    // The name first: the status bar cuts off what it has no room for.
    tell({ text: `Saved ${namedInFolder(file.path)}.`, error: false })
    return changedSince ? 'changedSince' : 'saved'
  }

  const saveTurns = inTurns<SaveResult>()
  /**
   * Saves a query window's text to its file, asking for a file first if it has
   * none or `as` is set. Resolves to whether it was saved, as `SaveResult` says. Saves of one window
   * take turns: two at once would each write over the file the other knew.
   */
  const save = (
    tabId: string,
    as: boolean,
    tell = (notice: Notice): void => dispatch({ type: 'notice', notice })
  ): Promise<SaveResult> =>
    saveTurns(tabId, () => {
      saving.add(tabId)
      return saveNow(tabId, as, tell).finally(() => saving.delete(tabId))
    })

  /**
   * Saves each query window on a file that has unsaved changes, one after the other, and says how that went in one
   * notice. One that is not saved, as where the user is asked about its file and calls that off, does not stop the rest.
   */
  const saveAll = async (): Promise<void> => {
    const changed = state().tabs.filter((tab) => tab.file && tab.dirty)
    const saved: string[] = []
    /** What is said of those that were not saved. */
    const others: Notice[] = []
    for (const { id } of changed) {
      const said: Notice[] = []
      if (await save(id, false, (notice) => said.push(notice))) saved.push(fileNow(id)?.path ?? '')
      else others.push(...said)
    }
    const notice = savedAllNotice(changed.length, saved, others)
    if (notice) dispatch({ type: 'notice', notice })
  }

  /** Files being read right now, so a second request for one of them does not open it twice. */
  const opening = new Set<string>()
  /**
   * Opens a script file in a query window of its own, or goes to the window it is already open in,
   * or being saved to it from, which then takes what another program has changed in it. Resolves to
   * what to tell the user, if anything. `was` is the window it was closed in, for one that is opened
   * again: it goes back to its database, and its text is what there is when the file cannot be read or has been emptied.
   */
  const open = async (given: string, was?: ClosedQuery): Promise<Notice | null> => {
    /** Goes to the window that has the file, if one does, and gives its id. */
    const openIn = (path: string): string | undefined => {
      const open = tabOnFile(state().tabs, path)
      if (open) {
        dispatch({ type: 'activate', id: open.id })
        // By the name the window has the file under. One it is still being saved to is noted once it is.
        if (open.file && samePath(open.file.path, path)) noteScript(given, open.file.path)
      }
      return open?.id
    }
    const keyOf = (path: string): string => (api.platform === 'linux' ? path : path.toLowerCase())
    const already = openIn(given)
    if (already !== undefined) return disk.lookAt(already)
    const key = keyOf(given)
    // Should the file prove to be gone, the text it is being reopened for is still kept.
    const beingOpened = (): null => {
      if (was) closed.add(was)
      return null
    }
    if (opening.has(key)) return beingOpened()
    opening.add(key)
    const keys = [key]
    try {
      const file = await api.readTextFile(given)
      // Known from here on by its real name, which a dropped file or a link to it need not be given by.
      // Under that name it may be open already, or being opened by another way of spelling it.
      const path = file.path ?? given
      if (keyOf(path) !== key) {
        const under = openIn(path)
        if (under !== undefined || opening.has(keyOf(path))) {
          beingOpened()
          return under === undefined ? null : disk.lookAt(under)
        }
        opening.add(keyOf(path))
        keys.push(keyOf(path))
      } else if (openIn(path) !== undefined) {
        // Another window has been saved to it, or is being, since it was asked for.
        return null
      }
      const id = crypto.randomUUID()
      const read = openedFile(path, file)
      // Emptied since the window was on it, the file has nothing of the text it is reopened for.
      const emptied = was?.file?.stamp !== undefined && was.file.stamp.size > 0 && read.text === '' && was.sql !== ''
      const opened = emptied ? { text: was.sql, file: disk.emptiedFile(id, path, was, read.file) } : read
      const kept = stageSql(id, opened.text)
      // It starts in the database the window it is opened from was last put in, as a new query does.
      const place = was
        ? { database: was.database, databaseFile: was.databaseFile }
        : { database: switches.chosen(state().activeId) }
      if (was?.view) page.editor()?.showAt(id, was.view)
      dispatch({ type: 'newTab', id, file: opened.file, at: was?.at, ...place })
      if (emptied) dispatch({ type: 'tabDirty', tabId: id, dirty: true })
      noteScript(given, path)
      if (!kept) {
        // Said again here, because opening the window cleared what the status bar said.
        return {
          text: `"${fileName(path)}" is open, but there is too much query text to keep between sessions. Save your changes to it before closing Query Workshop.`,
          detail: path,
          error: true
        }
      }
      if (emptied) {
        const text = `${was.title} was opened with the text it had, as its file has been emptied. Saving asks which text to keep.`
        return { text, detail: path, error: false, stays: true }
      }
      if (!file.converted) return null
      // Marked as a problem so that it stays on screen: it is the only word the user gets about this.
      return {
        text: `"${fileName(path)}" is not UTF-8. It was read as Windows-1252 and will be saved as UTF-8.`,
        detail: `${path}\nIt was read as Windows-1252 and will be saved as UTF-8.`,
        error: true
      }
    } catch (error) {
      const problem = problemNotice(`Could not open "${fileName(given)}"`, error, given)
      if (was === undefined || trimBlanks(was.sql) === '') return problem
      const id = crypto.randomUUID()
      const kept = stageSql(id, was.sql)
      if (was.view) page.editor()?.showAt(id, was.view)
      dispatch({ type: 'reopenTab', id, closed: { ...was, dirty: true }, at: was.at })
      // Said by itself: that it could not be opened is no news of a file that is not there any more.
      const said = (await api.fileIsGone(given).catch(() => false))
        ? `${was.title} was opened with the text it had, as its file is no longer there. Save writes a new one.`
        : `${was.title} was opened with the text it had, not from its file. ${problem.text}`
      const rest = kept ? '' : ' There is too much query text to keep between sessions, so save it before closing Query Workshop.'
      return { ...problem, text: said + rest }
    } finally {
      // The new window is in the state by the time anything else can run, so the check above takes over.
      setTimeout(() => keys.forEach((done) => opening.delete(done)), 0)
    }
  }

  /** Opens the query window closed last again: from its file, or with the text it had. */
  const reopenClosed = async (): Promise<void> => {
    let last = closed.take()
    // One whose file has been opened again since is not closed any more.
    while (last?.path !== undefined && tabOnFile(state().tabs, last.path)) last = closed.take()
    if (!last) {
      dispatch({ type: 'notice', notice: { text: 'There is no closed query to reopen.', error: false } })
      return
    }
    if (last.path !== undefined) {
      const notice = await open(last.path, last)
      if (notice) dispatch({ type: 'notice', notice })
      return
    }
    const id = crypto.randomUUID()
    const kept = stageSql(id, last.sql)
    if (last.view) page.editor()?.showAt(id, last.view)
    dispatch({ type: 'reopenTab', id, closed: last, at: last.at })
    if (!kept) dispatch({ type: 'notice', notice: STORAGE_FULL })
  }

  return {
    save,
    saveAll,
    open,
    reopenClosed,
    refreshAll: disk.refreshAll,
    lookAtDisk: disk.lookAtAll,
    noteLost: disk.noteLost,
    /** Forgets what is known of a query window that is being closed. */
    forget: (tabId: string): void => {
      written.delete(tabId)
      disk.forget(tabId)
    }
  }
}
