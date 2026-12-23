/** Scripts another program changes while they are open here: what their query windows do, and what is said of it. */
import { fileName } from '../../shared/files'
import { sameStamp } from '../../shared/protocol'
import type { FileStamp, TextFile } from '../../shared/protocol'
import type { ClosedQuery } from './closedQueries'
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
      emptied.length === 1
        ? ['was', 'Its query window keeps the text as unsaved changes']
        : ['were', 'Their query windows keep the texts as unsaved changes']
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
/** The most bytes a file has that holds no text but the mark of its encoding. */
const LONGEST_MARK = 3
/**
 * How long after each other a file that was found empty is looked at again, in milliseconds: the program that writes it
 * again may take seconds to fill it, while the user stays in this app.
 */
const REFILL_LOOKS_MS = [1_000, 2_000, 4_000, 8_000, 16_000]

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
   * Per query window whose file was found gone or emptied since the app started, the version of its text that file held,
   * or for a window without changes that the editor had not shown, the text itself: once the file has a text again, the
   * window is changed only where it has another text than that.
   */
  const heldBefore = new Map<string, number | { text: string }>()

  /** The file of a query window, but for one that is being saved, whose file is this app's to change. */
  const fileOf = (tabId: string): TabFile | null => (saving(tabId) ? null : fileNow(tabId))
  const isChanged = (tabId: string): boolean => state().tabs.find((tab) => tab.id === tabId)?.dirty === true

  /**
   * Notes that a query window's file, which was `known` so before it was looked at, is gone or emptied: the window has the
   * only copy of the text then, and counts as changed from now on, so that closing it asks. Gives 'new' the first time,
   * 'known' where it was noted before, and null where the window has been closed or saved meanwhile.
   */
  const noteLost = (tabId: string, known: TabFile, why: 'gone' | 'emptied'): 'new' | 'known' | null => {
    const now = fileOf(tabId)
    const editor = page.editor()
    if (!now || !editor || now.path !== known.path || !sameFile(now, known)) return null
    if (now[why]) return 'known'
    const { gone, emptied, ...file } = now
    // Where it was lost in the other way before, what it held before that is known already.
    if (!gone && !emptied) {
      const { text, version } = editor.snapshot(tabId)
      const unshown = version === null && !isChanged(tabId)
      const held = editor.markUnsaved(tabId)
      if (unshown) heldBefore.set(tabId, { text })
      else if (held !== null) heldBefore.set(tabId, held)
      else heldBefore.delete(tabId)
    }
    took(tabId, { ...file, [why]: true })
    if (why === 'emptied') void untilRefilled(tabId)
    return 'new'
  }

  /**
   * Notes that a query window's file is gone, where it is, as `noteLost` does.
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
    const noted = noteLost(tabId, known, 'gone')
    if (noted === 'new') told.delete(tabId)
    return noted
  }

  /**
   * Whether a file that looks as `onDisk` has no text in it, and still has none a moment later: many programs save by
   * emptying a file and then writing it.
   */
  const staysEmpty = async (path: string, onDisk: FileStamp): Promise<boolean> => {
    const empty = async (stamp: FileStamp | null): Promise<boolean> =>
      stamp !== null && (stamp.size === 0 || (stamp.size <= LONGEST_MARK && (await api.readTextFile(path)).text === ''))
    if (!(await empty(onDisk))) return false
    await pause(SETTLING_MS)
    return empty(await api.fileStamp(path))
  }

  /**
   * Notes that a query window's file, which looks as `onDisk` now, was emptied, where it was and the window has text, as
   * `noteLost` does. Taken, an empty file would leave the window with nothing to save or run. One that had nothing in it
   * before was not emptied, and of one an unfinished save of this app's wrote to it is not known how it should look.
   */
  const noteEmptied = async (tabId: string, onDisk: FileStamp): Promise<'new' | 'known' | null> => {
    const known = fileOf(tabId)
    if (!known?.stamp || known.unfinished || known.stamp.size === 0 || sameStamp(known.stamp, onDisk)) return null
    if (!known.emptied && page.editor()?.snapshot(tabId).text === '') return null
    return (await staysEmpty(known.path, onDisk)) ? noteLost(tabId, known, 'emptied') : null
  }

  /**
   * For a file that was gone or emptied and has a text again: the window is no longer changed for that, and only for
   * what was typed in it. Gives whether it is changed still, or null when it is to be looked at again another time.
   */
  const noteBack = async (tabId: string, known: TabFile): Promise<boolean | null> => {
    const held = heldBefore.get(tabId)
    const editor = page.editor()
    if (!editor) return null
    const { gone: _gone, emptied: _emptied, ...file } = known
    const shown = editor.snapshot(tabId)
    if (typeof held === 'number' || held?.text === shown.text) {
      const version = typeof held === 'number' ? held : shown.version
      heldBefore.delete(tabId)
      editor.markSaved(tabId, version)
      took(tabId, file)
      return shown.version !== version
    }
    // Lost since an earlier session, which text the file held is not known: it is only seen whether it has this one.
    const read = await api.readTextFile(known.path)
    const now = fileOf(tabId)
    if (!(now?.gone || now?.emptied) || now.path !== known.path) return null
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

  /** Waits until the page has been drawn with a query window whose file is no longer gone or emptied. */
  const drawnBack = async (tabId: string): Promise<void> => {
    const drawn = (): boolean => !state().tabs.some(({ id, file }) => id === tabId && (file?.gone || file?.emptied))
    for (let tries = 0; tries < 100 && !drawn(); tries++) await pause(10)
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
    // Also one that was gone and comes back empty, which has not brought the text back.
    if (await noteEmptied(tabId, onDisk)) return tellOnce('emptied')
    let changed = isChanged(tabId)
    known = found()
    if (known?.gone || known?.emptied) {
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
      // Emptied only now, while it was read. An empty window may take it.
      if (opened.text === '' && before !== '') return noteLost(tabId, known, 'emptied') && tellOnce('emptied')
      /**
       * Undo of the new text takes the window back to the file as it was before, so that saving then asks whether to
       * save over the other program's text; Redo gives it the file as it is again. Only while the window is on either:
       * once it is saved, the file is the user's own.
       */
      const had = known
      const undone = (back: boolean): void => {
        const [from, to] = back ? [opened.file, had] : [had, opened.file]
        const now = fileNow(tabId)
        if (!now?.stamp || now.path !== from.path || !sameFile(now, from)) return
        took(tabId, { ...to, ...(now.gone ? { gone: true } : {}), ...(now.emptied ? { emptied: true } : {}) })
      }
      const replaced = editor.replaceText(tabId, opened.text, false, undone)
      // Not forced, no selection is let go: a window with one over what changed is left as it is, as below.
      if (replaced === 'replaced' || replaced === 'unselected') {
        told.delete(tabId)
        took(tabId, opened.file)
        // Written again as it was, there is nothing new in it.
        if (before === opened.text) return null
        return { path: opened.file.path, what: 'reloaded', ...(file.converted ? { converted: true } : {}) }
      }
      // Text selected in it would change. Otherwise it was typed in while the file was read, and has changes now.
      if (replaced !== 'changed') what = replaced
    }
    return tellOnce(what)
  }
  // A file that cannot be read now is not a problem to report: the window still has its text.
  const lookInTurn = (tabId: string, asked: boolean): Promise<DiskNews | null> =>
    turns(tabId, () => look(tabId, asked)).catch(() => null)

  /** What was last told of files that are gone or emptied, and the news it was made of. */
  let toldLost: { text: string; news: DiskNews[]; reloadsTold: boolean } | null = null
  /** The notice for `news`, as `diskNotice` has it, kept in mind where it says that a file is gone or emptied. */
  const noticeOf = (news: DiskNews[], reloadsTold = true): Notice | null => {
    const notice = diskNotice(news, reloadsTold)
    if (notice && news.some(({ what }) => what === 'gone' || what === 'emptied')) toldLost = { text: notice.text, news, reloadsTold }
    return notice
  }
  /** Takes back that a file is gone or emptied once it has a text again, if the status bar still says so. The rest of what it says stays. */
  const takeBackLost = (): void => {
    const shown = state().notice
    // Said beside a problem, it comes after that: see `Notice.besides`.
    if (!toldLost || !shown || shown.text !== [...(shown.besides ? [shown.besides.text] : []), toldLost.text].join(' ')) return
    const { news, reloadsTold } = toldLost
    const files = state().tabs.map(({ id }) => fileNow(id))
    const left = news.filter(({ path, what }) => (what !== 'gone' && what !== 'emptied') || files.some((file) => file?.path === path && file[what]))
    if (left.length === news.length) return
    const notice = noticeOf(left, reloadsTold)
    // What is left goes beside the problem again, which stays also where nothing is.
    dispatch({ type: 'notice', notice: shown.besides ? (notice ? { ...notice, onReturn: true } : shown.besides) : notice })
  }
  /** Looks again at the file of a query window that was found empty, for a while, and takes that back once it has been filled. */
  const untilRefilled = async (tabId: string): Promise<void> => {
    for (const ms of REFILL_LOOKS_MS) {
      await pause(ms)
      if (!fileNow(tabId)?.emptied) return
      const news = await lookInTurn(tabId, false)
      const notice = news && noticeOf([news])
      if (notice) dispatch({ type: 'notice', notice })
      if (fileNow(tabId)?.emptied) continue
      if (!notice) takeBackLost()
      return
    }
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
        else takeBackLost()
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
      const emptied = (): DiskNews => {
        told.set(tabId, onDisk)
        return { path: kept.path, what: 'emptied' }
      }
      if (await noteEmptied(tabId, onDisk)) return emptied()
      const file = await api.readTextFile(kept.path)
      const opened = openedFile(file.path ?? kept.path, file)
      // Meanwhile the window may have been typed in, closed or saved elsewhere.
      const now = found()
      const editor = page.editor()
      if (!now || now.path !== kept.path || !editor) return null
      // Emptied only now, or not known how it looked before. Taken, the script would be gone from here too.
      if (opened.text === '' && editor.snapshot(tabId).text !== '') return noteLost(tabId, now, 'emptied') && emptied()
      if (!editor.reload(tabId, opened.text)) return null
      took(tabId, opened.file)
      // Said only if it is not UTF-8: see `diskNotice`.
      return { path: opened.file.path, what: 'reloaded', ...(file.converted ? { converted: true } : {}) }
    }
    const looks = state().tabs.map(({ id, file, dirty }) =>
      // One with changes keeps them, and is only told of. One whose file was gone or emptied in the last session counts
      // as changed for that alone, until the file is found to have a text again.
      turns(id, () => (file && dirty ? look(id, false) : refresh(id))).catch(() => null)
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
    /**
     * Notes that the file of a query window that is to be closed is gone or emptied, if it is, and says which. Where it
     * was and has a text again, that is taken back first, so that closing does not ask for what is no longer so.
     */
    noteLost: async (tabId: string): Promise<'gone' | 'emptied' | null> => {
      try {
        if (await noteGone(tabId, false)) return 'gone'
        const known = fileOf(tabId)
        const onDisk = known && (await api.fileStamp(known.path))
        if (!onDisk) return null
        if (await noteEmptied(tabId, onDisk)) return 'emptied'
        const now = fileOf(tabId)
        if (now && (now.gone || now.emptied) && (await noteBack(tabId, now)) !== null) await drawnBack(tabId)
      } catch {
        // A file that cannot be looked at now is not known to be lost.
      }
      return null
    },
    /**
     * The file of a query window that is opened again with the text it had, as `now`, the file at `path`, has been emptied
     * since: as if the window had been open all along.
     */
    emptiedFile: (tabId: string, path: string, was: ClosedQuery, now: TabFile): TabFile => {
      if (!was.dirty) heldBefore.set(tabId, { text: was.sql })
      if (now.stamp) told.set(tabId, now.stamp)
      void untilRefilled(tabId)
      const { gone: _gone, ...file } = was.file ?? now
      return { ...file, path, emptied: true }
    },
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
