import { useEffect, useRef, useState } from 'react'
import type { EngineInfo, Notice, QueryTab } from '../state/model'
import { NoticeDetail } from './NoticeDetail'

interface Props {
  engine: EngineInfo
  tab: QueryTab
  notice: Notice | null
  /** True while Tab moves out of the editor and does not indent. */
  tabMovesFocus: boolean
  /**
   * The database the query window is switching to while a run waits for that, which can take
   * seconds. Undefined when no run waits.
   */
  waitingFor?: string
  /** Called when the panel with the whole of a message closes and what had the keyboard before has gone meanwhile. */
  onKeyboardLost?(): void
}

function clock(ms: number): string {
  const total = Math.floor(ms / 1000)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`
}

function statusText(engine: EngineInfo, tab: QueryTab): string {
  if (tab.exporting) return 'Running the query again to save its result as Parquet…'
  switch (tab.status) {
    case 'running':
      return tab.planOnly ? 'Estimating plan…' : 'Executing query…'
    case 'ok':
      if (tab.planOnly) return 'Estimated plan displayed. No statement was executed.'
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

/** The yellow SSMS-style bar under the query window. */
export function StatusBar({ engine, tab, notice, tabMovesFocus, waitingFor, onKeyboardLost }: Props) {
  const running = tab.status === 'running'
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [running])

  const elapsed = running && tab.startedAt !== null ? Math.max(0, now - tab.startedAt) : tab.elapsedMs
  const rows = tab.results.reduce((sum, result) => sum + result.rowCount, 0)
  // The count is then of the rows in the grids, and not of the rows the queries have.
  const cutOff = tab.results.some((result) => result.truncated)
  const count = `${rows.toLocaleString('en-US')}${cutOff ? '+' : ''}`
  const rowWord = rows === 1 && !cutOff ? 'row' : 'rows'
  const rowCount = `${count} ${rowWord}`
  // A run that waits is said for as long as it waits, over news that is only for a moment. A
  // problem, such as a switch before the last one failing, is said over it until the next action.
  const shown = notice?.error || waitingFor === undefined ? notice : null
  // All that is said can be read in the tooltip: the bar cuts off what it has no room for.
  const whole = shown?.detail === undefined ? shown?.text : `${shown.text}\n\n${shown.detail}`
  const text = shown
    ? shown.text
    : waitingFor !== undefined
      ? `Waiting for this query window to switch to "${waitingFor}".`
      : statusText(engine, tab)

  // Kept as it was when it was opened: a message that comes meanwhile must not take it from under the reader.
  const [read, setRead] = useState<{ text: string; at: { left: number; bottom: number } } | null>(null)
  const barRef = useRef<HTMLDivElement>(null)

  return (
    <div className={`status-bar status-${notice?.error ? 'error' : tab.status}`} ref={barRef}>
      {/* Only the state is a live region: the clock and row count change too often to announce. The bar may have room
          for only a few words of it, so all of it is in the tooltip. */}
      <span className="status-text" role="status" title={whole ?? text}>
        {whole !== undefined && whole !== text ? (
          <button
            className="status-more"
            aria-haspopup="dialog"
            // The keyboard stays where it is, and goes back there: only one who came here with Tab has it here.
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              const { left } = event.currentTarget.getBoundingClientRect()
              const { top } = barRef.current!.getBoundingClientRect()
              setRead({ text: whole, at: { left, bottom: Math.max(0, window.innerHeight - top) + 2 } })
            }}
          >
            {text}
          </button>
        ) : (
          text
        )}
      </span>
      {read && (
        <NoticeDetail
          text={read.text}
          at={read.at}
          onClose={() => {
            setRead(null)
            // The browser gives the keyboard back to what had it, if that is still there.
            const held = document.activeElement
            if (!held || held === document.body || held.closest('.notice-detail')) onKeyboardLost?.()
          }}
        />
      )}
      {/* The items below give way to what is said where the bar is narrow, so each has all of itself in its tooltip. */}
      {/* Said for as long as it is so: the last run may have been long ago, and nothing else shows it. */}
      {tab.transaction && (
        <span
          className="status-item is-transaction"
          title="Open transaction: this query window has a transaction open. COMMIT keeps what was done in it, ROLLBACK undoes it."
        >
          <span className="status-shortened">Open transaction</span>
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
      <span className="status-item is-database" title={`Current database of this query window: ${tab.database}`}>
        {tab.database}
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
        title={`Time taken: ${clock(elapsed ?? 0)}${elapsed !== null ? ` (${elapsed.toLocaleString('en-US')} ms)` : ''}`}
      >
        {clock(elapsed ?? 0)}
      </span>
      {!tab.planOnly && (
        <span
          className={'status-item is-rows' + (cutOff ? ' is-cut-off' : '')}
          title={
            cutOff
              ? `${rowCount} (cut off): a result was cut off at the row limit, so there are more rows than are shown.`
              : rowCount
          }
        >
          {count}
          {/* Where the bar is narrowest the number, and the + that says there are more, is all that is shown. */}
          <span className="status-shortest"> {rowWord}</span>
          {cutOff && <span className="status-shortened"> (cut off)</span>}
        </span>
      )}
    </div>
  )
}
