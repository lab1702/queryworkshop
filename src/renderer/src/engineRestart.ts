/**
 * The way out of a query that does not stop. DuckDB stops one only where it looks whether it is to, and in a few places
 * it never does, as in a damaged workbook that it reads in circles: nothing but the end of the engine's process ends such
 * a query. So once one has been cancelled for a while that is offered, and asked about first, as it ends all else that
 * goes on in the engine and takes what is only in memory along.
 */
import { useEffect, useRef } from 'react'
import { nameOnLine } from '../../shared/closing'
import type { Page } from './page'
import { closeRisks } from './state/closing'
import { lostInMemory, lostInWindow } from './state/lostWithEngine'
import { hasNotStopped, isCancelling } from './state/model'
import type { AppState, QueryTab } from './state/model'
import type { Action } from './state/reducer'
import { shownNames } from './tabNames'

/** How long a query gets to stop before the way out is offered. Most stop at once, and the slowest that do in some seconds. */
export const NOT_STOPPED_MS = 10_000

/** The names of some query windows, the first of them where they are many. */
function named(all: QueryTab[], some: QueryTab[]): string {
  const shown = shownNames(all)
  const names = some.slice(0, 5).map(({ id, title }) => nameOnLine(shown.get(id) ?? title))
  return names.join(', ') + (some.length > names.length ? ` and ${some.length - names.length} more` : '')
}

/** What restarting the engine would lose, beside the queries that do not stop, a line each, and what it keeps. */
export function restartWarnings(state: AppState): string[] {
  const { tabs } = state
  const others = tabs.filter((tab) => !hasNotStopped(tab))
  const risks = closeRisks(others)
  const lines = ['This ends the query that does not stop.']
  const running = others.filter((tab) => tab.status === 'running')
  if (running.length > 0) lines.push(`Queries running in other query windows are ended too: ${named(tabs, running)}.`)
  if (risks.exporting > 0) lines.push(`Results being saved as Parquet are not written: ${named(tabs, others.filter((tab) => tab.exporting !== null))}.`)
  const open = tabs.filter((tab) => tab.transaction)
  if (open.length > 0) lines.push(`Open transactions are rolled back: ${named(tabs, open)}.`)
  const memory = lostInMemory(state.catalog, state.engine.database, 'lost')
  if (memory !== null) lines.push(memory)
  const own = tabs.filter((tab) => lostInWindow(tab) !== null)
  if (own.length > 0) lines.push(`Temporary tables, variables and the schema chosen are lost in: ${named(tabs, own)}.`)
  lines.push('Your database files are opened again as before, and the text and the results of every query window stay.')
  return lines
}

/** Asks whether to restart the engine, and has it done. */
export function engineRestart({ state, dispatch, api, failed }: Pick<Page, 'state' | 'dispatch' | 'api' | 'failed'>) {
  let asking = false
  return {
    ask: async (): Promise<void> => {
      if (asking) return
      asking = true
      try {
        if (!(await api.confirmRestartEngine(restartWarnings(state())))) return
        // What was to be ended may have ended while the question was there, and nothing else is to go for it.
        if (state().tabs.some(hasNotStopped)) api.restartEngine()
        else dispatch({ type: 'notice', notice: { text: 'The query has stopped by itself, so the database engine was not restarted.', error: false, stays: true } })
      } catch (error) {
        failed('Could not restart the database engine', error)
      } finally {
        asking = false
      }
    }
  }
}

/** Notes of each run or save that was asked to stop that it has not, once that is `after` ago. */
export function useNotStopped(tabs: QueryTab[], dispatch: (action: Action) => void, after = NOT_STOPPED_MS): void {
  /** The time each is waited for, by the query window and what it runs. */
  const waits = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  useEffect(() => {
    const asked = new Map(tabs.filter(isCancelling).map((tab) => [`${tab.id} ${tab.cancelling}`, tab]))
    for (const [key, wait] of waits.current) {
      if (asked.has(key)) continue
      clearTimeout(wait)
      waits.current.delete(key)
    }
    for (const [key, { id, cancelling }] of asked) {
      if (!waits.current.has(key)) waits.current.set(key, setTimeout(() => dispatch({ type: 'notStopped', tabId: id, runId: cancelling! }), after))
    }
  }, [tabs, dispatch, after])
  useEffect(() => {
    const all = waits.current
    return () => {
      for (const wait of all.values()) clearTimeout(wait)
      all.clear()
    }
  }, [])
}
