/** Runs scripts in an engine session, and picks out of what it answers what a test looks at. */
import type { EngineSession } from '../../src/engine/session'
import type { CellValue, ColumnInfo, RunEvent } from '../../src/shared/protocol'

let runCounter = 0

/** Runs `sql` as a query window does, and gives everything the session told of it. */
export async function runIn(session: EngineSession, sql: string, tabId = 'tab', plan?: 'estimated'): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql, plan }, (event) => events.push(event))
  return events
}

/** The rows of every result. */
export const rows = (events: RunEvent[]): CellValue[][] =>
  events.flatMap((event) => (event.type === 'rows' ? event.rows : []))

/** The columns of the first result. */
export const columns = (events: RunEvent[]): ColumnInfo[] => {
  const start = events.find((event) => event.type === 'resultStart')
  return start && start.type === 'resultStart' ? start.columns : []
}

/** The text of every message. */
export const texts = (events: RunEvent[]): string[] =>
  events.flatMap((event) => (event.type === 'message' ? [event.text] : []))

/** How the run ended. */
export const end = (events: RunEvent[]): Extract<RunEvent, { type: 'runEnd' }> =>
  events.at(-1) as Extract<RunEvent, { type: 'runEnd' }>
