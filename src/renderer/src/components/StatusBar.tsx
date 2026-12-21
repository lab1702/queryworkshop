import { useEffect, useState } from 'react'
import type { EngineInfo, Notice, QueryTab } from '../state'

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
      return tab.planOnly ? 'Estimated plan displayed. No statement was executed.' : 'Query executed successfully.'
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
export function StatusBar({ engine, tab, notice, tabMovesFocus, waitingFor }: Props) {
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

  return (
    <div className={`status-bar status-${notice?.error ? 'error' : tab.status}`}>
      {/* Only the state is a live region: the clock and row count change too often to announce. */}
      <span className="status-text" role="status" title={whole}>
        {text}
      </span>
      <span className="status-spacer" />
      {/* Said for as long as it is so, whatever else the bar has to say meanwhile. */}
      {tabMovesFocus && (
        <span
          className="status-item"
          title="Tab moves out of the editor to the rest of the window. Ctrl+Shift+M makes it indent again."
        >
          Tab moves focus
        </span>
      )}
      <span className="status-item" title="Current database of this query window">
        {tab.database}
      </span>
      <span className="status-item">{engine.version ? `DuckDB ${engine.version}` : '—'}</span>
      <span className="status-item" title={elapsed !== null ? `${elapsed.toLocaleString('en-US')} ms` : undefined}>
        {clock(elapsed ?? 0)}
      </span>
      {!tab.planOnly && (
        <span
          className={'status-item' + (cutOff ? ' is-cut-off' : '')}
          title={cutOff ? 'A result was cut off at the row limit, so there are more rows than are shown.' : undefined}
        >
          {rows.toLocaleString('en-US')}
          {cutOff ? '+' : ''} {rows === 1 && !cutOff ? 'row' : 'rows'}
          {cutOff ? ' (cut off)' : ''}
        </span>
      )}
    </div>
  )
}
