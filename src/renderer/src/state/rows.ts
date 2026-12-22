import type { CellValue, EngineEvent } from '../../../shared/protocol'
import type { QueryTab } from './model'

/**
 * Result rows live outside React state: they arrive in large chunks and are
 * appended in place, while the state only tracks how many there are.
 */
export const rowStore = new Map<string, CellValue[][]>()

export interface GridView {
  scrollTop: number
  scrollLeft: number
  /** Column widths the user set by dragging, by column index. */
  resized: Record<number, number>
  /** The selected block of cells: where the selection started and where it reaches. */
  selection: GridSelection | null
}

export interface GridCell {
  row: number
  column: number
}

export interface GridSelection {
  anchor: GridCell
  focus: GridCell
  /**
   * Where the keyboard is, when that is not where the selection reaches: the first cell of
   * a whole column, a whole row or everything, which reach to the far end.
   */
  active?: GridCell
  /** Set for whole columns and Select All: the selection reaches the last row, however many arrive. */
  allRows?: boolean
}

/** The result whose grid was used last, which is the one File > Save Results As saves. */
export const activeGrid = { key: '' }

/** Scroll position and column widths per result, so a grid comes back as it was left. */
export const gridViews = new Map<string, GridView>()

export function resultKey(runId: string, resultId: number): string {
  return `${runId}:${resultId}`
}

/**
 * Runs whose rows were dropped while more could still arrive. The page hears of
 * rows before it has drawn the state they belong to, so the state it has may
 * still show the run as wanted; this is what says it is not.
 */
const droppedRuns = new Set<string>()

/**
 * Lets go of the rows of a tab's results: the tab is closing, or running
 * something else. Rows of its run that arrive after this are not kept.
 */
export function dropRows(tab: QueryTab): void {
  for (const result of tab.results) {
    rowStore.delete(result.key)
    gridViews.delete(result.key)
  }
  if (tab.runId === null) return
  // By the run and not only by the results listed: a result that has just started
  // may have rows here before the state that lists it has been drawn.
  const ofRun = resultKey(tab.runId, 0).slice(0, -1)
  for (const key of [...rowStore.keys()]) {
    if (key.startsWith(ofRun)) rowStore.delete(key)
  }
  if (tab.status === 'running') droppedRuns.add(tab.runId)
}

/**
 * Puts the rows the engine sent where the grid finds them, and forgets a run
 * that has ended. `tabs` are the tabs as last drawn, which can be behind what
 * has been asked for since: rows of a run that was dropped are not kept even
 * if its tab is still there.
 */
export function keepRows(tabs: QueryTab[], event: EngineEvent): void {
  // Nothing of a run comes after its end.
  if (event.type === 'runEnd') droppedRuns.delete(event.runId)
  if (event.type !== 'rows' || droppedRuns.has(event.runId)) return
  const tab = tabs.find((t) => t.id === event.tabId)
  if (!tab || tab.runId !== event.runId) return
  const key = resultKey(event.runId, event.resultId)
  let rows = rowStore.get(key)
  if (!rows) rowStore.set(key, (rows = []))
  for (const row of event.rows) rows.push(row)
}
