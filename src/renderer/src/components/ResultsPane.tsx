import type { QueryTab } from '../state'
import { rowStore } from '../state'
import { Grid, naturalGridHeight } from './Grid'

const STACKED_GRID_MAX_HEIGHT = 260
const NO_ROWS: never[] = []

interface Props {
  tab: QueryTab
  onPane(pane: 'results' | 'messages'): void
}

/** The Results / Messages tabs under the editor. */
export function ResultsPane({ tab, onPane }: Props) {
  const single = tab.results.length === 1
  return (
    <div className="results-pane">
      <div className="pane-tabs" role="tablist">
        <button
          role="tab"
          aria-selected={tab.pane === 'results'}
          className={'pane-tab' + (tab.pane === 'results' ? ' is-active' : '')}
          onClick={() => onPane('results')}
        >
          Results
        </button>
        <button
          role="tab"
          aria-selected={tab.pane === 'messages'}
          className={'pane-tab' + (tab.pane === 'messages' ? ' is-active' : '')}
          onClick={() => onPane('messages')}
        >
          Messages
        </button>
      </div>

      {tab.pane === 'results' ? (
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
              <Grid viewKey={result.key} columns={result.columns} rows={rowStore.get(result.key) ?? NO_ROWS} rowCount={result.rowCount} />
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
    </div>
  )
}
