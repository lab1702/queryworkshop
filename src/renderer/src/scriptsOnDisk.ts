/** Scripts another program changes while they are open here: what their query windows do, and what is said of it. */
import { fileName } from '../../shared/files'
import { sameStamp } from '../../shared/protocol'
import type { FileStamp, TextFile } from '../../shared/protocol'
import { dialogOpen, dialogsClosed } from './dialogs'
import type { Page } from './page'
import { openedFile } from './state/model'
import type { Notice, TabFile } from './state/model'
import { refreshableFile } from './state/storage'
import { inTurns } from './turns'

/** What became of a query window whose file another program had changed. */
export interface DiskNews {
  path: string
  /**
   * Whether it shows the file's new text, or kept its own: because it had unsaved changes, because the new text would
   * change what is selected in it, which F5 would then run, because the file was found empty, as a file is while
   * another program writes it again, or because the file is gone.
   */
  what: 'reloaded' | 'kept' | 'selected' | 'emptied' | 'gone'
  /** Set for a file that was not in UTF-8, which saving will make it. */
  converted?: boolean
}

const named = (paths: string[], many: string): string =>
  paths.length === 1 ? `"${fileName(paths[0])}"` : `${paths.length} ${many}`

/**
 * What is said once the files have been looked at, in one notice: the bar has room for one. Null when there is no news.
 * `reloadsTold` is false as the app starts, when the windows coming back with their files as they are now is not news;
 * that a file is not UTF-8 still is, and is said beside the rest rather than in a notice of its own, which one said
 * after it would take the place of.
 */
export function diskNotice(news: DiskNews[], reloadsTold = true): Notice | null {
  const pathsOf = (what: DiskNews['what']): string[] => news.filter((each) => each.what === what).map(({ path }) => path)
  const gone = pathsOf('gone')
  const kept = pathsOf('kept')
  const selected = pathsOf('selected')
  const emptied = pathsOf('emptied')
  const reloaded = reloadsTold ? pathsOf('reloaded') : []
  const converted = news.filter((each) => each.converted).map(({ path }) => path)
  const text: string[] = []
  const detail: string[] = []
  if (gone.length > 0) {
    const [were, windows] =
      gone.length === 1
        ? ['was', 'Its query window keeps the text as unsaved changes, and Save writes the file again']
        : ['were', 'Their query windows keep the texts as unsaved changes, and Save writes each file again']
    text.push(`${named(gone, 'scripts')} ${were} deleted, moved or renamed outside Query Workshop. ${windows}.`)
    detail.push(`No longer there:\n${gone.join('\n')}`)
  }
  if (kept.length > 0) {
    const [were, windows] =
      kept.length === 1
        ? ['was', 'Its query window has unsaved changes and keeps them']
        : ['were', 'Their query windows have unsaved changes and keep them']
    const changed = `${named(kept, 'scripts')} ${were} changed outside Query Workshop.`
    text.push(`${changed} ${windows}. Saving asks which text to keep.`)
    detail.push(`Kept as in the query window:\n${kept.join('\n')}`)
  }
  if (selected.length > 0) {
    const [were, windows] =
      selected.length === 1
        ? ['was', 'Its query window was not reloaded, as that would change the text selected in it']
        : ['were', 'Their query windows were not reloaded, as that would change the text selected in them']
    const changed = `${named(selected, 'scripts')} ${were} changed outside Query Workshop.`
    text.push(`${changed} ${windows}. Saving asks which text to keep.`)
    detail.push(`Not reloaded, as the text selected would change:\n${selected.join('\n')}`)
  }
  if (emptied.length > 0) {
    const [were, windows] =
      emptied.length === 1 ? ['was', 'Its query window keeps its text'] : ['were', 'Their query windows keep their text']
    const changed = `${named(emptied, 'scripts')} ${were} emptied outside Query Workshop.`
    text.push(`${changed} ${windows}. Saving asks which text to keep.`)
    detail.push(`Kept as in the query window, as the file was found empty:\n${emptied.join('\n')}`)
  }
  if (reloaded.length > 0) {
    const which = reloaded.length === 1 ? ', which was' : ' that were'
    text.push(`Reloaded ${named(reloaded, 'scripts')}${which} changed outside Query Workshop.`)
    detail.push(`Reloaded, which Undo takes back:\n${reloaded.join('\n')}`)
  }
  if (converted.length > 0) {
    const [is, it] = converted.length === 1 ? ['is', 'It was'] : ['are', 'They were']
    // Counted among the scripts said before it, where it is all of them. As the app starts, those reloaded are not said.
    const said = [...kept, ...selected, ...emptied, ...reloaded]
    const which = named(converted, converted.every((path) => said.includes(path)) ? 'of them' : 'scripts')
    text.push(`${which} ${is} not UTF-8. ${it} read as Windows-1252 and will be saved as UTF-8.`)
    detail.push(`Not UTF-8, to be saved as UTF-8:\n${converted.join('\n')}`)
  }
  if (text.length === 0) return null
  // Marked as a problem where the user has to know it before the next save, and otherwise as news that stays:
  // the user may be reading another window, and this one now has another text than before.
  const notice = { text: text.join(' '), detail: detail.join('\n\n') }
  return converted.length > 0 ? { ...notice, error: true } : { ...notice, error: false, stays: true }
}

/** What this has to know of the saves, which change the same files. */
export interface ScriptSaves {
  /** The file a query window is on, as the last save left it, also when the state does not have that yet. */
  fileNow(tabId: string): TabFile | null
  /** Whether a save of the window is under way, the questions it asks included. */
  saving(tabId: string): boolean
  /** Notes that the window has the text of `file` now. */
  took(tabId: string, file: TabFile): void
}

/** How long a file that was just changed is given to be written to its end before it is looked at again. */
export const SETTLING_MS = 300
/** How many times a file that keeps changing is read before it is left as it is, until the user comes back again. */
const SETTLING_READS = 5

/** Whether two records of one file have it as it was at the same time. */
const sameFile = (one: TabFile, other: TabFile): boolean =>
  one.stamp && other.stamp ? sameStamp(one.stamp, other.stamp) : one.stamp === other.stamp

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Looks at the files of the query windows for what other programs have done to them. */
export function scriptsOnDisk(page: Page, { fileNow, saving, took }: ScriptSaves) {
  const { state, dispatch, api } = page

  /**
   * What a file another program has just changed holds once it has stopped changing, or null if it has not. Many
   * programs save by emptying a file and then writing it, and the app may get the keyboard back between the two: a
   * file that has become smaller than `had`, as an empty one has, is looked at again a moment later before it is taken.
   */
  const settled = async (path: string, had: FileStamp): Promise<TextFile | null> => {
    for (let reads = 0; reads < SETTLING_READS; reads++) {
      if (reads > 0) await pause(SETTLING_MS)
      const file = await api.readTextFile(path)
      if (file.stamp.size < had.size) await pause(SETTLING_MS)
      // The file as read is described as it was before it was read: one written to meanwhile looks otherwise now.
      const now = await api.fileStamp(path)
      if (now && sameStamp(now, file.stamp)) return file
    }
    return null
  }

  /** Per query window, the file as it was when the user was last told that it had been changed. */
  const told = new Map<string, FileStamp>()
  /**
   * Per query window whose file was found gone since the app started, the version of its text that file held, or
   * 'unshown' for a window without changes that the editor had not shown: should the file come back, it holds that again.
   */
  const heldBefore = new Map<string, number | 'unshown'>()

  /** The file of a query window, but for one that is being saved, whose file is this app's to change. */
  const fileOf = (tabId: string): TabFile | null => (saving(tabId) ? null : fileNow(tabId))
  const isChanged = (tabId: string): boolean => state().tabs.find((tab) => tab.id === tabId)?.dirty === true

  /**
   * Notes that a query window's file is gone, where it is: the window has the only copy of the text then, and counts as
   * changed from now on, so that closing it asks. Gives 'new' the first time, and 'known' where it was noted before.
   * A file that cannot be reached, as on a drive that is not connected, is not gone, and leaves the window as it is.
   * Some programs save by removing a file and putting another in its place: with `settling`, one is taken for gone only
   * if it is still so a moment later.
   */
  const noteGone = async (tabId: string, settling: boolean): Promise<'new' | 'known' | null> => {
    const known = fileOf(tabId)
    if (!known || !(await api.fileIsGone(known.path))) return null
    if (settling && !known.gone) {
      await pause(SETTLING_MS)
      if (!(await api.fileIsGone(known.path))) return null
    }
    // Meanwhile the window may have been closed or saved, or its file noted as gone by another look at it.
    const now = fileOf(tabId)
    const editor = page.editor()
    if (!now || !editor || now.path !== known.path || !sameFile(now, known)) return null
    if (now.gone) return 'known'
    const unshown = editor.snapshot(tabId).version === null && !isChanged(tabId)
    const held = editor.markUnsaved(tabId)
    if (unshown) heldBefore.set(tabId, 'unshown')
    else if (held !== null) heldBefore.set(tabId, held)
    else heldBefore.delete(tabId)
    told.delete(tabId)
    took(tabId, { ...now, gone: true })
    return 'new'
  }

  /**
   * For a file that was gone and is there again: the window is no longer changed for its having been gone, and only for
   * what was typed in it. Gives whether it is changed still, or null when it is to be looked at again another time.
   */
  const noteBack = async (tabId: string, known: TabFile): Promise<boolean | null> => {
    const held = heldBefore.get(tabId)
    const editor = page.editor()
    if (!editor) return null
    const { gone: _gone, ...file } = known
    if (typeof held === 'number' || (held === 'unshown' && editor.snapshot(tabId).version === null)) {
      const version = typeof held === 'number' ? held : null
      heldBefore.delete(tabId)
      editor.markSaved(tabId, version)
      took(tabId, file)
      return editor.snapshot(tabId).version !== version
    }
    // Gone since an earlier session, which text the file held is not known: it is only seen whether it has this one.
    const read = await api.readTextFile(known.path)
    const now = fileOf(tabId)
    if (!now?.gone || now.path !== known.path) return null
    heldBefore.delete(tabId)
    const opened = openedFile(read.path ?? known.path, read)
    const { text, version } = editor.snapshot(tabId)
    if (opened.text !== text) {
      took(tabId, file)
      return true
    }
    editor.markSaved(tabId, version)
    took(tabId, opened.file)
    return false
  }

  /** A window's file is looked at once at a time: by the time of the second look the first has settled it. */
  const turns = inTurns<DiskNews | null>()

  /** `asked` is set when the user went to the file themselves, and is then to be told also what was said before. */
  const look = async (tabId: string, asked: boolean): Promise<DiskNews | null> => {
    await dialogsClosed(dialogOpen)
    const found = (): TabFile | null => fileOf(tabId)
    let known = found()
    // Of a file an unfinished save of this app's wrote to, how it should look is not known.
    if (!known || known.unfinished) return null
    const { path } = known
    const onDisk = await api.fileStamp(path)
    if (!onDisk) {
      const gone = await noteGone(tabId, true)
      return gone === 'new' || (gone === 'known' && asked) ? { path, what: 'gone' } : null
    }
    /** Tells of the file as it is now, but only once unless the user went to it. */
    const tellOnce = (what: DiskNews['what']): DiskNews | null => {
      const last = told.get(tabId)
      if (!asked && last && sameStamp(last, onDisk)) return null
      told.set(tabId, onDisk)
      return { path, what }
    }
    let changed = isChanged(tabId)
    if (known.gone) {
      // One that comes back empty has not brought the text back: the window still has the only copy of it.
      const text = page.editor()?.snapshot(tabId).text
      if (onDisk.size === 0 && known.stamp?.size !== 0 && text !== '') return tellOnce('emptied')
      const still = await noteBack(tabId, known)
      if (still === null) return null
      changed = still
      known = found()
    }
    if (!known?.stamp) return null
    const { stamp } = known
    if (sameStamp(stamp, onDisk)) {
      told.delete(tabId)
      return null
    }
    // Meanwhile the window may have been closed, or saved, here or elsewhere.
    const still = (): boolean => {
      const now = found()
      return now !== null && now.path === path && now.stamp !== undefined && sameStamp(now.stamp, stamp)
    }
    if (!still()) return null
    let what: DiskNews['what'] = 'kept'
    if (!changed) {
      const file = await settled(path, stamp)
      // Still being written to, it is looked at again when the user next comes back; the window keeps a whole text.
      if (!file) return null
      await dialogsClosed(dialogOpen)
      const editor = page.editor()
      if (!editor || !still()) return null
      // By its real name from now on: one kept from an earlier session may have been opened by another.
      const opened = openedFile(file.path ?? path, file)
      const before = editor.snapshot(tabId).text
      /**
       * A file found empty may be one another program is writing again, which empties it first and may write the rest
       * only seconds later. Taken, the window would have nothing to save or run and would seem to have lost its script,
       * so it keeps its text as one with changes does: the user is told, and saving asks. An empty window may take it.
       */
      const empty = opened.text === '' && before !== ''
      /**
       * Undo of the new text takes the window back to the file as it was before, so that saving then asks whether to
       * save over the other program's text; Redo gives it the file as it is again. Only while the window is on either:
       * once it is saved, the file is the user's own.
       */
      const had = known
      const undone = (back: boolean): void => {
        const [from, to] = back ? [opened.file, had] : [had, opened.file]
        const now = fileNow(tabId)
        if (now?.stamp && now.path === from.path && sameFile(now, from)) took(tabId, now.gone ? { ...to, gone: true } : to)
      }
      const replaced = empty ? 'emptied' : editor.replaceText(tabId, opened.text, false, undone)
      // Not forced, no selection is let go: a window with one over what changed is left as it is, as below.
      if (replaced === 'replaced' || replaced === 'unselected') {
        told.delete(tabId)
        took(tabId, opened.file)
        // Written again as it was, there is nothing new in it.
        if (before === opened.text) return null
        return { path: opened.file.path, what: 'reloaded', ...(file.converted ? { converted: true } : {}) }
      }
      // Emptied, or text selected in it would change. Otherwise it was typed in while the file was read, and has
      // changes now.
      if (replaced !== 'changed') what = replaced
    }
    return tellOnce(what)
  }
  // A file that cannot be read now is not a problem to report: the window still has its text.
  const lookInTurn = (tabId: string, asked: boolean): Promise<DiskNews | null> =>
    turns(tabId, () => look(tabId, asked)).catch(() => null)

  /** What was last told of files that are gone, and the news it was made of. */
  let toldGone: { text: string; news: DiskNews[]; reloadsTold: boolean } | null = null
  /** The notice for `news`, as `diskNotice` has it, kept in mind where it says that a file is gone. */
  const noticeOf = (news: DiskNews[], reloadsTold = true): Notice | null => {
    const notice = diskNotice(news, reloadsTold)
    if (notice && news.some(({ what }) => what === 'gone')) toldGone = { text: notice.text, news, reloadsTold }
    return notice
  }
  /** Takes back that a file is gone once it is there again, if the status bar still says so. The rest of what it says stays. */
  const takeBackGone = (): void => {
    const shown = state().notice
    // Said beside a problem, it comes after that: see `Notice.besides`.
    if (!toldGone || !shown || shown.text !== [...(shown.besides ? [shown.besides.text] : []), toldGone.text].join(' ')) return
    const { news, reloadsTold } = toldGone
    const files = state().tabs.map(({ id }) => fileNow(id))
    const left = news.filter(({ path, what }) => what !== 'gone' || files.some((file) => file?.path === path && file.gone))
    if (left.length === news.length) return
    const notice = noticeOf(left, reloadsTold)
    // What is left goes beside the problem again, which stays also where nothing is.
    dispatch({ type: 'notice', notice: shown.besides ? (notice ? { ...notice, onReturn: true } : shown.besides) : notice })
  }

  let looking = false
  let again = false
  /**
   * Looks at the files of all the query windows, one after the other, and tells of those that were changed: for when
   * the app gets the keyboard back, from the program that may have done so. Asked for while it is at it, it goes
   * round once more after that.
   */
  const lookAtAll = async (): Promise<void> => {
    again = true
    if (looking) return
    looking = true
    try {
      while (again) {
        again = false
        const news: DiskNews[] = []
        for (const { id, file } of state().tabs) {
          const said = file ? await lookInTurn(id, false) : null
          if (said) news.push(said)
        }
        const notice = noticeOf(news)
        // Found as the app gets the keyboard back, it may come just before the click that brought the user back.
        if (notice) dispatch({ type: 'notice', notice: { ...notice, onReturn: true } })
        else takeBackGone()
      }
    } finally {
      looking = false
    }
  }

  /**
   * A query window on a file comes back with the text it had. If another program has changed
   * the file since, a window without changes of its own shows the file as it is now. One with
   * changes keeps them: saving it asks first. So does one whose file is found empty, as when the user comes back, which
   * is said once. Looked into after the window is up, not before.
   */
  const refreshAll = (): void => {
    const refresh = async (tabId: string): Promise<DiskNews | null> => {
      // Not a window with changes, nor one whose file a failed save of this app's left incomplete.
      const found = (): TabFile | null => refreshableFile(state().tabs.find((t) => t.id === tabId))
      const kept = found()
      if (!kept) return null
      const onDisk = await api.fileStamp(kept.path)
      if (!onDisk) return (await noteGone(tabId, true)) === 'new' ? { path: kept.path, what: 'gone' } : null
      if (kept.stamp && sameStamp(kept.stamp, onDisk)) return null
      const file = await api.readTextFile(kept.path)
      const opened = openedFile(file.path ?? kept.path, file)
      // Meanwhile the window may have been typed in, closed or saved elsewhere.
      const now = found()
      const editor = page.editor()
      if (!now || now.path !== kept.path || !editor) return null
      // Taken, the script would be gone from the window and from everywhere else: see `empty` in `look`. The window
      // keeps the file it had, so saving asks, and coming back does not tell of the same file again.
      if (opened.text === '' && editor.snapshot(tabId).text !== '') {
        told.set(tabId, onDisk)
        return { path: kept.path, what: 'emptied' }
      }
      if (!editor.reload(tabId, opened.text)) return null
      took(tabId, opened.file)
      // Said only if it is not UTF-8: see `diskNotice`.
      return { path: opened.file.path, what: 'reloaded', ...(file.converted ? { converted: true } : {}) }
    }
    const looks = state().tabs.map(({ id, file }) =>
      // One whose file was gone in the last session counts as changed for that alone, until the file is found to be back.
      turns(id, () => (file?.gone ? look(id, false) : refresh(id))).catch(() => null)
    )
    // In one notice once all are looked at, as when the user comes back, whatever order they were read in.
    void Promise.all(looks).then((news) => {
      const notice = noticeOf(news.filter((each) => each !== null), false)
      if (notice) dispatch({ type: 'notice', notice })
    })
  }

  return {
    refreshAll,
    lookAtAll,
    /** Looks at the file of a query window the user has just gone to by asking for the file, and says what to tell of it. */
    lookAt: async (tabId: string): Promise<Notice | null> => {
      const news = await lookInTurn(tabId, true)
      return news && noticeOf([news])
    },
    /** Notes that the file of a query window that is to be closed is gone, if it is, and says whether. */
    noteGone: async (tabId: string): Promise<boolean> => (await noteGone(tabId, false).catch(() => null)) !== null,
    /** Notes that the user has been asked about the file as it is now, so that this change is not told of again. */
    askedAbout: async (tabId: string, path: string): Promise<void> => {
      const stamp = await api.fileStamp(path).catch(() => null)
      if (stamp) told.set(tabId, stamp)
    },
    /** Forgets what is known of a query window that is being closed. */
    forget: (tabId: string): void => {
      told.delete(tabId)
      heldBefore.delete(tabId)
    }
  }
}
