import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { GridCell, QueryTab, ResultPane, ResultSet } from '../state'
import { rowStore } from '../state'
import { Grid, naturalGridHeight } from './Grid'
import { PlanView } from './PlanView'
import { ValueViewer } from './ValueViewer'
import type { ViewedValue } from './ValueViewer'

const STACKED_GRID_MAX_HEIGHT = 260
const NO_ROWS: never[] = []

interface Props {
  tab: QueryTab
  onPane(pane: ResultPane): void
  /** Save Results As, for one result. */
  onSave(result: ResultSet): void
  /** Something asked of a grid could not be done; `text` says what, for the status bar. */
  onProblem?(text: string): void
}

/**
 * The tab a key moves to from the one at `index` of `count`, or -1 when the
 * key does not move. The arrows go round from the last tab to the first.
 */
export function tabTarget(count: number, index: number, key: string): number {
  if (key === 'ArrowRight') return (index + 1) % count
  if (key === 'ArrowLeft') return (index + count - 1) % count
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  return -1
}

/** Where focus is, as the results pane sees it: in the pane, on nothing (the page itself), or somewhere else. */
export type FocusPlace = 'pane' | 'none' | 'elsewhere'

/**
 * Where to put focus after the pane has changed: in the first grid, on the tab that is
 * showing, or nowhere (null) to leave it be.
 *
 * A run empties the results, and the grid that had focus goes with them: focus then falls to
 * the page, where the arrows and Ctrl+C do nothing. `lost` says that this has just happened;
 * `waiting` that it did before, and the pane is holding focus on its tab for the grid to come.
 * Focus that is anywhere else, the editor above all, is never taken.
 */
export function regainedFocus(
  lost: boolean,
  waiting: boolean,
  now: FocusPlace,
  hasGrid: boolean
): 'grid' | 'tab' | null {
  if (now === 'elsewhere') return null
  if (now === 'none') return lost || waiting ? (hasGrid ? 'grid' : 'tab') : null
  return waiting && hasGrid ? 'grid' : null
}

/** The Results / Messages / Execution Plan tabs under the editor. */
export function ResultsPane({ tab, onPane, onSave, onProblem }: Props) {
  const single = tab.results.length === 1
  // The plan tab is only there when the last run made plans.
  const hasPlans = tab.plans.length > 0
  const pane: ResultPane = tab.pane === 'plan' && !hasPlans ? 'results' : tab.pane
  const [viewed, setViewed] = useState<ViewedValue | null>(null)
  const id = useId()
  const panelId = `${id}-panel`
  const tabId = `${id}-tab`
  const panes: { pane: ResultPane; label: string }[] = [
    { pane: 'results', label: 'Results' },
    { pane: 'messages', label: 'Messages' }
  ]
  if (hasPlans) panes.push({ pane: 'plan', label: 'Execution Plan' })

  // Tab stops at the tab that is showing and the arrow keys go between the tabs, as in any tab strip.
  const onTabKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const next = tabTarget(
      panes.length,
      panes.findIndex((each) => each.pane === pane),
      event.key
    )
    if (next === -1) return
    event.preventDefault()
    onPane(panes[next].pane)
    event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus()
  }
  // The one pane in the DOM is the panel of the tab that is showing.
  const panel = { role: 'tabpanel', id: panelId, 'aria-labelledby': tabId }

  // The grids are memoised, so what they call must stay the same from one render to the next.
  const latest = useRef({ tab, onSave, onProblem })
  latest.current = { tab, onSave, onProblem }
  const view = useCallback((key: string, { row, column }: GridCell) => {
    const result = latest.current.tab.results.find((candidate) => candidate.key === key)
    const value = rowStore.get(key)?.[row]?.[column]
    if (result && value !== undefined) setViewed({ column: result.columns[column], row, value })
  }, [])
  const save = useCallback((key: string) => {
    const result = latest.current.tab.results.find((candidate) => candidate.key === key)
    if (result) latest.current.onSave(result)
  }, [])
  const problem = useCallback((text: string) => {
    if (latest.current.onProblem) latest.current.onProblem(text)
    else console.error(text)
  }, [])

  // Whether focus is in the pane as this render begins, before the page is changed: once a grid
  // has gone, focus has gone from it without a word, and can no longer be asked where it was.
  const rootRef = useRef<HTMLDivElement>(null)
  const hadFocus = useRef(false)
  hadFocus.current = rootRef.current !== null && rootRef.current.contains(document.activeElement)
  // The tab focus was put on while the first grid of a run was still to come.
  const holding = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const active = document.activeElement
    const now: FocusPlace = root.contains(active) ? 'pane' : !active || active === document.body ? 'none' : 'elsewhere'
    // Only focus that is still on the tab it was put on is waiting: one the user moved is theirs.
    const waiting = holding.current !== null && (now === 'none' || active === holding.current)
    const grid = root.querySelector<HTMLElement>('[role="grid"]')
    const target = regainedFocus(hadFocus.current && now === 'none', waiting, now, grid !== null)
    holding.current = null
    if (target === 'grid') grid?.focus()
    else if (target === 'tab' || waiting) {
      const shown = root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      if (target === 'tab') shown?.focus()
      // A run that is over has brought every grid it will: the tab is then the user's to stay on.
      if (tab.status === 'running' && shown && document.activeElement === shown) holding.current = shown
    }
  })

  return (
    <div className="results-pane" ref={rootRef}>
      <div className="pane-tabs" role="tablist" aria-label="Query output" onKeyDown={onTabKey}>
        {panes.map((each) => {
          const shown = each.pane === pane
          return (
            <button
              key={each.pane}
              role="tab"
              id={shown ? tabId : undefined}
              aria-selected={shown}
              aria-controls={shown ? panelId : undefined}
              tabIndex={shown ? 0 : -1}
              className={'pane-tab' + (shown ? ' is-active' : '')}
              onClick={() => onPane(each.pane)}
            >
              {each.label}
            </button>
          )
        })}
      </div>

      {pane === 'plan' ? (
        <PlanView plans={tab.plans} panel={panel} />
      ) : pane === 'results' ? (
        <div className={'results-body' + (single ? ' is-single' : '')} {...panel}>
          {tab.results.length === 0 && (
            <div className="results-empty">
              {tab.status === 'running' ? 'Executing query…' : 'Press F5 to execute the query.'}
            </div>
          )}
          {tab.results.map((result) => (
            <div
              className="result-slot"
              key={result.key}
              style={single ? undefined : { height: Math.min(STACKED_GRID_MAX_HEIGHT, naturalGridHeight(result.rowCount)) }}
            >
              <Grid
                viewKey={result.key}
                columns={result.columns}
                rows={rowStore.get(result.key) ?? NO_ROWS}
                rowCount={result.rowCount}
                onView={view}
                onSave={save}
                onProblem={problem}
              />
            </div>
          ))}
        </div>
      ) : (
        // In the Tab order, so that the keyboard can scroll through messages that do not fit.
        <div className="messages-body" data-testid="messages" tabIndex={0} {...panel}>
          {tab.messages.map((message, index) => (
            <pre className={'message' + (message.severity === 'error' ? ' is-error' : '')} key={index}>
              {message.text}
            </pre>
          ))}
        </div>
      )}
      {viewed && <ValueViewer viewed={viewed} onClose={() => setViewed(null)} />}
    </div>
  )
}
