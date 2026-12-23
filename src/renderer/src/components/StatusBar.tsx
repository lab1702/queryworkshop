import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ScriptPlace } from '../../../shared/protocol'
import type { EngineInfo, Notice, QueryTab } from '../state/model'
import { cursorPlace, placeText, watchCursorPlace } from '../cursorPlace'
import { resultNumber } from '../resultNames'
import { clock, runSummary, timeTaken } from '../runSummary'
import { hasNotStopped, isBusy, isCancelling } from '../state/model'
import { usedResult, watchUsedGrids } from '../state/rows'
import { NoticeDetail } from './NoticeDetail'

interface Props {
  engine: EngineInfo
  tab: QueryTab
  /** Set where the window's database is known not to be attached. */
  databaseMissing?: boolean
  notice: Notice | null
  /** True while Tab moves out of the editor and does not indent. */
  tabMovesFocus: boolean
  /**
   * The database the query window is switching to while a run waits for that, which can take
   * seconds. Undefined when no run waits.
   */
  waitingFor?: string
  /** The database engine is to be restarted, to end a query that does not stop. */
  onRestartEngine?(): void
  /** Called when the panel with the whole of a message closes and what had the keyboard before has gone meanwhile. */
  onKeyboardLost?(): void
  /** The place of the cursor was clicked, to go to another line. */
  onGoToLine?(): void
  /** A line named in the whole of a message was chosen, to go to its place in the query window `tabId`, whose script was `script` then. */
  onPlace?(place: ScriptPlace, script: string, tabId: string): void
  /** The query that a message offers was asked for, to be put in a new query window. */
  onOpenQuery?(sql: string, files?: string[]): void
  /** Whether a query window is still there: a line of one that is closed can no longer be gone to. */
  isOpen?(tabId: string): boolean
}

function statusText(engine: EngineInfo, tab: QueryTab): string {
  // With the button beside it, whose name says what it does.
  if (hasNotStopped(tab)) return 'The query has not stopped yet, and may not. Restart Database Engine ends it.'
  if (isCancelling(tab)) return 'Cancelling query…'
  if (tab.exporting) return 'Running the query again to save its result as Parquet…'
  if (tab.stopped) return `The database engine ${tab.restarted ? 'was restarted' : 'stopped'}. See Messages.`
  switch (tab.status) {
    case 'running':
      return tab.planOnly ? 'Estimating plan…' : 'Executing query…'
    case 'ok':
      if (tab.nothing !== undefined) return tab.nothing
      if (tab.planOnly && tab.plans.length === 0) return 'No estimated plan: see Messages. No statement was executed.'
      if (tab.planOnly && tab.unplanned) return 'Estimated plan displayed, but not for every statement: see Messages.'
      if (tab.planOnly) return 'Estimated plan displayed. No statement was executed.'
      // The rows it gave may be what is showing, and it may have done something else than was meant.
      if (tab.messages.some(({ severity, text }) => severity === 'info' && text.startsWith('Hint:'))) return 'Query executed successfully, with a hint: see Messages.'
      // Asked for and not there: Messages says why, which nobody would look for without a word here.
      return tab.actualPlans && tab.plans.length === 0
        ? 'Query executed successfully, without an actual plan: see Messages.'
        : 'Query executed successfully.'
    case 'error':
      return tab.planOnly ? 'Estimated plan completed with errors. No statement was executed.' : 'Query completed with errors.'
    case 'cancelled':
      return 'Query was cancelled.'
    case 'idle':
      if (engine.state === 'connecting') return 'Connecting…'
      return engine.state === 'failed' ? 'Disconnected.' : 'Connected.'
  }
}

/** How far DuckDB is, which goes after what is said of a run: of one statement of several, with which that is. */
function progressText(tab: QueryTab): string {
  if (!tab.progress || !isBusy(tab) || isCancelling(tab)) return ''
  const { percent, line } = tab.progress
  return ` ${percent}%${line === undefined ? '' : ` of the statement at line ${line}`}`
}

const rowsWord = (count: number, cutOff: boolean): string => (count === 1 && !cutOff ? 'row' : 'rows')
const figure = (count: number, cutOff: boolean): string => `${count.toLocaleString('en-US')}${cutOff ? '+' : ''}`

/** What the bar says after a message that has a query to try. The panel it opens has a button for that, and not these words. */
const QUERY_OFFER = ' Click here for a query to try.'

/** Where the cursor is, drawn by itself as it moves. Not announced: a screen reader says each move itself. */
function CursorItem({ onGoToLine }: Pick<Props, 'onGoToLine'>) {
  const at = useSyncExternalStore(watchCursorPlace, cursorPlace, cursorPlace)
  if (!at) return null
  const [place, selection] = placeText(at)
  const title = `Line ${at.line}, column ${at.column}${selection}. Click to go to another line (Ctrl+G).`
  return (
    <span className="status-item is-place" title={title}>
      <button className="status-go" onMouseDown={(event) => event.preventDefault()} onClick={onGoToLine}>
        {place}
        <span className="status-selection">{selection}</span>
      </button>
    </span>
  )
}

/** The yellow SSMS-style bar under the query window. */
export function StatusBar({ engine, tab, databaseMissing, notice, tabMovesFocus, waitingFor, onRestartEngine, onKeyboardLost, onGoToLine, onPlace, onOpenQuery, isOpen }: Props) {
  // A save as Parquet runs its query again, and has a time of its own; the last run's is there again after it.
  const running = isBusy(tab)
  const startedAt = tab.status === 'running' ? tab.startedAt : tab.exportStartedAt
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [running, startedAt])

  const elapsed = running && startedAt != null ? Math.max(0, now - startedAt) : tab.elapsedMs
  // The clock counts the seconds, which most queries take less than one of: once a run has ended it says how long it took.
  const time = running || elapsed === null ? clock(elapsed ?? 0) : timeTaken(elapsed)
  const rows = tab.results.reduce((sum, result) => sum + result.rowCount, 0)
  // The count is then of the rows in the grids, and not of the rows the queries have.
  const cutOff = tab.results.some((result) => result.truncated)
  const full = tab.results.filter((result) => result.truncatedBy === 'memory').length
  const cutBy =
    full === 0 ? 'the row limit' : full < tab.results.filter((result) => result.truncated).length ? 'the row limit or the memory limit' : 'the memory limit for all results'
  const count = figure(rows, cutOff)
  const rowWord = rowsWord(rows, cutOff)
  // Of several results, the one whose grid was used last has its own count said too, which no grid shows.
  const usedIndexNow = (): number => tab.results.indexOf(usedResult(tab)!)
  const usedIndex = useSyncExternalStore(watchUsedGrids, usedIndexNow, usedIndexNow)
  const used = resultNumber(usedIndex, tab.results.length, false) && tab.results[usedIndex]
  const own = used && `Result ${usedIndex + 1}: ${figure(used.rowCount, used.truncated)} ${rowsWord(used.rowCount, used.truncated)}`
  const rowCount = own ? `${own}, ${count} in all` : `${count} ${rowWord}`
  // A run that waits is said for as long as it waits, over news that is only for a moment. A
  // problem, such as a switch before the last one failing, is said over it until the next action.
  const shown = notice?.error || waitingFor === undefined ? notice : null
  // All that is said can be read in the tooltip: the bar cuts off what it has no room for.
  const offered = shown && shown.text + (shown.query === undefined ? '' : QUERY_OFFER)
  const inFull = (first: string): string => (shown?.detail === undefined ? first : `${first}\n\n${shown.detail}`)
  const whole = offered === null ? undefined : inFull(offered)
  const text = shown
    ? offered!
    : waitingFor !== undefined
      ? `Waiting for this query window to switch to "${waitingFor}".`
      : statusText(engine, tab)
  // Seen and not announced: it changes too often.
  const progress = shown || waitingFor !== undefined ? '' : progressText(tab)

  // A run that has ended is told of all at once, with why it failed or how many rows it gave, which are elsewhere on
  // the page: a screen reader would otherwise say no more than that it ended.
  const summary = shown || waitingFor !== undefined || running ? null : runSummary(tab, text)
  // Only once: when other news has been said since and goes away, an old error read out again would sound like a new one.
  const run = `${tab.id} ${tab.runId}`
  const said = useRef<{ run: string; summary: string; replaced: boolean } | null>(null)
  const again = said.current?.replaced && said.current.run === run && said.current.summary === summary
  const announced = summary === null ? text : again ? '' : summary
  useLayoutEffect(() => {
    const last = said.current
    if (summary === null) said.current = last?.run === run ? { ...last, replaced: true } : null
    else if (!again) said.current = { run, summary, replaced: false }
  })

  // Kept as it was when it was opened: a message that comes meanwhile must not take it from under the reader.
  const [read, setRead] = useState<{ text: string; at: { left: number; bottom: number } } & Pick<Notice, 'places' | 'query' | 'queryOf'> | null>(null)
  const barRef = useRef<HTMLDivElement>(null)

  // The colour of a run that is over is only for what is said of that run: other news on the red of one that failed would
  // read as a failure itself. One under way keeps its colour, as its time does, or nothing would show that it goes on.
  const colour = notice?.error ? 'error' : running ? 'running' : shown || waitingFor !== undefined ? 'news' : tab.status

  return (
    <div className={`status-bar status-${colour}`} ref={barRef}>
      {/* Only this is a live region: the clock and row count change too often to announce. */}
      <span className="status-announced" role="status">
        {announced}
      </span>
      {/* The bar may have room for only a few words of it, so all of it is in the tooltip. */}
      <span className="status-text" title={whole ?? text + progress}>
        {whole !== undefined && whole !== text ? (
          <button
            className="status-more"
            aria-haspopup="dialog"
            // The keyboard stays where it is, and goes back there: only one who came here with Tab has it here.
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              const { left } = event.currentTarget.getBoundingClientRect()
              const { top } = barRef.current!.getBoundingClientRect()
              const at = { left, bottom: Math.max(0, window.innerHeight - top) + 2 }
              setRead({ text: inFull(shown!.text), at, places: shown!.places, query: shown!.query, queryOf: shown!.queryOf })
            }}
          >
            {text}
          </button>
        ) : (
          text + progress
        )}
      </span>
      {read && (
        <NoticeDetail
          text={read.text}
          at={read.at}
          places={read.places && isOpen?.(read.places.tabId) ? read.places.at : undefined}
          onPlace={onPlace && ((place) => onPlace(place, read.places!.script, read.places!.tabId))}
          onOpenQuery={onOpenQuery && read.query !== undefined ? () => onOpenQuery(read.query!, read.queryOf) : undefined}
          onClose={() => setRead(null)}
          onKeyboardLost={onKeyboardLost}
        />
      )}
      {/* Whatever else the bar has to say: nothing else ends such a query. */}
      {hasNotStopped(tab) && (
        <span className="status-item is-restart" title="Restart the database engine, which ends the query. What is lost is asked about first.">
          <button className="status-go" onMouseDown={(event) => event.preventDefault()} onClick={onRestartEngine}>
            Restart Database Engine…
          </button>
        </span>
      )}
      {/* The items below give way to what is said where the bar is narrow, so each has all of itself in its tooltip. */}
      {/* Said for as long as it is so: the last run may have been long ago, and nothing else shows it. */}
      {tab.transaction && (
        <span
          className={'status-item is-transaction' + (tab.transactionFailed ? ' is-failed' : '')}
          title={
            tab.transactionFailed
              ? "Failed transaction: DuckDB has aborted this query window's transaction. Its changes are lost; run ROLLBACK to go on."
              : 'Open transaction: this query window has a transaction open. COMMIT keeps what was done in it, ROLLBACK undoes it.'
          }
        >
          <span className="status-shortened">{tab.transactionFailed ? 'Failed transaction' : 'Open transaction'}</span>
        </span>
      )}
      {/* Said for as long as it is so, whatever else the bar has to say meanwhile. */}
      {tabMovesFocus && (
        <span
          className="status-item is-tab-focus"
          title="Tab moves focus: Tab moves out of the editor to the rest of the window. Ctrl+Shift+M makes it indent again."
        >
          Tab moves focus
        </span>
      )}
      <CursorItem onGoToLine={onGoToLine} />
      {/* Its schema too where that is not main, as after USE: there a table of main is not found by its name alone. */}
      <span
        className="status-item is-database"
        title={`Current database of this query window: ${tab.database}${tab.schema === undefined ? '' : `, in its schema ${tab.schema}`}`}
      >
        {tab.schema === undefined ? tab.database : `${tab.database}.${tab.schema}`}
        {databaseMissing && ' (not available)'}
      </span>
      {engine.version ? (
        <span className="status-item is-version" title={`DuckDB ${engine.version}`}>
          <span className="status-shortened">DuckDB </span>
          {engine.version}
        </span>
      ) : (
        <span className="status-item is-version" title="DuckDB: not connected">
          —
        </span>
      )}
      <span
        className="status-item is-clock"
        title={`Time taken: ${time}${elapsed !== null && !time.endsWith(' ms') ? ` (${elapsed.toLocaleString('en-US')} ms)` : ''}`}
      >
        {time}
      </span>
      {!tab.planOnly && (
        <span
          className={'status-item is-rows' + (cutOff ? ' is-cut-off' : '')}
          title={
            cutOff
              ? `${rowCount} (cut off): a result was cut off at ${cutBy}, so there are more rows than are shown.`
              : rowCount
          }
        >
          {own && <span className="status-own">{own}, </span>}
          {count}
          {/* Where the bar is narrowest the number, and the + that says there are more, is all that is shown. */}
          {own && <span className="status-own"> in all</span>}
          <span className={'status-shortest' + (own ? ' status-alone' : '')}> {rowWord}</span>
          {cutOff && <span className="status-shortened"> (cut off)</span>}
        </span>
      )}
    </div>
  )
}
