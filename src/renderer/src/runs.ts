import { sameName } from '../../shared/names'
import type { CellValue, EngineEvent, RunRequest, RunStatus } from '../../shared/protocol'
import { trimBlanks } from '../../shared/tokens'
import type { RunText } from './components/Editor'
import type { Page } from './page'
import { databaseFileOf } from './state/databaseLists'
import { hasNotStopped, isBusy } from './state/model'
import type { QueryTab } from './state/model'
import { dropRows, resultKey, rowStore } from './state/rows'
import { noPlanNotice } from './state/notices'
import { stageSql } from './state/storage'

export type QueryRuns = ReturnType<typeof queryRuns>

/** A result as it was when its run had ended: the names of its columns, and the rows that were shown. */
export interface ShownResult {
  columns: string[]
  rows: CellValue[][]
}

/** How the commit of a query window that is being closed went, with why it failed if it did. */
export interface CommitEnd {
  runId: string
  status: RunStatus | 'stopped'
  why?: string
  /** Whether the window still has its transaction, and then whether DuckDB has aborted that. */
  open: boolean
  failed: boolean
}

/**
 * The runs of the query windows. `isClosing` says whether a window is being closed, and `onWaiting` is told
 * which windows have a run waiting for their database switches. `onNotStopped` is called where one is cancelled again that has
 * not stopped long after it was: see `hasNotStopped`.
 */
export function queryRuns(
  page: Page,
  { isClosing, onWaiting, onNotStopped }: { isClosing(tabId: string): boolean; onWaiting(tabIds: ReadonlySet<string>): void; onNotStopped?(): void }
) {
  const { state, dispatch, engine, switches } = page

  /**
   * The runs whose end is to be told, by run. `ended` is told how: `stopped` when the engine stopped with it, `why` as
   * below, `open` whether it left the window inside a transaction, and `failed` whether that has been aborted.
   */
  const awaited = new Map<
    string,
    {
      ended: (status: RunStatus | 'stopped', why?: string, open?: boolean, failed?: boolean) => void
      /** The first error the run has had. */
      why?: string
      /** The names of the columns of each result it has had so far. */
      columns: string[][]
    }
  >()
  /**
   * The run of each query window that waits for its database switches to be over, as when F5 is
   * pressed just after a database is chosen. One at a time: pressing F5 again meanwhile sends no
   * second run. Taken out when the run is called off or its window is closed, and then not run.
   */
  const waitingRuns = new Map<string, object>()
  /** Notes the run that waits in a query window, or with null that none does. */
  const setWaitingRun = (tabId: string, waiting: object | null): void => {
    if (waiting) waitingRuns.set(tabId, waiting)
    else if (!waitingRuns.delete(tabId)) return
    onWaiting(new Set(waitingRuns.keys()))
  }

  /** Runs a script, or the pieces of one that are selected, in a query window, in `database`, which is where the window is. */
  const startRun = (tab: QueryTab, { sql, pieces, script }: RunText, plan: RunRequest['plan'], database: string): void => {
    const runId = crypto.randomUUID()
    dropRows(tab)
    const asked = { planOnly: plan === 'estimated', actualPlans: plan === 'actual' }
    dispatch({ type: 'runStarted', tabId: tab.id, runId, now: Date.now(), ...asked, script })
    // Not known where the window has just been switched: it has a connection then, which knows.
    const file = sameName(database, tab.database) ? tab.databaseFile : undefined
    engine.send({ type: 'run', tabId: tab.id, runId, sql, database, file, pieces, plan })
  }

  /**
   * Runs the script of a query window, or what is selected of it, or shows its estimated plan. Not in one that
   * is busy, or has a run waiting already. `statement` has only the statement the cursor is in run where nothing
   * is selected.
   */
  const execute = (tab: QueryTab, plan: RunRequest['plan'], statement = false): void => {
    if (isBusy(tab) || waitingRuns.has(tab.id)) return
    // The engine would refuse it, and by then the results on screen would be gone. A window whose transaction is not
    // known of yet, after a reload, has none.
    if (plan === 'estimated' && tab.transaction) {
      dispatch({ type: 'notice', notice: noPlanNotice(tab.transactionFailed) })
      return
    }
    const script = page.editor()?.getRunText(statement)
    if (script?.unselected) {
      const text =
        'Nothing was run: reloading the script let go of the selection, as the text in it changed. Select what to ' +
        `run, or ${statement ? 'do this again to run the statement the cursor is in' : 'press F5 again to run the whole script'}.`
      dispatch({ type: 'notice', notice: { text, error: true } })
      return
    }
    if (!script) return
    if (trimBlanks(script.sql) === '') {
      // Said, and until the next action: what the status bar has of the run before would look like the answer to this one.
      const text = `Nothing was ${plan === 'estimated' ? 'planned' : 'run'}: ${script.pieces ? 'only blanks are selected' : 'this query window is empty'}.`
      dispatch({ type: 'notice', notice: { text, error: false, stays: true } })
      return
    }
    page.editor()?.runStarts(script)
    if (!switches.pending(tab.id)) {
      startRun(tab, script, plan, tab.database)
      return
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
    void switches.settled(tab.id).then(({ failed, name }) => {
      // Called off meanwhile, or its window closed.
      if (waitingRuns.get(tab.id) !== waiting) return
      setWaitingRun(tab.id, null)
      // Not after the last switch failed, which the user is told of: the window is not in the
      // database chosen last, where the run was meant for.
      if (failed) return
      const now = state().tabs.find((t) => t.id === tab.id)
      if (!now) return
      // Nor in a window being closed, or one that has started something else, which is said:
      // the status bar no longer says the run waits, and must not leave the user thinking it ran.
      const why = isClosing(now.id) ? 'being closed' : isBusy(now) ? 'busy' : null
      if (why) {
        const text = `The query was not run: this query window was ${why} when it had switched databases.`
        dispatch({ type: 'notice', notice: { text, error: true } })
        return
      }
      // The state may not have the database the switch put the window in yet: the switch says it.
      startRun(now, script, plan, name ?? now.database)
    })
  }

  /** Cancels what a query window is running, or calls off the run that waits in it. */
  const cancel = (tab: QueryTab): void => {
    const runId = tab.status === 'running' ? tab.runId : tab.exporting
    if (runId) {
      // Said at once: DuckDB may take seconds to stop. It can be asked again, should it not have heard.
      dispatch({ type: 'cancelling', tabId: tab.id, runId })
      engine.send({ type: 'cancel', tabId: tab.id, runId })
      if (hasNotStopped(tab)) onNotStopped?.()
    } else if (waitingRuns.has(tab.id)) {
      setWaitingRun(tab.id, null)
      const text = 'The query was not run. It was waiting for this query window to switch databases.'
      dispatch({ type: 'notice', notice: { text, error: false } })
    }
  }

  /**
   * Opens a new query window holding `sql`, in `database`, and runs it if asked.
   * Returns whether its text was kept for the next session. Opening the window
   * clears what the status bar said, so it is for the caller to say when it was not.
   * `ended` is told how the run ended, in which window it was, what it showed, and the first error it had. `named` is what the window is called, if not by the next number.
   */
  const openQueryWindow = (
    sql: string,
    database: string | undefined,
    run: boolean,
    ended?: (status: RunStatus | 'stopped', tabId: string, results: ShownResult[], why?: string) => void,
    named?: { title: string; previewOf?: string }
  ): boolean => {
    const id = crypto.randomUUID()
    const kept = stageSql(id, sql)
    dispatch({ type: 'newTab', id, database, ...named })
    if (run) {
      const runId = crypto.randomUUID()
      if (ended) {
        const columns: string[][] = []
        const results = (): ShownResult[] =>
          columns.map((names, index) => ({ columns: names, rows: rowStore.get(resultKey(runId, index)) ?? [] }))
        awaited.set(runId, { ended: (status, why) => ended(status, id, results(), why), columns })
      }
      dispatch({ type: 'runStarted', tabId: id, runId, now: Date.now(), script: sql })
      const file = database === undefined ? undefined : databaseFileOf(state().catalog, database)
      engine.send({ type: 'run', tabId: id, runId, sql, database, file })
    }
    return kept
  }

  /**
   * Commits the transaction open in a query window that is being closed. A run of the window like any other, so that it
   * is seen, can be cancelled, and has Messages say why where it fails. It is only a COMMIT, whatever the window's text is.
   */
  const commit = (tab: QueryTab): Promise<CommitEnd> =>
    new Promise((resolve) => {
      const runId = crypto.randomUUID()
      const sql = 'COMMIT;'
      awaited.set(runId, {
        ended: (status, why, open, failed) => resolve({ runId, status, why, open: open === true, failed: failed === true }),
        columns: []
      })
      dropRows(tab)
      dispatch({ type: 'runStarted', tabId: tab.id, runId, now: Date.now(), script: sql })
      // In whatever database the window is by now: the transaction is the connection's, and need not be of that one.
      engine.send({ type: 'run', tabId: tab.id, runId, sql })
    })

  return {
    execute,
    commit,
    cancel,
    openQueryWindow,
    /** Whether a run of the query window waits for its database switches to be over. */
    waits: (tabId: string): boolean => waitingRuns.has(tabId),
    /** Drops the run that waits in a query window that is being closed: it is never sent. */
    forget: (tabId: string): void => setWaitingRun(tabId, null),
    /** Tells what waits for the end of a run that it has ended, once the event has gone to the page's state. */
    heard: (event: EngineEvent): void => {
      if (event.type === 'fatal') {
        const stopped = [...awaited.values()]
        awaited.clear()
        for (const { ended } of stopped) ended('stopped', event.text)
      } else if (event.type === 'message') {
        const run = awaited.get(event.runId)
        if (run && event.severity === 'error') run.why ??= event.text
      } else if (event.type === 'resultStart') {
        awaited.get(event.runId)?.columns.push(event.columns.map(({ name }) => name))
      } else if (event.type === 'runEnd') {
        const run = awaited.get(event.runId)
        awaited.delete(event.runId)
        run?.ended(event.status, run.why, event.transaction, event.transactionFailed)
      }
    }
  }
}
