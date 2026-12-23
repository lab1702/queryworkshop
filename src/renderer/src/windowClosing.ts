import type { CloseAnswer } from '../../shared/protocol'
import { trimBlanks } from '../../shared/tokens'
import { askInFront } from './askInFront'
import type { ClosedQueries } from './closedQueries'
import type { Databases } from './databases'
import { forgetFindText } from './findTexts'
import type { Page } from './page'
import { forgetPlanViews } from './planViews'
import type { QueryRuns } from './runs'
import type { ScriptFiles } from './scriptFiles'
import { TRANSACTION_WARNING, mayCommit, tabCloseWarnings } from './state/closing'
import { databaseFileOf } from './state/databaseLists'
import type { QueryTab } from './state/model'
import { dropRows, forgetWidths } from './state/rows'
import { forgetSql } from './state/storage'
import { shownNames } from './tabNames'

/**
 * How long closing a query window waits for the engine to say whether it is inside a transaction,
 * as just after a reload, before it asks the user without knowing. As long as the main process
 * waits for the page's answer when the app is closed.
 */
const TRANSACTIONS_WAIT_MS = 2000

/** How long closing a query window waits to hear whether its file still has a text, which a drive that is slow to answer can put off. */
const LOST_WAIT_MS = 2000

/** What `answer` gives, or `late` where it takes longer than `ms`. */
function answeredWithin<T>(answer: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(late), ms)))
  return Promise.race([answer, waited]).finally(() => clearTimeout(timer))
}

/**
 * How a save of a query window went: not saved (false), saved, or saved with the window's text
 * changed while the file was written, so that what was typed meanwhile is not in the file.
 */
export type SaveResult = false | 'saved' | 'changedSince'

/** The questions closing a query window asks, and how saving its text goes: see `askToCloseTab`. */
export interface CloseQuestions {
  confirmClose(name: string, warnings: string[], mayCommit: boolean): Promise<CloseAnswer>
  confirmSave(name: string, incomplete: boolean, gone?: boolean, emptied?: boolean): Promise<'save' | 'discard' | 'cancel'>
  save(): Promise<SaveResult>
  /**
   * Commits the window's transaction. As for a save: false when that failed, and else whether the text was changed
   * meanwhile. From then on `find` gives the window without the transaction.
   */
  commit(): Promise<SaveResult>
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
 *
 * A transaction the user would have committed is committed last, once nothing more can call the closing off: after a
 * Cancel of the question about the text it is still open. If it cannot be, the window stays. The answer is for the
 * transaction as it was: where something has been run in the window since, it is asked about again.
 */
export async function askToCloseTab(find: () => QueryTab | undefined, heard: boolean, ask: CloseQuestions): Promise<boolean> {
  // What the user has agreed to lose already, which is not asked about twice.
  const agreed = new Set<string>()
  // How the last save here went; none has been made yet.
  let saved: SaveResult | null = null
  // The window's last run as the user chose to have its transaction committed, while that is still to be done.
  let committing: { runId: string | null } | null = null
  let discarded = false
  /** Commits, if that was chosen. Whether the window can go now, is to be looked at again, or is to stay. */
  const finish = async (): Promise<'close' | 'again' | 'stay'> => {
    if (committing === null) return 'close'
    const tab = find()
    // Something has been run in it since it was looked at last.
    if (!tab || tab.runId !== committing.runId || !mayCommit(tab)) return tab ? 'again' : 'stay'
    committing = null
    const committed = await ask.commit()
    if (!committed) return 'stay'
    if (committed === 'saved' || !tab.file || discarded) return 'close'
    saved = 'changedSince'
    return 'again'
  }
  for (;;) {
    const known = find()
    if (!known) return false
    // Its running query, export and open transaction go with its connection, as when the app is
    // closed, and are asked about as they are then.
    if (committing !== null && !(committing.runId === known.runId && mayCommit(known))) {
      // Lost with the engine before it could be committed, which Messages says: the window does not go with it.
      if (committing.runId === known.runId && !known.transaction) return false
      committing = null
      agreed.delete(TRANSACTION_WARNING)
    }
    const warnings = tabCloseWarnings(known, heard)
    if (warnings.some((warning) => !agreed.has(warning))) {
      const answer = await ask.confirmClose(known.title, warnings, mayCommit(known))
      if (answer === 'cancel') return false
      committing = answer === 'commit' ? { runId: known.runId } : null
      for (const warning of warnings) agreed.add(warning)
    }
    // A query that was never a file is closed without asking: Reopen Closed Query brings it back.
    const asked = find()
    if (!asked) return false
    if (discarded || !asked.file || !(saved === null ? asked.dirty : saved === 'changedSince')) {
      const end = await finish()
      if (end === 'again') continue
      return end === 'close'
    }
    // A file a failed save left incomplete stays so if the changes are not saved, and the question
    // says so, as it does of one that is gone or emptied. One saved here since is there, and whole.
    const { incomplete, gone, emptied } = saved === null ? asked.file : {}
    const answer = await ask.confirmSave(asked.title, incomplete === true, gone === true, emptied === true)
    if (answer === 'cancel') return false
    if (answer === 'discard') {
      discarded = true
      continue
    }
    saved = await ask.save()
    if (!saved) return false
  }
}

/**
 * Closing query windows. `closed` keeps those closed last, and `startingTabIds` are the windows the page
 * started with: only these can have a connection the engine kept from an earlier page, and a window made
 * since has an id the engine has never seen.
 */
export function windowClosing(
  page: Page,
  { closed, startingTabIds, runs, databases, scripts }: {
    closed: ClosedQueries
    startingTabIds: ReadonlySet<string>
    runs: Pick<QueryRuns, 'forget' | 'commit'>
    databases: Pick<Databases, 'forgetWindow'>
    scripts: Pick<ScriptFiles, 'save' | 'forget' | 'noteLost'>
  }
) {
  const { state, dispatch, api, engine, switches } = page

  let transactionsWaiting: (() => void)[] = []
  /**
   * Resolves to true once the engine has said which query windows are inside a transaction, which
   * it does as the page connects, or once there is no engine to have kept one. It may not say for
   * a while: it says so once its database is open and the work of the page before this one has
   * let go, which a long Parquet save or the opening of a database can put off. Resolves to false
   * after TRANSACTIONS_WAIT_MS, so that closing a window is not put off for good, nor with nothing
   * to show for it.
   */
  const transactionsHeard = (): Promise<boolean> =>
    state().transactionsKnown
      ? Promise.resolve(true)
      : new Promise((resolve) => {
          const heard = (): void => {
            clearTimeout(timer)
            resolve(true)
          }
          const timer = setTimeout(() => {
            transactionsWaiting = transactionsWaiting.filter((waiting) => waiting !== heard)
            resolve(false)
          }, TRANSACTIONS_WAIT_MS)
          transactionsWaiting.push(heard)
        })

  /** The commits that went through of query windows that are being closed. */
  const committed = new Set<string>()
  /** A query window as it is now, which until the page is drawn again may still show the commit it has just had. */
  const windowNow = (tabId: string): QueryTab | undefined => {
    const tab = state().tabs.find((t) => t.id === tabId)
    return tab?.runId && committed.has(tab.runId) ? { ...tab, status: 'ok', transaction: false } : tab
  }

  /** Commits the transaction of a query window that is being closed, or goes to that window and says why it could not. */
  const commit = async (tab: QueryTab, name: string): Promise<SaveResult> => {
    const textNow = (): string | undefined => page.editor()?.snapshot(tab.id).text
    const before = textNow()
    const { runId, status, why, open, failed } = await runs.commit(tab)
    if (status === 'ok') {
      committed.add(runId)
      return textNow() === before ? 'saved' : 'changedSince'
    }
    // Its Messages have all of it. It may not be the window in front, as when it is closed with the button on its tab.
    dispatch({ type: 'activate', id: tab.id })
    if (status === 'cancelled') {
      // The engine does not interrupt a COMMIT that has begun, so the transaction is there still, though DuckDB may have
      // aborted it for a cancel that came just before. Where it is not said to be there, nothing says how it ended.
      const now = failed
        ? 'DuckDB has aborted its transaction, and its changes are lost.'
        : open
          ? 'Its transaction is still open.'
          : 'Check whether its changes were kept.'
      const text = `${name} was not closed: the commit was cancelled. ${now}`
      dispatch({ type: 'notice', notice: { text, error: true } })
    } else if (status === 'stopped') page.failed(`${name} was not closed, as its transaction may not have been committed`, why ?? '')
    else {
      // Without what is said before it already: the status bar has one line.
      const notCommitted = /^TransactionContext Error: Failed to commit:\s*/
      const reason = (why ?? '').replace(notCommitted, '')
      // Only of that error is it known what became of the changes: DuckDB then rolls them back.
      const undone = !open && notCommitted.test(why ?? '')
      page.failed(`${name} was not closed: the commit failed${undone ? ' and the changes were rolled back' : ''}`, reason)
    }
    return false
  }

  const closing = new Set<string>()
  /** The windows that were closed, which the page may not have been drawn without yet. */
  const closedIds = new Set<string>()
  /**
   * Closes a query window, once what it would lose has been asked about. `onClosed` is called as it is closed. Resolves
   * to false when it stays open. `many` counts those closed together with it that can be brought back.
   * `names` has what the windows are called in the questions, and `alone` says that it is the only one that is closed:
   * then its transaction can be committed first.
   */
  const close = async (
    tabId: string,
    onClosed?: () => void,
    many = { kept: 0, scratch: false },
    names = shownNames(state().tabs),
    alone = true
  ): Promise<boolean> => {
    const tab = state().tabs.find((t) => t.id === tabId)
    if (!tab || closing.has(tabId)) return false
    // Asked about once, however many times closing is tried while a question is open.
    closing.add(tabId)
    try {
      // After a reload the engine may have kept a transaction for this window, which it says
      // as the page connects. Until it has, the window's warnings would leave that out. One that
      // has run something here was told at the end of the run, and the engine's word is not for it;
      // nor is it for one made since the page started.
      const heard = tab.runId !== null || !startingTabIds.has(tabId) || (await transactionsHeard())
      // Not heard in time, the user is told that it may have a transaction, rather than kept
      // waiting or told nothing. Asked about until nothing new has come up while it was saved.
      // A script whose file is gone or emptied has its text only here, also where nothing was changed in it. That may
      // have happened since the app last looked, and the page state does not have what is noted of it now yet.
      const lost = tab.file && (await answeredWithin(scripts.noteLost(tabId), LOST_WAIT_MS, null))
      const find = (): QueryTab | undefined => {
        const now = windowNow(tabId)
        if (!lost || !now?.file) return now
        const { gone: _gone, emptied: _emptied, ...file } = now.file
        return { ...now, dirty: true, file: { ...file, [lost]: true } }
      }
      const close = await askToCloseTab(find, heard, {
        confirmClose: (title, warnings, mayCommit) =>
          askInFront(page, tabId, () => api.confirmClose(names.get(tabId) ?? title, warnings, alone && mayCommit)),
        confirmSave: (title, incomplete, gone, emptied) =>
          askInFront(page, tabId, () =>
            api.confirmSave(names.get(tabId) ?? title, incomplete, ...(emptied ? [gone === true, true] : gone ? [true] : []))
          ),
        save: () => scripts.save(tabId, false),
        commit: () => {
          const now = windowNow(tabId)
          return now ? commit(now, names.get(tabId) ?? now.title) : Promise.resolve(false)
        }
      })
      if (!close) return false
    } finally {
      closing.delete(tabId)
    }
    const current = state().tabs.find((t) => t.id === tabId)
    if (!current) return false
    // A run waiting for a database switch goes with the window, and is never sent. Nor are the
    // window's switches that are still to be sent: they would come after the window is closed.
    // The window that takes its place, if it was the last, is in the database chosen for it.
    const database = switches.chosen(tabId)
    // Taken from the editor, which has what was typed a moment ago. A window with nothing in it is not kept.
    const sql = page.editor()?.snapshot(tabId).text ?? ''
    const { title, previewOf, file, dirty } = current
    const scratch = file === null && trimBlanks(sql) !== ''
    const view = page.editor()?.viewOf(tabId) ?? undefined
    // Among those still there: closed together, the windows are brought back one by one from the last.
    const at = state().tabs.filter(({ id }) => !closedIds.has(id)).findIndex(({ id }) => id === tabId)
    closedIds.add(tabId)
    // Its own text makes room first.
    forgetSql(tabId)
    if (file !== null || scratch) {
      const place =
        database === undefined
          ? { database: current.database, databaseFile: current.databaseFile }
          : { database, databaseFile: databaseFileOf(state().catalog, database) }
      many.kept++
      if (scratch) many.scratch = true
      closed.add({ title, previewOf, dirty, sql, at, view, ...place, ...(file ? { path: file.path, file } : {}) }, many.kept)
    }
    runs.forget(tabId)
    switches.close(tabId)
    engine.send({ type: 'closeTab', tabId })
    databases.forgetWindow(tabId)
    dropRows(current)
    forgetWidths(tabId)
    forgetPlanViews(tabId)
    forgetFindText(tabId)
    scripts.forget(tabId)
    onClosed?.()
    // Its text is nowhere else, and it was closed without a question.
    const keys = api.platform === 'darwin' ? '⇧⌘T' : 'Ctrl+Shift+T'
    const text = many.kept > 1 ? `Closed ${many.kept} queries. ${keys} brings them back, one at a time.` : `Closed ${title}. ${keys} brings it back.`
    const notice = scratch || (many.scratch && many.kept > 1) ? { text, error: false } : undefined
    dispatch({ type: 'closeTab', id: tabId, replacementId: crypto.randomUUID(), database, notice })
    return true
  }

  /**
   * Closes several query windows one after the other, each asked about as when it is closed alone. The first that stays
   * open, as when a question is called off, stops the rest. The one in front goes last: each time it went, the next
   * would come in front, and would count as seen.
   */
  const closeAll = async (tabIds: string[]): Promise<void> => {
    const { activeId, tabs } = state()
    // As the tabs had them when this was asked for: the last of two that are called the same would lose its folder.
    const names = shownNames(tabs)
    const many = { kept: 0, scratch: false }
    for (const tabId of [...tabIds.filter((id) => id !== activeId), ...tabIds.filter((id) => id === activeId)]) {
      if (!(await close(tabId, undefined, many, names, false))) return
    }
  }

  return {
    close: (tabId: string, onClosed?: () => void): Promise<boolean> => close(tabId, onClosed),
    closeAll,
    /** Whether a query window is being closed, which can take as long as a question is open. */
    isClosing: (tabId: string): boolean => closing.has(tabId),
    /** To be called once the engine has said which query windows are inside a transaction. */
    transactionsKnown: (): void => {
      for (const resolve of transactionsWaiting.splice(0)) resolve()
    }
  }
}
