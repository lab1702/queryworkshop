/** How a run that is over went, in few words: how long it took, and what a screen reader is told of it. */
import { plural } from '../../shared/text'
import type { QueryTab } from './state/model'

/** The most of an error that is read out; the Messages tab has all of it. */
const READ_OUT = 200

/** A time as hh:mm:ss. */
export function clock(ms: number): string {
  const total = Math.floor(ms / 1000)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`
}

/** How long a run took: "28 ms", "1.96 s" or, from a minute on, "00:01:05". */
export function timeTaken(ms: number): string {
  if (ms < 1000) return `${ms} ms`
  // Rounded down, as the clock is, or it would say 60.00 s.
  return ms < 60_000 ? `${(Math.floor(ms / 10) / 100).toFixed(2)} s` : clock(ms)
}

/**
 * The first line of an error that says what it is, which is not the one that only names the statement it is of. The
 * "LINE 3" comes last in an error, and is left for whoever goes there.
 */
function errorLine(text: string): string {
  const [first, second] = text.split('\n')
  const line = second !== undefined && /^(?:(?:Statement|Batch) starting at line \d+:$|No plan for: )/.test(first) ? second : first
  return line.length > READ_OUT ? `${line.slice(0, READ_OUT)}…` : line
}

/** What is announced once a run is over: `state`, which is how it ended, with its first error or the rows it gave. */
export function runSummary(tab: Pick<QueryTab, 'status' | 'messages' | 'results'>, state: string): string {
  if (tab.status !== 'ok' && tab.status !== 'error' && tab.status !== 'cancelled') return state
  const error = tab.status === 'error' ? tab.messages.find(({ severity }) => severity === 'error') : undefined
  if (error) return `${state} ${errorLine(error.text)}`
  if (tab.results.length === 0) return state
  const rows = tab.results.reduce((sum, { rowCount }) => sum + rowCount, 0)
  const cutOff = tab.results.some(({ truncated }) => truncated)
  return `${state} ${plural(rows, 'row')}${cutOff ? ', cut off' : ''}.`
}
