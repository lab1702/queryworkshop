import { trimBlanks } from '../../shared/tokens'
import type { ClosedQueries } from './closedQueries'
import type { Databases } from './databases'
import type { Page } from './page'
import type { QueryRuns } from './runs'
import type { ScriptFiles } from './scriptFiles'
import { tabCloseWarnings } from './state/closing'
import { databaseFileOf } from './state/databaseLists'
import type { QueryTab } from './state/model'
import { dropRows, forgetWidths } from './state/rows'
import { forgetSql } from './state/storage'

/**
 * How long closing a query window waits for the engine to say whether it is inside a transaction,
 * as just after a reload, before it asks the user without knowing. As long as the main process
 * waits for the page's answer when the app is closed.
 */
const TRANSACTIONS_WAIT_MS = 2000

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
    runs: Pick<QueryRuns, 'forget'>
    databases: Pick<Databases, 'forgetWindow'>
    scripts: Pick<ScriptFiles, 'save' | 'forget'>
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

  const closing = new Set<string>()
  /** Closes a query window, once what it would lose has been asked about. `onClosed` is called as it is closed. */
  const close = async (tabId: string, onClosed?: () => void): Promise<void> => {
    const tab = state().tabs.find((t) => t.id === tabId)
    if (!tab || closing.has(tabId)) return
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
      const close = await askToCloseTab(() => state().tabs.find((t) => t.id === tabId), heard, {
        confirmClose: (name, warnings) => api.confirmClose(name, warnings),
        confirmSave: (name, incomplete) => api.confirmSave(name, incomplete),
        save: () => scripts.save(tabId, false)
      })
      if (!close) return
    } finally {
      closing.delete(tabId)
    }
    const current = state().tabs.find((t) => t.id === tabId)
    if (!current) return
    // A run waiting for a database switch goes with the window, and is never sent. Nor are the
    // window's switches that are still to be sent: they would come after the window is closed.
    // The window that takes its place, if it was the last, is in the database chosen for it.
    const database = switches.chosen(tabId)
    // Taken from the editor, which has what was typed a moment ago. A window with nothing in it is not kept.
    const sql = page.editor()?.snapshot(tabId).text ?? ''
    const { title, file, dirty } = current
    const scratch = file === null && trimBlanks(sql) !== ''
    if (file !== null || scratch) {
      const place =
        database === undefined
          ? { database: current.database, databaseFile: current.databaseFile }
          : { database, databaseFile: databaseFileOf(state().catalog, database) }
      closed.add({ title, dirty, sql, ...place, ...(file ? { path: file.path } : {}) })
    }
    runs.forget(tabId)
    switches.close(tabId)
    engine.send({ type: 'closeTab', tabId })
    databases.forgetWindow(tabId)
    dropRows(current)
    forgetWidths(tabId)
    forgetSql(tabId)
    scripts.forget(tabId)
    onClosed?.()
    // Its text is nowhere else, and it was closed without a question.
    const notice = scratch
      ? { text: `Closed ${title}. ${api.platform === 'darwin' ? '⇧⌘T' : 'Ctrl+Shift+T'} brings it back.`, error: false }
      : undefined
    dispatch({ type: 'closeTab', id: tabId, replacementId: crypto.randomUUID(), database, notice })
  }

  return {
    close,
    /** Whether a query window is being closed, which can take as long as a question is open. */
    isClosing: (tabId: string): boolean => closing.has(tabId),
    /** To be called once the engine has said which query windows are inside a transaction. */
    transactionsKnown: (): void => {
      for (const resolve of transactionsWaiting.splice(0)) resolve()
    }
  }
}
