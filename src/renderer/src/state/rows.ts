import type { CellValue, EngineEvent } from '../../../shared/protocol'
import type { LineSpan } from '../lineSpans'
import type { QueryTab } from './model'

/**
 * Result rows live outside React state: they arrive in large chunks and are
 * appended in place, while the state only tracks how many there are.
 */
export const rowStore = new Map<string, CellValue[][]>()

/** About how much memory the rows of each result take, by its key, as the engine said of them. */
const sizes = new Map<string, number>()

/** The same for each query window that has any, for an engine that did not send them itself: see `resultsHeld`. */
export function heldSizes(tabs: Pick<QueryTab, 'id' | 'results'>[]): { [tabId: string]: number } {
  const held = tabs.map(({ id, results }) => [id, results.reduce((sum, { key }) => sum + (sizes.get(key) ?? 0), 0)] as const)
  return Object.fromEntries(held.filter(([, size]) => size > 0))
}

export interface GridView {
  scrollTop: number
  scrollLeft: number
  /** Column widths the user set, by dragging or with a key, by column index. */
  resized: Record<number, number>
  /** The widths Fit Column gave, by column index. Unlike one set by hand such a column still grows: it is to show every value. */
  fitted?: Record<number, number>
  /** The widths the grid gave its columns itself, which only grow, and how many of the rows it has looked at for them. */
  auto?: { widths: number[]; measured: number }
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
  /**
   * The other rows, or with `allRows` the other columns, picked with Ctrl+click besides those from `anchor` to `focus`,
   * which are then whole too. Rows left of everything after one was taken away have Infinity as their last: like
   * everything, they reach the last row, however many arrive.
   */
  also?: LineSpan[]
}

const selectionWatchers = new Set<() => void>()

/** Keeps what is selected in a grid, and tells those who watch the selections. */
export function keepSelection(view: GridView, selection: GridSelection | null): void {
  view.selection = selection
  for (const told of selectionWatchers) told()
}

/** Calls `told` whenever the selection of a grid changes, until what is given back is called. */
export function watchSelections(told: () => void): () => void {
  selectionWatchers.add(told)
  return () => selectionWatchers.delete(told)
}

/**
 * The place in its run of the result whose grid was used last, by query window: the one File > Save Results As saves.
 * By the place, so that a script that is run again goes on with the same of its results.
 */
const usedGrids = new Map<string, number>()
const gridWatchers = new Set<() => void>()

/** The result of a query window whose grid was used last, if the last run brought one to its place. */
export function usedResult(tab: Pick<QueryTab, 'id' | 'results'>): QueryTab['results'][number] | undefined {
  const place = usedGrids.get(tab.id)
  return tab.results.find(({ resultId }) => resultId === place)
}

/** Whether a grid of a query window has been used, also when the run going on has yet to bring a result to its place. */
export const hasUsedGrid = (tabId: string): boolean => usedGrids.has(tabId)

/** Keeps which grid of a query window is used, and tells those who watch that. */
export function keepUsedGrid(tabId: string, resultId: number): void {
  if (usedGrids.get(tabId) === resultId) return
  usedGrids.set(tabId, resultId)
  for (const told of gridWatchers) told()
}

/** Calls `told` whenever another grid is used, until what is given back is called. */
export function watchUsedGrids(told: () => void): () => void {
  gridWatchers.add(told)
  return () => gridWatchers.delete(told)
}

/** Scroll position and column widths per result, so a grid comes back as it was left. */
export const gridViews = new Map<string, GridView>()

export function resultKey(runId: string, resultId: number): string {
  return `${runId}:${resultId}`
}

/**
 * The widths the user set, or had fitted, in the results of each query window, by the window and the place of the result in its run,
 * with the names of the columns they are for: a query that is edited and run again keeps them. A run that brings no
 * result to a place, as one with an error, leaves what is kept for it.
 */
const handWidths = new Map<string, Map<number, { names: string } & Pick<GridView, 'resized' | 'fitted'>>>()

/** The names of the columns, in their order, as one text to compare. */
const namesOf = (columns: { name: string }[]): string => JSON.stringify(columns.map(({ name }) => name))

/** Keeps the widths set by hand and by Fit Column in the results of a window, as they are about to go. */
function keepWidths(tab: QueryTab): void {
  for (const { key, resultId, columns } of tab.results) {
    const { resized = {}, fitted = {} } = gridViews.get(key) ?? {}
    const places = handWidths.get(tab.id) ?? new Map()
    if (Object.keys(resized).length + Object.keys(fitted).length > 0) {
      handWidths.set(tab.id, places.set(resultId, { names: namesOf(columns), resized, fitted }))
    } else places.delete(resultId)
  }
}

/** Forgets the widths, and which grid was used, of a query window that is closing. */
export function forgetWidths(tabId: string): void {
  handWidths.delete(tabId)
  usedGrids.delete(tabId)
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
  keepWidths(tab)
  for (const result of tab.results) {
    rowStore.delete(result.key)
    sizes.delete(result.key)
    gridViews.delete(result.key)
  }
  if (tab.runId === null) return
  // By the run and not only by the results listed: a result that has just started
  // may have rows here before the state that lists it has been drawn.
  const ofRun = resultKey(tab.runId, 0).slice(0, -1)
  for (const key of [...rowStore.keys()]) {
    if (!key.startsWith(ofRun)) continue
    rowStore.delete(key)
    sizes.delete(key)
  }
  for (const key of [...gridViews.keys()]) {
    if (key.startsWith(ofRun)) gridViews.delete(key)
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
  if ((event.type !== 'rows' && event.type !== 'resultStart') || droppedRuns.has(event.runId)) return
  const tab = tabs.find((t) => t.id === event.tabId)
  if (!tab || tab.runId !== event.runId) return
  const key = resultKey(event.runId, event.resultId)
  if (event.type === 'resultStart') {
    // Before its grid is drawn: it starts with the widths set in the result that was in its place.
    const kept = handWidths.get(tab.id)?.get(event.resultId)
    if (kept && kept.names === namesOf(event.columns)) {
      gridViews.set(key, { scrollTop: 0, scrollLeft: 0, resized: kept.resized, fitted: kept.fitted, selection: null })
    }
    return
  }
  let rows = rowStore.get(key)
  if (!rows) rowStore.set(key, (rows = []))
  for (const row of event.rows) rows.push(row)
  sizes.set(key, (sizes.get(key) ?? 0) + (event.size ?? 0))
}
