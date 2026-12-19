import { useCallback, useRef, useState } from 'react'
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
}

/** The Results / Messages / Execution Plan tabs under the editor. */
export function ResultsPane({ tab, onPane, onSave }: Props) {
  const single = tab.results.length === 1
  // The plan tab is only there when the last run made plans.
  const hasPlans = tab.plans.length > 0
  const pane: ResultPane = tab.pane === 'plan' && !hasPlans ? 'results' : tab.pane
  const [viewed, setViewed] = useState<ViewedValue | null>(null)

  // The grids are memoised, so what they call must stay the same from one render to the next.
  const latest = useRef({ tab, onSave })
  latest.current = { tab, onSave }
  const view = useCallback((key: string, { row, column }: GridCell) => {
    const result = latest.current.tab.results.find((candidate) => candidate.key === key)
    const value = rowStore.get(key)?.[row]?.[column]
    if (result && value !== undefined) setViewed({ column: result.columns[column], row, value })
  }, [])
  const save = useCallback((key: string) => {
    const result = latest.current.tab.results.find((candidate) => candidate.key === key)
    if (result) latest.current.onSave(result)
  }, [])
  return (
    <div className="results-pane">
      <div className="pane-tabs" role="tablist">
        <button
          role="tab"
          aria-selected={pane === 'results'}
          className={'pane-tab' + (pane === 'results' ? ' is-active' : '')}
          onClick={() => onPane('results')}
        >
          Results
        </button>
        <button
          role="tab"
          aria-selected={pane === 'messages'}
          className={'pane-tab' + (pane === 'messages' ? ' is-active' : '')}
          onClick={() => onPane('messages')}
        >
          Messages
        </button>
        {hasPlans && (
          <button
            role="tab"
            aria-selected={pane === 'plan'}
            className={'pane-tab' + (pane === 'plan' ? ' is-active' : '')}
            onClick={() => onPane('plan')}
          >
            Execution Plan
          </button>
        )}
      </div>

      {pane === 'plan' ? (
        <PlanView plans={tab.plans} />
      ) : pane === 'results' ? (
        <div className={'results-body' + (single ? ' is-single' : '')}>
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
              />
            </div>
          ))}
        </div>
      ) : (
        <div className="messages-body" data-testid="messages">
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
