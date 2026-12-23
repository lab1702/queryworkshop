/** Sending the rows of a result to the window as they come. */
import { ResultReturnType } from '@duckdb/node-api'
import type { DuckDBResult } from '@duckdb/node-api'
import type { CellValue, ColumnInfo, ResultSource } from '../shared/protocol'
import { MEMORY_FULL, MEMORY_ROOM, ONLY_ROWS_SHOWN } from '../shared/results'
import { plural } from '../shared/text'
import { cellConverter } from './cells'
import { NUMERIC_TYPES, numberShape, typeLabel } from './columnTypes'
import type { ResultMemory } from './resultMemory'
import type { ActiveRun, ScriptRun } from './runs'
import { hasInstant } from './zonedCells'
import type { ZonedCells } from './zonedCells'

/** How the sending of one result ended: whole, cut off at a limit, or left where a cancel found it. */
export type ResultOutcome = 'whole' | 'cutOff' | 'left'

/** What is known of a result beside its rows. */
export interface ResultFacts {
  source?: ResultSource
  /** The time zone of the connection, for a result with a TIMESTAMPTZ in it. */
  zone: string | null
  /** Whether it has rows to show, and not only a count. */
  query: boolean
  /** Whether the statement changes data, and has done so by now. */
  changing: boolean
  /** Set for a plan of an EXPLAIN that is given as a message too: takes its rows. */
  explained?: (rows: CellValue[][]) => void
}

/** What is kept of a result: so many rows, and as much as `memory` has room for. */
export interface ResultLimits {
  rows: number
  memory: ResultMemory
}

/** Sends one result, or as much of it as the limits allow, and resolves to how that ended. */
export async function sendResult(
  result: DuckDBResult,
  script: ScriptRun,
  { source, zone, query, changing, explained }: ResultFacts,
  zonedCells: ZonedCells,
  limits: ResultLimits
): Promise<ResultOutcome> {
  const { request: { tabId, runId }, run, emit, info, place, nextResultId: resultId } = script
  const scope = { tabId, runId }
  if (!query) {
    if (result.returnType === ResultReturnType.CHANGED_ROWS) info(`(${plural(result.rowsChanged, 'row')} affected)`, place)
    return 'whole'
  }

  const names = result.columnNames()
  const types = result.columnTypes()
  const columns: ColumnInfo[] = names.map((name, i) => ({
    name,
    // A named type such as JSON says VARCHAR of itself, also inside another; its name is what the user wrote.
    type: typeLabel(types[i]),
    align: NUMERIC_TYPES.has(types[i].typeId) ? 'right' : 'left',
    numbers: numberShape(types[i])
  }))
  emit({ ...scope, type: 'resultStart', resultId, columns, source, ...(explained ? { explained: true } : {}) })
  const instants = types.map(hasInstant)
  const zoned = instants.includes(true)

  let rowCount = 0
  let truncated = false
  // Whether that was for want of memory, and not at the row limit.
  let full = false
  // Whether DuckDB had no more rows to give. Not so after a cancel or an error part of the way.
  let complete = false
  // Set where a cancel stopped the rows of a change that it could no longer stop.
  let left = false
  try {
    while (!truncated) {
      if (run.cancelled) {
        // There may have been more rows. For a query that is all a cancel can have stopped, and it did.
        // A statement that changes data has made its whole change before it hands over the first row
        // of it, and closing its result commits that: the statement was not stopped, and the script
        // is only if more of it was still to run. Called cancelled, the change might be made twice.
        if (changing) left = true
        else run.stopped = true
        break
      }
      const chunk = await result.fetchChunk()
      if (!chunk || chunk.rowCount === 0) {
        complete = true
        break
      }
      // Without a zone to go by they are written in UTC, which says so of itself.
      let rows = zoned ? await zonedCells.rows(chunk, types, instants, zone ?? 'UTC') : (chunk.convertRows(cellConverter) as CellValue[][])
      const room = limits.rows - rowCount
      if (rows.length > room) {
        rows = rows.slice(0, room)
        truncated = true
      }
      const { count, size } = limits.memory.take(tabId, rows)
      if (count < rows.length) {
        rows = rows.slice(0, count)
        truncated = true
        full = true
      }
      if (rows.length > 0) {
        rowCount += rows.length
        explained?.(rows)
        emit({ ...scope, type: 'rows', resultId, rows, size })
      }
    }
  } finally {
    const partial = !complete && !truncated
    emit({ ...scope, type: 'resultEnd', resultId, rowCount, truncated, ...(full ? { truncatedBy: 'memory' } : {}), ...(partial ? { partial } : {}) })
  }
  script.outOfMemory = full
  if (left) return 'left'
  if (run.stopped) return 'whole'
  info(
    truncated
      ? `(first ${plural(rowCount, 'row')} shown; the result was cut off ${full ? `at the memory limit, as ${MEMORY_FULL}. ${changing ? ONLY_ROWS_SHOWN : MEMORY_ROOM}` : 'at the row limit'})`
      : `(${plural(rowCount, 'row')})`,
    place
  )
  return truncated ? 'cutOff' : 'whole'
}

/**
 * Reads the rows a statement still has to give after its result was cut off, and keeps none,
 * where it must run to its end: see `droppable`. Left to closing the result, that would be done on this
 * thread, where nothing else, a cancel least of all, can happen meanwhile. Resolves to how the result ended:
 * a cancel ends this as it ends `sendResult`.
 */
export async function readRest(result: DuckDBResult, run: ActiveRun, changing: boolean): Promise<ResultOutcome> {
  for (;;) {
    if (run.cancelled) {
      if (changing) return 'left'
      run.stopped = true
      return 'whole'
    }
    // One that is not streamed, as that of an EXECUTE or an INSERT ... RETURNING is not, has run to its end.
    if (!result.isStreaming) return 'cutOff'
    const chunk = await result.fetchChunk()
    if (!chunk || chunk.rowCount === 0) return 'cutOff'
  }
}
