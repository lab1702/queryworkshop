import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, UIEvent as ReactUIEvent } from 'react'
import { SELECT_ALL_EVENT, letterOf } from '../keys'
import type { ScriptPlace } from '../../../shared/protocol'
import type { LogMessage, QueryTab, ResultPane, ResultSet } from '../state/model'
import type { GridCell } from '../state/rows'
import { gridViews, rowStore } from '../state/rows'
import { aroundLine } from '../places'
import { timeTaken } from '../runSummary'
import { Grid, naturalGridHeight } from './Grid'
import { PlanView } from './PlanView'
import { ValueViewer } from './ValueViewer'
import type { ViewedValue } from './ValueViewer'

/** What each of several grids has at the least, if it has rows for it. Room there is besides is shared among them. */
const STACKED_GRID_HEIGHT = 260
const NO_ROWS: never[] = []

interface Props {
  tab: QueryTab
  onPane(pane: ResultPane): void
  /** Save Results As, for one result. */
  onSave(result: ResultSet): void
  /** Something asked of a grid could not be done; `text` says what, for the status bar. */
  onProblem?(text: string): void
  /** An error's line was chosen, to go to its place in the script. */
  onPlace?(place: ScriptPlace): void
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

/**
 * How far each pane is scrolled, so that it comes back as it was left, as each grid in it does. Kept by
 * the first thing the pane shows: that stays the same object while the run adds more, the next run
 * brings another, and once it is let go of nothing is kept here either.
 */
const paneScroll = new WeakMap<object, number>()

/**
 * The runs, by their first message, whose messages the user has scrolled away from the end of, to read them: from then
 * on they are left where they are.
 */
const readBack = new WeakSet<object>()
/** The runs whose first error has been brought into view, which is done once. */
const errorShown = new WeakSet<object>()

/** What the scroll position of `pane` is kept by, if it shows anything. */
export function scrollOwner(tab: Pick<QueryTab, 'results' | 'messages' | 'plans'>, pane: ResultPane): object | undefined {
  if (pane === 'messages') return tab.messages[0]
  if (pane === 'plan') return tab.plans[0]
  // A result is a new object for each batch of its rows; how its grid was left is not.
  return tab.results.length > 0 ? gridViews.get(tab.results[0].key) : undefined
}

/**
 * The size of one of several grids in the pane: what its rows need, or if that is a lot, no less than
 * `STACKED_GRID_HEIGHT` and an equal share of the room the pane has besides.
 */
export function stackedSize(rowCount: number): { flex: string; maxHeight: number } {
  const natural = naturalGridHeight(rowCount)
  return { flex: `1 0 ${Math.min(STACKED_GRID_HEIGHT, natural)}px`, maxHeight: natural }
}

/**
 * What is said under the grid of a result that was cut off at the row limit, where whoever reads or
 * copies the grid sees it. Only a result whose query can be run again can be saved whole, which one that
 * changes something cannot (see `ResultSource.changes`).
 */
export function cutOffNote(result: Pick<ResultSet, 'rowCount' | 'source'>): string {
  const rows = `Cut off at the row limit: only the first ${result.rowCount.toLocaleString('en-US')} rows are here.`
  return result.source && !result.source.changes ? `${rows} To save all of them, use Save Results As with a name that ends in .parquet, which runs the query again.` : rows
}

/**
 * What a screen reader calls a grid. How many there will be is known once the run is over: until then it would be
 * another number for every one of them with each that comes.
 */
export function resultName(index: number, count: number, running: boolean): string {
  if (count === 1) return 'Query result'
  return running ? `Result ${index + 1}` : `Result ${index + 1} of ${count}`
}

/** One message. An error whose place is known goes there from its "LINE 3", or by a double click as in SSMS. */
function Message({ message, onPlace }: { message: LogMessage; onPlace?(place: ScriptPlace): void }) {
  const { text, place } = message
  const className = 'message' + (message.severity === 'error' ? ' is-error' : '')
  if (!place || !onPlace) return <pre className={className}>{text}</pre>
  const [before, line, after] = aroundLine(text, place)
  return (
    <pre className={className} onDoubleClick={() => onPlace(place)}>
      {before}
      {line !== '' && (
        // No button: its text could not be selected with the rest.
        <span
          className="message-place"
          role="link"
          tabIndex={0}
          title="Go to this place in the query"
          onClick={() => onPlace(place)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            onPlace(place)
          }}
        >
          {line}
        </span>
      )}
      {after}
    </pre>
  )
}

/** The Results / Messages / Execution Plan tabs under the editor. */
export function ResultsPane({ tab, onPane, onSave, onProblem, onPlace }: Props) {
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
  const panel = {
    role: 'tabpanel',
    id: panelId,
    'aria-labelledby': tabId,
    onScroll: (event: ReactUIEvent<HTMLDivElement>): void => {
      const owner = scrollOwner(tab, pane)
      if (!owner) return
      const { scrollTop, scrollHeight, clientHeight } = event.currentTarget
      paneScroll.set(owner, scrollTop)
      if (pane !== 'messages') return
      // A few pixels are lost to rounding where the page is zoomed.
      if (scrollTop + clientHeight < scrollHeight - 4) readBack.add(owner)
      else readBack.delete(owner)
    }
  }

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

  const rootRef = useRef<HTMLDivElement>(null)
  const messagesRef = useRef<HTMLDivElement>(null)

  // Only the pane that is showing is in the DOM, and each is made anew at its top, having a key of its own.
  useLayoutEffect(() => {
    const owner = scrollOwner(latest.current.tab, pane)
    const top = owner && paneScroll.get(owner)
    const body = rootRef.current?.querySelector('[role="tabpanel"]')
    if (body && top !== undefined) body.scrollTop = top
  }, [pane])

  /** The run whose messages were last followed to their end as they came. */
  const followed = useRef<object>(undefined)
  // The messages of a run are followed as they come, as in SSMS. When it has failed, its first error is what
  // is brought into view, which after a long script is far from where the messages start.
  useLayoutEffect(() => {
    const owner = pane === 'messages' ? scrollOwner(tab, pane) : undefined
    const body = messagesRef.current
    if (!owner || !body || readBack.has(owner)) return
    if (tab.status === 'running') body.scrollTop = body.scrollHeight
    else if (tab.status === 'error' && !errorShown.has(owner)) {
      errorShown.add(owner)
      const error = body.querySelector<HTMLElement>('.message.is-error')
      // One that is taller than the pane says first what it is, and may go on with a long list: it is read from there.
      error?.scrollIntoView?.({ block: error.offsetHeight > body.clientHeight ? 'start' : 'nearest' })
    } else if (tab.status === 'ok' && followed.current === owner) {
      // The time the run took has come under them.
      body.scrollTop = body.scrollHeight
    }
    followed.current = tab.status === 'running' ? owner : undefined
    // What else changes in the window, as a row count does, is no reason to move what is being read.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [pane, tab.status, tab.messages])

  // The browser's own Select All starts from the whole page, most of which cannot be selected, and
  // ends up with none of the messages. So they are selected here, for the key and for Edit > Select All.
  const selectMessages = (event: { preventDefault(): void }): void => {
    event.preventDefault()
    if (messagesRef.current) window.getSelection()?.selectAllChildren(messagesRef.current)
  }
  useEffect(() => {
    const messages = messagesRef.current
    messages?.addEventListener(SELECT_ALL_EVENT, selectMessages)
    return () => messages?.removeEventListener(SELECT_ALL_EVENT, selectMessages)
  }, [pane])

  // Whether focus is in the pane as this render begins, before the page is changed: once a grid
  // has gone, focus has gone from it without a word, and can no longer be asked where it was.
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
        <div key="results" className={'results-body' + (single ? ' is-single' : '')} {...panel}>
          {tab.results.length === 0 && (
            <div className="results-empty">
              {tab.status === 'running' ? 'Executing query…' : 'Press F5 to execute the query.'}
            </div>
          )}
          {tab.results.map((result, index) => (
            <div className="result-slot" key={result.key} style={single ? undefined : stackedSize(result.rowCount)}>
              <Grid
                viewKey={result.key}
                label={resultName(index, tab.results.length, tab.status === 'running')}
                columns={result.columns}
                rows={rowStore.get(result.key) ?? NO_ROWS}
                rowCount={result.rowCount}
                onView={view}
                onSave={save}
                onProblem={problem}
              />
              {result.truncated && <div className="result-cut-off">{cutOffNote(result)}</div>}
            </div>
          ))}
        </div>
      ) : (
        // In the Tab order, so that the keyboard can scroll through messages that do not fit.
        <div
          key="messages"
          className="messages-body"
          data-testid="messages"
          tabIndex={0}
          ref={messagesRef}
          onKeyDown={(event) => {
            const all = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && letterOf(event.nativeEvent) === 'a'
            if (all) selectMessages(event)
          }}
          {...panel}
        >
          {tab.messages.map((message, index) => (
            <Message message={message} onPlace={onPlace} key={index} />
          ))}
          {/* Not one of the messages, which are the engine's: the page has the time, for the status bar. */}
          {tab.elapsedMs !== null && tab.messages.length > 0 && tab.status !== 'running' && !tab.planOnly && (
            <div className="message-time">Total time: {timeTaken(tab.elapsedMs)}</div>
          )}
        </div>
      )}
      {viewed && <ValueViewer viewed={viewed} onClose={() => setViewed(null)} />}
    </div>
  )
}
