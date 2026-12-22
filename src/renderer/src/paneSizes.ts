/**
 * The sizes the user has given Object Explorer and the results pane, kept from one launch to the next.
 *
 * What is kept is what the user chose, and not what is shown: a window too small for a size shows less of it,
 * and a larger one has it back. Until the user has sized the results there is no height to keep, as a good one
 * goes by the window: see `startingResultsHeight`.
 */
import { MIN_EXPLORER_WIDTH, MIN_RESULTS_HEIGHT } from './splitter'

export interface PaneSizes {
  explorerWidth: number
  /** Null until the user has sized the results. */
  resultsHeight: number | null
}

const PANE_SIZES_KEY = 'queryworkshop.paneSizes'

const START: PaneSizes = { explorerWidth: 260, resultsHeight: null }

/** The part of the query window column the results take to start with, a little less than the editor. */
const RESULTS_SHARE = 0.45

/** How high the results are in a column `documentHeight` high until the user sizes them. */
export function startingResultsHeight(documentHeight: number): number {
  return Math.max(MIN_RESULTS_HEIGHT, Math.round(documentHeight * RESULTS_SHARE))
}

/** The sizes kept, each on its own: one that is not there, or is no size, is as for a first launch. */
export function loadPaneSizes(): PaneSizes {
  try {
    const saved = JSON.parse(localStorage.getItem(PANE_SIZES_KEY) ?? 'null') as { [Size in keyof PaneSizes]?: unknown } | null
    const size = <Otherwise>(value: unknown, min: number, otherwise: Otherwise): number | Otherwise =>
      typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.max(min, value) : otherwise
    return {
      explorerWidth: size(saved?.explorerWidth, MIN_EXPLORER_WIDTH, START.explorerWidth),
      resultsHeight: size(saved?.resultsHeight, MIN_RESULTS_HEIGHT, START.resultsHeight)
    }
  } catch {
    return START
  }
}

export function savePaneSizes(sizes: PaneSizes): void {
  try {
    localStorage.setItem(PANE_SIZES_KEY, JSON.stringify(sizes))
  } catch {
    // Not kept for the next launch; the panes are still right for this one.
  }
}
