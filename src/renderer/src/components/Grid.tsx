import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  ClipboardEvent as ReactClipboardEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent
} from 'react'
import type { CellValue, ColumnInfo, NumberShape } from '../../../shared/protocol'
import { cellText, clipboardText } from '../../../shared/results'
import type { CellRange } from '../../../shared/results'
import { MAX_AUTO_WIDTH, MAX_FIT_WIDTH, MIN_AUTO_WIDTH, fittingWidth, gridCharacterWidths } from '../columnFit'
import { FIND_EVENT, GO_TO_CELL_EVENT, SELECT_ALL_EVENT, asksForMenu, keyHint, letterOf } from '../keys'
import { mergedSpans, toggledLine } from '../lineSpans'
import type { LineSpan } from '../lineSpans'
import { matchIn, onOneLine } from '../foundText'
import { isMac } from '../platform'
import { gridViews, keepSelection } from '../state/rows'
import type { GridCell, GridSelection, GridView } from '../state/rows'
import { ContextMenu } from './ContextMenu'
import type { MenuItem, MenuState } from './ContextMenu'
import { MarkedText } from './MarkedText'

const ROW_HEIGHT = 22
const HEADER_HEIGHT = 24
const ROW_NUMBER_WIDTH = 56
const OVERSCAN_ROWS = 10
const MIN_COLUMN_WIDTH = 36
/** How much wider or narrower Alt with an arrow key makes a column. */
const COLUMN_WIDTH_STEP = 16
const SAMPLE_ROWS = 200
/** Of the rows that arrive later, how many of each lot are looked at for the widths of the columns. */
const SAMPLE_OF_LATER_ROWS = 20
const MAX_CELL_CHARS = 1000
/** Columns this far outside the view are still in the DOM, so a result of ordinary width is all there. */
const COLUMN_OVERSCAN = 2000
/** How far the grid scrolls sideways before it works out again which columns are in view. */
const COLUMN_STEP = 200
/** How often a drag held past the edge scrolls the grid, and the most it scrolls each time. */
const DRAG_SCROLL_MS = 40
const DRAG_SCROLL_MAX = 240

interface Props {
  /** Identifies the result, to restore its scroll position and column widths after a remount. */
  viewKey: string
  /** What a screen reader calls it: which of several results it is. */
  label?: string
  columns: ColumnInfo[]
  /** Appended to in place as rows arrive; `rowCount` is what triggers a re-render. */
  rows: CellValue[][]
  rowCount: number
  /** What Find in Results looks for in this grid: marked in the active cell, where that has it. */
  wanted?: string
  /** Opens a cell's whole value in the viewer. */
  onView(viewKey: string, cell: GridCell): void
  /** Save Results As, for this result. */
  onSave(viewKey: string): void
  /** Something the user asked for could not be done. */
  onProblem?(text: string): void
}

/**
 * How far a scroller has to scroll for the band from `top` to `bottom` to be inside its view from
 * `viewTop` to `viewBottom`, all in the same pixels: no further than that, and the top of the band
 * rather than its bottom when the view is too short for all of it.
 */
export function scrollToShow(viewTop: number, viewBottom: number, top: number, bottom: number): number {
  if (top < viewTop) return top - viewTop
  if (bottom > viewBottom) return Math.min(bottom - viewBottom, top - viewTop)
  return 0
}

/**
 * The part of a grid's rows that can be seen, in page pixels: the band from
 * `rows.top` to `rows.bottom` cut down by the view of each scroller around the
 * grid, innermost first. `topBy` and `bottomBy` say whose edge each end is:
 * -1 for the grid's own, or the place in `outers` of the scroller that hides
 * the rows past it, which is the one to scroll to bring them into view.
 */
export function rowsInView(
  rows: { top: number; bottom: number },
  outers: { top: number; bottom: number }[]
): { top: number; bottom: number; topBy: number; bottomBy: number } {
  const band = { ...rows, topBy: -1, bottomBy: -1 }
  outers.forEach((outer, place) => {
    if (outer.top > band.top) Object.assign(band, { top: outer.top, topBy: place })
    if (outer.bottom < band.bottom) Object.assign(band, { bottom: outer.bottom, bottomBy: place })
  })
  // A grid scrolled all the way out of view still has a line of it to point at.
  if (band.bottom <= band.top) band.bottom = band.top + 1
  return band
}

/**
 * Where the menu goes when it is opened from the keyboard: at the bottom left corner of the active
 * cell, or at the top left of the rows when there is none. `view` is the part of the rows that can be
 * seen, and a cell scrolled out of it has the menu at the edge it is past: the grid stays where it is.
 */
export function menuPlace(
  cell: { left: number; bottom: number } | null,
  view: { left: number; right: number; top: number; bottom: number }
): { x: number; y: number } {
  if (!cell) return { x: view.left, y: view.top }
  return {
    x: Math.max(view.left, Math.min(view.right, cell.left)),
    y: Math.max(view.top, Math.min(view.bottom, cell.bottom))
  }
}

/** The elements around `element` that scroll up and down, innermost first. */
function scrollingAncestors(element: HTMLElement): HTMLElement[] {
  const found: HTMLElement[] = []
  for (let outer = element.parentElement; outer; outer = outer.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(outer).overflowY)) found.push(outer)
  }
  return found
}

/** The view of a scroller, in page pixels, inside its borders. */
function viewOfScroller(scroller: HTMLElement): { top: number; bottom: number } {
  const top = scroller.getBoundingClientRect().top + scroller.clientTop
  return { top, bottom: top + scroller.clientHeight }
}

/**
 * What the cells show for the nested values seen so far, which are costly to
 * write out again on each render, with the shape each was written for.
 */
const nestedText = new WeakMap<object, { shape: NumberShape | undefined; text: string }>()

/**
 * A value as its cell shows it: on one line, and cut short when it is very
 * long. `shape` is its column's `numbers`, so a BIGINT in a list shows as 1
 * and not as the "1" it arrives as.
 */
export function formatCell(value: CellValue, shape?: NumberShape): string {
  const shown = shownText(value, shape)
  // A value in a result never changes, so its text is worked out once.
  if (typeof value === 'object' && value !== null) nestedText.set(value, { shape, text: shown })
  return shown
}

/** The same, for whoever goes over all the rows: the text of a nested value is not kept, as that of all of them would be a lot. */
export function shownText(value: CellValue, shape?: NumberShape): string {
  if (value === null) return 'NULL'
  // As it is copied and saved: a negative zero keeps its sign.
  if (typeof value !== 'string' && typeof value !== 'object') return cellText(value)
  const known = typeof value === 'object' ? nestedText.get(value) : undefined
  // Text worked out for another shape, or for none, is not this one's.
  if (known !== undefined && known.shape === shape) return known.text
  const text = cellText(value, shape)
  return onOneLine(text.length > MAX_CELL_CHARS ? text.slice(0, MAX_CELL_CHARS) + '…' : text)
}

/** All of a value as its cell would show it if it were wide enough, which is what is searched. */
export const wholeText = (value: CellValue, shape?: NumberShape): string => onOneLine(cellText(value, shape))

/**
 * The columns that reach into the pixels from `left` to `right`, as the first
 * and one past the last. `offsets` holds where each column starts, and after
 * the last one where the columns end.
 */
export function columnWindow(offsets: number[], left: number, right: number): { first: number; last: number } {
  const count = offsets.length - 1
  // How many of the starts are not `past` yet; they are in order, so it is found by halving.
  const before = (past: (start: number) => boolean): number => {
    let low = 0
    let high = offsets.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (past(offsets[middle])) high = middle
      else low = middle + 1
    }
    return low
  }
  // The column `left` is in starts at the last start that is not to the right of it.
  const first = Math.max(0, before((start) => start > left) - 1)
  return { first, last: Math.max(first, Math.min(count, before((start) => start >= right))) }
}

/*
 * A whole column, a whole row and everything are selected from the top or the
 * left to the far end, so Shift+click and Shift with an arrow key extend them
 * from where they start. The keyboard is put on their first cell, so the arrow
 * keys and Enter carry on from the top or the left, not from the end of the result.
 */

/** Whole columns, from the one first picked to the one clicked. */
export function columnSelection(anchorColumn: number, column: number, lastRow: number): GridSelection {
  return { anchor: { row: 0, column: anchorColumn }, focus: { row: lastRow, column }, active: { row: 0, column }, allRows: true }
}

/** Whole rows, from the one first picked to the one clicked. */
export function rowSelection(anchorRow: number, row: number, lastColumn: number): GridSelection {
  return { anchor: { row: anchorRow, column: 0 }, focus: { row, column: lastColumn }, active: { row, column: 0 } }
}

/** Every cell. */
export function wholeSelection(lastRow: number, lastColumn: number): GridSelection {
  return { anchor: { row: 0, column: 0 }, focus: { row: lastRow, column: lastColumn }, active: { row: 0, column: 0 }, allRows: true }
}

/**
 * The rows, or the columns, that are picked whole, or null when the selection is not made of those. All cells are both.
 * As rows, those have no end: more may still arrive, and they are selected too, also once a row is taken away.
 */
function wholeLines(selection: GridSelection | null, way: 'row' | 'column', last: GridCell): LineSpan[] | null {
  // A block of cells has no keyboard of its own.
  if (!selection?.active) return null
  const own: 'row' | 'column' = selection.allRows ? 'column' : 'row'
  const { anchor, focus, also = [] } = selection
  const spans = mergedSpans([{ first: Math.min(anchor[own], focus[own]), last: Math.max(anchor[own], focus[own]) }, ...also])
  if (way === own) return spans
  const ends = { row: Infinity, column: last.column }
  return spans[0].first === 0 && spans[0].last === ends[own] ? [{ first: 0, last: ends[way] }] : null
}

/**
 * The selection after Ctrl+click on the number of a row, or on the header of a column: the whole row or column is added
 * to those that are selected, or taken away from them. `last` is the last cell there is. A selection is of rows or of
 * columns, as what is copied has to fit together, so any other kind gives way to what was clicked. So does a block of
 * cells, and one cell.
 */
export function toggledSelection(selection: GridSelection | null, way: 'row' | 'column', line: number, last: GridCell): GridSelection {
  const whole = (at: number): GridSelection => (way === 'row' ? rowSelection(at, at, last.column) : columnSelection(at, at, last.row))
  const lines = wholeLines(selection, way, last)
  if (!selection || !lines) return whole(line)
  const toggled = toggledLine(lines, line, last[way])
  return toggled ? { ...whole(toggled.at), also: toggled.also } : selection
}

/** `next`, whole rows or columns that go on from the last ones picked in `selection`, with the others that were picked. */
export function withOthers(next: GridSelection, selection: GridSelection | null): GridSelection {
  // The others are columns when all rows are selected, and rows when not.
  return selection?.also && next.active && Boolean(next.allRows) === Boolean(selection.allRows) ? { ...next, also: selection.also } : next
}

/**
 * The selection after Shift+Space (`way` is row) or Ctrl+Space (column), as in a spreadsheet: every row, or column, that
 * what is selected reaches, whole. Of whole columns that is every row, and the other way round, so then it is everything.
 * With nothing selected it is the first. `last` is the last cell there is.
 */
export function wholeLinesOf(selection: GridSelection | null, way: 'row' | 'column', last: GridCell): GridSelection {
  const { anchor, focus, active, allRows } = selection ?? { anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } }
  // Rows or columns that are whole have a cell for the keyboard, and a block of cells has none.
  if (selection && active) return Boolean(allRows) === (way === 'column') ? selection : wholeSelection(last.row, last.column)
  return way === 'row' ? rowSelection(anchor.row, focus.row, last.column) : columnSelection(anchor.column, focus.column, last.row)
}

/** The cell the keyboard is on: the one Enter opens and the arrow keys move from. */
export function activeCell(selection: GridSelection): GridCell {
  return selection.active ?? selection.focus
}

/**
 * Whole columns as they are now: their rows reach to the last row there is,
 * which may be more than when they were picked, as rows were still arriving.
 */
export function upToDate(selection: GridSelection | null, lastRow: number): GridSelection | null {
  return selection?.allRows ? { ...selection, focus: { ...selection.focus, row: lastRow } } : selection
}

/**
 * The selection after a key that moves: `to` says where the key takes the
 * keyboard from the cell it is given. With Shift the selection is extended
 * from where it started, by moving the end it reaches to. Whole columns stay
 * whole columns when only the column moved, and whole rows stay whole rows when
 * only the row moved, with the keyboard still at their top or their left, and
 * those picked besides them with Ctrl+click stay selected.
 * `lastColumn` tells a result of one column, where a column that is cut short is whole rows as well.
 */
export function movedSelection(
  selection: GridSelection | null,
  extend: boolean,
  to: (from: GridCell) => GridCell,
  lastColumn?: number
): GridSelection {
  if (extend && selection) {
    const { anchor, active, allRows } = selection
    const focus = to(selection.focus)
    const sameRow = focus.row === selection.focus.row
    const sameColumn = focus.column === selection.focus.column
    // A key that could not move, as at an edge, changes nothing.
    if (sameRow && sameColumn) return selection
    if (sameRow && allRows) {
      return withOthers({ anchor, focus, active: { row: activeCell(selection).row, column: focus.column }, allRows: true }, selection)
    }
    // Whole rows, and everything without its last rows, which is whole rows too. Of everything the keyboard is left
    // of where it ends; whole columns that are cut short are a block of cells.
    if (sameColumn && active && (!allRows || active.column !== focus.column || lastColumn === 0)) {
      return withOthers({ anchor, focus, active: { row: focus.row, column: active.column } }, selection)
    }
    return { anchor, focus }
  }
  const cell = to(selection ? activeCell(selection) : { row: 0, column: 0 })
  return { anchor: cell, focus: cell }
}

/**
 * The width a column is given by a key: Alt+Right widens the column the keyboard is on and
 * Alt+Left narrows it, a step at a time, as dragging the edge of its header does with the mouse.
 * The arrows without Alt move between the cells, so Alt is what makes them resize. Null for
 * any other key.
 */
export function keyedColumnWidth(width: number, key: string): number | null {
  if (key === 'ArrowRight') return width + COLUMN_WIDTH_STEP
  if (key === 'ArrowLeft') return Math.max(MIN_COLUMN_WIDTH, width - COLUMN_WIDTH_STEP)
  return null
}

/**
 * The width a column starts with: enough for its name and for the values in
 * the first rows, but no more than MAX_AUTO_WIDTH. A name can be as long as
 * the expression it stands for, and the header cuts a long one short.
 */
export function autoColumnWidth(column: ColumnInfo, index: number, rows: CellValue[][]): number {
  const texts = function* (): Generator<string> {
    yield column.name
    for (let r = 0; r < Math.min(rows.length, SAMPLE_ROWS); r++) yield formatCell(rows[r][index], column.numbers)
  }
  return Math.max(MIN_AUTO_WIDTH, fittingWidth(texts(), gridCharacterWidths(), MAX_AUTO_WIDTH))
}

/**
 * The widths with each column that is too narrow for its value in one of the `sample` rows made wide enough, up to
 * the most a column starts with: the first rows of a growing key are shorter than the later ones. No column gets
 * narrower, and when none gets wider the same `widths` are given back. Looks at the columns from `first` up to `end`.
 * `most` gives the width a column may grow to, which is more for one that was fitted.
 */
export function grownWidths(
  widths: number[],
  columns: ColumnInfo[],
  rows: CellValue[][],
  sample: number[],
  first = 0,
  end = columns.length,
  most: (column: number) => number = () => MAX_AUTO_WIDTH
): number[] {
  const widthOf = gridCharacterWidths()
  let grown = widths
  for (const r of sample) {
    if (!rows[r]) continue
    for (let c = first; c < end; c++) {
      // The rows in view are looked at again with each step scrolled, for which a column that is done has nothing to add.
      if (grown[c] >= most(c)) continue
      const width = fittingWidth([formatCell(rows[r][c], columns[c].numbers)], widthOf, most(c))
      if (width <= grown[c]) continue
      if (grown === widths) grown = [...widths]
      grown[c] = width
    }
  }
  return grown
}

/**
 * The rows to look at for the widths when there were `before` rows and there are `count` now: all of the first ones,
 * and a few of each lot that comes after them, its last among them.
 */
export function rowsToMeasure(before: number, count: number): number[] {
  const sample: number[] = []
  for (let r = before; r < Math.min(count, SAMPLE_ROWS); r++) sample.push(r)
  const from = Math.max(before, SAMPLE_ROWS)
  const step = Math.max(1, Math.ceil((count - from) / SAMPLE_OF_LATER_ROWS))
  for (let r = count - 1; r >= from; r -= step) sample.push(r)
  return sample
}

/**
 * Hands the cells of `range`, which can be several of whole rows or whole columns, to `write` as clipboard text. Returns null, or
 * what to tell the user when it could not be done: nothing may be selected, and a
 * very large selection may not fit in one string.
 */
export function copyCells(
  columns: ColumnInfo[],
  rows: CellValue[][],
  range: CellRange | CellRange[] | null,
  headers: boolean,
  eol: string,
  write: (text: string) => void
): string | null {
  // Said rather than done by halves: the names without their rows, or a clipboard left as it was
  // without a word, would only be noticed where it is pasted.
  if (!range && rows.length > 0) return 'Nothing was copied: no cells are selected. Select All, on the right-click menu, selects them all.'
  // With no rows there is nothing to select, but the column names can still be copied.
  if (!range && !headers) return 'Nothing was copied: the result has no rows. Copy with Headers copies the names of its columns.'
  try {
    write(clipboardText(columns, rows, range, headers, eol))
    return null
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return `Nothing was copied: ${reason}. The clipboard is as it was. Save Results As can write a result of any size.`
  }
}

function viewOf(viewKey: string): GridView {
  let view = gridViews.get(viewKey)
  if (!view) gridViews.set(viewKey, (view = { scrollTop: 0, scrollLeft: 0, resized: {}, selection: null }))
  return view
}

function rangeOf(selection: GridSelection, rowCount: number): CellRange {
  return {
    top: selection.allRows ? 0 : Math.min(selection.anchor.row, selection.focus.row),
    bottom: selection.allRows ? rowCount - 1 : Math.max(selection.anchor.row, selection.focus.row),
    left: Math.min(selection.anchor.column, selection.focus.column),
    right: Math.max(selection.anchor.column, selection.focus.column)
  }
}

/** What is selected, in the order of the grid: one block of cells, or as many as there are of rows or columns picked with Ctrl+click. */
export function rangesOf(selection: GridSelection, rowCount: number): CellRange[] {
  const range = rangeOf(selection, rowCount)
  if (!selection.also) return [range]
  if (selection.allRows) {
    return mergedSpans([{ first: range.left, last: range.right }, ...selection.also]).map(({ first, last }) => ({ ...range, left: first, right: last }))
  }
  // Rows taken away from everything leave rows without an end: those up to the last there is now.
  return mergedSpans([{ first: range.top, last: range.bottom }, ...selection.also])
    .filter(({ first }) => first < rowCount)
    .map(({ first, last }) => ({ ...range, top: first, bottom: Math.min(last, rowCount - 1) }))
}

/** Whether a mouse button pressed asks for the menu. On a Mac, Ctrl+click is the other way to right-click. */
function isSecondary(event: ReactMouseEvent): boolean {
  return event.button === 2 || (event.ctrlKey && window.queryWorkshop.platform === 'darwin')
}

/** Whether a click adds to the selection or takes from it. */
function isToggling(event: ReactMouseEvent): boolean {
  return isMac() ? event.metaKey : event.ctrlKey
}

/** What a mouse event landed on, read from the data attributes the grid writes. */
function targetOf(event: ReactMouseEvent<HTMLElement>): { row: number; column: number | null } | null {
  const element = event.target as HTMLElement
  const row = element.closest<HTMLElement>('[data-row]')
  if (!row) return null
  const cell = element.closest<HTMLElement>('[data-column]')
  return { row: Number(row.dataset.row), column: cell ? Number(cell.dataset.column) : null }
}

interface RowProps {
  index: number
  row: CellValue[]
  columns: ColumnInfo[]
  widths: number[]
  /** The columns in the DOM, as the first and one past the last, and the width of those left out before them. */
  firstColumn: number
  endColumn: number
  before: number
  width: number
  /** The first and the last selected column of this row, or -1 when none of it is selected. */
  selectedFrom: number
  selectedTo: number
  /** The selected columns, when not all of those between the first and the last are. */
  picked: ReadonlySet<number> | null
  /** The column of the cell the keyboard is on, when that is in this row; -1 otherwise. */
  focusColumn: number
  /** What is marked in that cell, if it is in it; nothing in a row without that cell. */
  wanted: string
  /** The id of the cell the keyboard is on, which is how the grid names it to a screen reader. */
  focusId: string
}

/*
 * To a screen reader the header is row 1 and the row numbers are column 1, so
 * a cell is two on from its row and one on from its column. The positions are
 * written out because the rows and columns out of view are not in the DOM.
 */

/** One row. Memoised, so scrolling and selecting only render the rows they change. */
const GridRow = memo(function GridRow(props: RowProps) {
  const { index, row, columns, widths, firstColumn, endColumn, before, width } = props
  const { selectedFrom, selectedTo, picked, focusColumn, wanted, focusId } = props
  const cells = []
  for (let c = firstColumn; c < endColumn; c++) {
    const value = row[c]
    const selected = c >= selectedFrom && c <= selectedTo && (!picked || picked.has(c))
    let className = 'grid-cell'
    if (value === null) className += ' is-null'
    if (columns[c].align === 'right') className += ' is-right'
    if (selected) className += ' is-selected'
    if (c === focusColumn) className += ' is-focus'
    cells.push(
      <div
        className={className}
        key={c}
        role="gridcell"
        id={c === focusColumn ? focusId : undefined}
        aria-colindex={c + 2}
        aria-selected={selected}
        data-column={c}
        // Text in Arabic or Hebrew begins on the right, and is cut short at its end like any other. Not JSON, whose signs are read from the left.
        dir={typeof value === 'string' && columns[c].type !== 'JSON' ? 'auto' : undefined}
        style={{ width: widths[c] }}
      >
        {c === focusColumn && wanted !== '' && matchIn(wholeText(value, columns[c].numbers), wanted) ? (
          <MarkedText text={wholeText(value, columns[c].numbers)} wanted={wanted} width={widths[c]} />
        ) : (
          formatCell(value, columns[c].numbers)
        )}
      </div>
    )
  }
  return (
    <div
      className="grid-row"
      role="row"
      aria-rowindex={index + 2}
      data-row={index}
      style={{ top: index * ROW_HEIGHT, height: ROW_HEIGHT, width }}
    >
      <div
        className={'grid-rownum' + (selectedFrom >= 0 ? ' is-selected' : '')}
        role="rowheader"
        aria-colindex={1}
        style={{ width: ROW_NUMBER_WIDTH }}
      >
        {index + 1}
      </div>
      {before > 0 && <div className="grid-gap" role="presentation" style={{ width: before }} />}
      {cells}
    </div>
  )
})

/**
 * Read-only result grid. Only the rows in view are in the DOM, and of a very
 * wide result only the columns in and near the view. Cells are selected as in
 * a spreadsheet: click, drag, Shift+click, the arrow keys, a column header or
 * a row number, a drag along either, and Ctrl+click for more of those two,
 * or Shift+Space and Ctrl+Space for whole rows and columns.
 */
export const Grid = memo(function Grid({ viewKey, label = 'Query result', columns, rows, rowCount, wanted = '', onView, onSave, onProblem }: Props) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  // The scroll position is kept as the row at the top and a step sideways, so the grid
  // renders when what is in view changes and not for every pixel scrolled.
  const [topRow, setTopRow] = useState(() => Math.floor(viewOf(viewKey).scrollTop / ROW_HEIGHT))
  const [leftStep, setLeftStep] = useState(() => Math.floor(viewOf(viewKey).scrollLeft / COLUMN_STEP))
  const [viewHeight, setViewHeight] = useState(0)
  const [viewWidth, setViewWidth] = useState(0)
  const [resized, setResized] = useState<Record<number, number>>(() => viewOf(viewKey).resized)
  /** The widths of the columns, but for those sized by hand. One that was fitted starts from what it was fitted to. */
  const [autoWidths, setAutoWidths] = useState<number[]>(() => {
    const view = viewOf(viewKey)
    const fitted = view.fitted ?? {}
    view.auto ??= {
      widths: columns.map((column, c) => fitted[c] ?? autoColumnWidth(column, c, rows)),
      // The rows there are already have not been looked at for a fitted column.
      measured: Object.keys(fitted).length > 0 ? 0 : Math.min(rows.length, SAMPLE_ROWS)
    }
    return view.auto.widths
  })
  /** Whether the edge of a column is being dragged. */
  const resizing = useRef(false)
  /** Counts the drags that are over, after which the columns may have to grow for what came into view meanwhile. */
  const [dragsDone, setDragsDone] = useState(0)
  const [selection, setSelectionState] = useState<GridSelection | null>(() => viewOf(viewKey).selection)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const focusId = useId()
  /** A drag with the mouse button held: what it extends, where the pointer is, and the timer that scrolls. */
  const drag = useRef<{ mode: 'cells' | 'rows' | 'columns'; x: number; y: number; timer: number; stop(): void } | null>(null)

  const select = (next: GridSelection | null): void => {
    keepSelection(viewOf(viewKey), next)
    setSelectionState(next)
  }

  useLayoutEffect(() => {
    const scroller = scrollerRef.current!
    const saved = viewOf(viewKey)
    scroller.scrollTop = saved.scrollTop
    scroller.scrollLeft = saved.scrollLeft
    const measure = (): void => {
      setViewHeight(scroller.clientHeight)
      setViewWidth(scroller.clientWidth)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    measure()
    return () => observer.disconnect()
  }, [viewKey])

  // Kept the same from one render to the next, so the rows that did not change are not rendered again.
  const widths = useMemo(() => autoWidths.map((width, c) => resized[c] ?? width), [autoWidths, resized])
  /** Where each column starts, and after the last one where the columns end. */
  const offsets = useMemo(() => {
    const starts = [0]
    for (const width of widths) starts.push(starts[starts.length - 1] + width)
    return starts
  }, [widths])
  const totalWidth = ROW_NUMBER_WIDTH + offsets[widths.length]

  // One row more than fits, for the part of a row the top one is scrolled by.
  const first = Math.max(0, topRow - OVERSCAN_ROWS)
  const last = Math.min(rowCount, topRow + 1 + Math.ceil(viewHeight / ROW_HEIGHT) + OVERSCAN_ROWS)
  const { first: firstColumn, last: endColumn } = columnWindow(
    offsets,
    leftStep * COLUMN_STEP - COLUMN_OVERSCAN,
    (leftStep + 1) * COLUMN_STEP + viewWidth + COLUMN_OVERSCAN
  )
  const before = offsets[firstColumn]

  const lastRow = rowCount - 1
  const lastColumn = columns.length - 1
  const ranges = selection && rowCount > 0 ? rangesOf(selection, rowCount) : []
  const hasSelection = ranges.length > 0
  /** The columns picked with Ctrl+click. Kept the same until the selection changes, for the rows to be. */
  const picked = useMemo(() => {
    if (!selection?.allRows || !selection.also) return null
    return new Set(rangesOf(selection, 1).flatMap(({ left, right }) => Array.from({ length: right - left + 1 }, (_, at) => left + at)))
  }, [selection])
  /** The cell the keyboard is on, which is the one marked and named to a screen reader. */
  const active = selection ? activeCell(selection) : null

  /** Gives a column a width of its own, which it keeps when the grid is shown again. */
  const resize = (column: number, width: number): void => {
    const view = viewOf(viewKey)
    view.resized = { ...view.resized, [column]: Math.max(MIN_COLUMN_WIDTH, width) }
    // From here on it is as the user made it, and no longer grows.
    const { [column]: _, ...fitted } = view.fitted ?? {}
    view.fitted = fitted
    setResized(view.resized)
  }

  const startResize = (event: ReactPointerEvent<HTMLSpanElement>, column: number): void => {
    event.preventDefault()
    const handle = event.currentTarget
    const startX = event.clientX
    const startWidth = widths[column]
    handle.setPointerCapture(event.pointerId)
    resizing.current = true
    const move = (e: PointerEvent): void => resize(column, startWidth + e.clientX - startX)
    const stop = (): void => {
      resizing.current = false
      setDragsDone((count) => count + 1)
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', stop)
      handle.removeEventListener('pointercancel', stop)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', stop)
    handle.addEventListener('pointercancel', stop)
  }

  /** Makes a column as wide as its name and its widest value, for a double click on its edge, Alt+Enter and Fit Column. */
  const fit = (column: number): void => {
    const { name, numbers } = columns[column]
    const texts = function* (): Generator<string> {
      yield name
      for (const row of rows) yield shownText(row[column], numbers)
    }
    const width = Math.max(MIN_COLUMN_WIDTH, fittingWidth(texts(), gridCharacterWidths()))
    const view = viewOf(viewKey)
    view.fitted = { ...view.fitted, [column]: width }
    const { [column]: _, ...others } = view.resized
    view.resized = others
    setResized(others)
    // Among the widths that grow: values may come, now or with the next run, that are longer than all there are.
    const widths = view.auto!.widths.with(column, width)
    view.auto = { ...view.auto!, widths }
    setAutoWidths(widths)
  }

  /**
   * Scrolls just far enough to bring a cell out from under the edges and the frozen header and
   * row numbers: up and down when `toRow`, sideways when `toColumn`.
   */
  const reveal = (cell: GridCell, toRow = true, toColumn = true): void => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const top = cell.row * ROW_HEIGHT
    if (!toRow) {
      // Stays where it is.
    } else if (top < scroller.scrollTop) scroller.scrollTop = top
    else if (top + ROW_HEIGHT > scroller.scrollTop + scroller.clientHeight - HEADER_HEIGHT) {
      scroller.scrollTop = top + ROW_HEIGHT - scroller.clientHeight + HEADER_HEIGHT
    }
    // A short grid stacked with others has no scrolling of its own, and a tall one can be partly
    // out of view: the results pane around it has to scroll too, or the cell stays hidden.
    if (toRow) {
      const box = scroller.getBoundingClientRect()
      let rowTop = box.top + scroller.clientTop + HEADER_HEIGHT + top - scroller.scrollTop
      for (const outer of scrollingAncestors(scroller)) {
        const view = viewOfScroller(outer)
        const before = outer.scrollTop
        outer.scrollTop += scrollToShow(view.top, view.bottom, rowTop, rowTop + ROW_HEIGHT)
        rowTop -= outer.scrollTop - before
      }
    }
    if (!toColumn) return
    let left = 0
    for (let c = 0; c < cell.column; c++) left += widths[c]
    const room = scroller.clientWidth - ROW_NUMBER_WIDTH
    if (left < scroller.scrollLeft) scroller.scrollLeft = left
    else if (left + widths[cell.column] > scroller.scrollLeft + room) {
      scroller.scrollLeft = Math.min(left, left + widths[cell.column] - room)
    }
  }

  /** What was at the left of the view before the columns grew, and whether the active cell was in it. */
  const heldPlace = useRef<{ column: number; past: number; active: boolean } | null>(null)
  // The columns grow, and never shrink, for the rows that have arrived and those scrolled into view. Not under the
  // pointer while it drags, over the cells or by the edge of a column: that is made up for once the drag is over.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current!
    if (drag.current || resizing.current) return
    const view = viewOf(viewKey)
    const inView = Array.from({ length: Math.max(0, last - first) }, (_, at) => first + at)
    const most = (c: number): number => (view.fitted?.[c] === undefined ? MAX_AUTO_WIDTH : MAX_FIT_WIDTH)
    let grown = grownWidths(autoWidths, columns, rows, rowsToMeasure(view.auto?.measured ?? 0, rowCount), 0, columns.length, most)
    grown = grownWidths(grown, columns, rows, inView, firstColumn, endColumn, most)
    view.auto = { widths: grown, measured: rowCount }
    if (grown === autoWidths) return
    const left = scroller.scrollLeft
    const column = columnWindow(offsets, left, left + 1).first
    const right = left + scroller.clientWidth - ROW_NUMBER_WIDTH
    heldPlace.current = {
      column,
      past: left - offsets[column],
      active: active !== null && offsets[active.column] >= left && offsets[active.column + 1] <= right
    }
    setAutoWidths(grown)
    // The rest follows from these.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey, rowCount, first, last, firstColumn, endColumn, dragsDone])
  // What was at the left of the view stays there when columns out of view before it have grown, and the active cell
  // stays in view, where a key may just have taken it.
  useLayoutEffect(() => {
    const held = heldPlace.current
    if (!held) return
    heldPlace.current = null
    scrollerRef.current!.scrollLeft = offsets[held.column] + held.past
    if (held.active && active) reveal(active, false)
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [offsets])

  const selectAll = (): void => {
    // `rows` is added to in place, so its length is right even when this was made for a menu a while ago.
    if (rows.length === 0 || columns.length === 0) return
    drag.current?.stop()
    select(wholeSelection(rows.length - 1, lastColumn))
  }

  const copy = (headers: boolean): void => {
    // Read from the stored selection: a menu item may run before the next render.
    const current = viewOf(viewKey).selection
    const range = current && rows.length > 0 ? rangesOf(current, rows.length) : null
    const eol = window.queryWorkshop.platform === 'win32' ? '\r\n' : '\n'
    const problem = copyCells(columns, rows, range, headers, eol, window.queryWorkshop.copyText)
    if (problem !== null) {
      if (onProblem) onProblem(problem)
      else console.error(problem)
    }
  }

  // What the drag works with, kept current: the drag outlives the render it started in.
  const live = useRef({ widths, lastRow, lastColumn })
  live.current = { widths, lastRow, lastColumn }

  /**
   * Moves the end of the selection to the cell under the pointer. A pointer
   * past an edge of the cells in view scrolls that way, faster the further out
   * it is, and the selection ends at the last cell in view. Up and down, the
   * edge can be the results pane's, when a grid stacked with others is partly
   * out of view: then the pane scrolls, as it does for the keyboard, rather
   * than the selection running on into rows no one can see. Whole rows only
   * scroll up and down, and whole columns only sideways.
   */
  const dragStep = (): void => {
    const scroller = scrollerRef.current
    const state = drag.current
    const current = viewOf(viewKey).selection
    if (!scroller || !state || !current) return
    const { widths, lastRow, lastColumn } = live.current
    const outers = scrollingAncestors(scroller)
    /** Where the rows are, and the part of them in view, as things are scrolled now. */
    const measure = (): { rowsTop: number; band: ReturnType<typeof rowsInView> } => {
      const view = viewOfScroller(scroller)
      const rowsTop = view.top + HEADER_HEIGHT
      return { rowsTop, band: rowsInView({ top: rowsTop, bottom: view.bottom }, outers.map(viewOfScroller)) }
    }
    const speed = (over: number): number => Math.min(DRAG_SCROLL_MAX, 6 + Math.round(over))
    const before = measure().band
    const by = (place: number): HTMLElement => (place < 0 ? scroller : outers[place])
    if (state.mode === 'columns') {
      // Along the header, which is above the rows: that is not past an edge.
    } else if (state.y < before.top) by(before.topBy).scrollTop -= speed(before.top - state.y)
    else if (state.y >= before.bottom) by(before.bottomBy).scrollTop += speed(state.y - before.bottom)
    const box = scroller.getBoundingClientRect()
    const left = box.left + ROW_NUMBER_WIDTH
    const right = box.left + scroller.clientWidth
    if (state.mode !== 'rows') {
      if (state.x < left) scroller.scrollLeft -= speed(left - state.x)
      else if (state.x >= right) scroller.scrollLeft += speed(state.x - right)
    }

    // Scrolling the pane moves the grid on the page, so the rows are found again.
    const { rowsTop, band } = measure()
    const y = Math.max(band.top, Math.min(band.bottom - 1, state.y)) - rowsTop + scroller.scrollTop
    const row = Math.max(0, Math.min(lastRow, Math.floor(y / ROW_HEIGHT)))
    if (state.mode === 'rows') {
      if (row !== current.focus.row) select(withOthers(rowSelection(current.anchor.row, row, lastColumn), current))
      return
    }
    const x = Math.max(left, Math.min(right - 1, state.x)) - left + scroller.scrollLeft
    let column = 0
    let edge = 0
    while (column < lastColumn && x >= edge + widths[column]) edge += widths[column++]
    if (state.mode === 'columns') {
      if (column !== current.focus.column) select(withOthers(columnSelection(current.anchor.column, column, lastRow), current))
      return
    }
    if (row !== current.focus.row || column !== current.focus.column) {
      select({ anchor: current.anchor, focus: { row, column } })
    }
  }

  const startDrag = (mode: 'cells' | 'rows' | 'columns', x: number, y: number): void => {
    drag.current?.stop()
    const move = (event: MouseEvent): void => {
      const state = drag.current
      if (!state) return
      // The button was let go somewhere that did not tell us.
      if ((event.buttons & 1) === 0) return state.stop()
      state.x = event.clientX
      state.y = event.clientY
      dragStep()
    }
    const stop = (): void => {
      window.clearInterval(drag.current?.timer)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', stop)
      window.removeEventListener('blur', stop)
      drag.current = null
      setDragsDone((count) => count + 1)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', stop)
    window.addEventListener('blur', stop)
    // The timer keeps the grid scrolling while the pointer is held still past an edge.
    drag.current = { mode, x, y, timer: window.setInterval(dragStep, DRAG_SCROLL_MS), stop }
  }

  useEffect(() => () => drag.current?.stop(), [])

  const onBodyMouseDown = (event: ReactMouseEvent<HTMLDivElement>): void => {
    const target = targetOf(event)
    if (!target || (event.button !== 0 && event.button !== 2)) return
    const cell = { row: target.row, column: target.column ?? lastColumn }
    const secondary = isSecondary(event)
    if (secondary) {
      // A right-click inside the selection keeps it; elsewhere it selects what was clicked.
      const inside = ranges.find(
        (range) => cell.row >= range.top && cell.row <= range.bottom && cell.column >= range.left && cell.column <= range.right
      )
      if (inside && target.column !== null) return
      if (inside && inside.left === 0 && inside.right === lastColumn) return
    }
    const rowWise = target.column === null
    if (rowWise && !secondary && !event.shiftKey && isToggling(event)) {
      const next = toggledSelection(selection, 'row', cell.row, { row: lastRow, column: lastColumn })
      // A drag goes on from a row that was added. From one that was taken away there is nothing to go on with.
      if (next.anchor.row === cell.row) startDrag('rows', event.clientX, event.clientY)
      else drag.current?.stop()
      select(next)
      return
    }
    if (!secondary) startDrag(rowWise ? 'rows' : 'cells', event.clientX, event.clientY)
    const extend = event.shiftKey && selection !== null && !secondary
    if (rowWise) select(withOthers(rowSelection(extend ? selection.anchor.row : cell.row, cell.row, lastColumn), extend ? selection : null))
    else select({ anchor: extend ? selection.anchor : cell, focus: cell })
  }

  const onHeaderMouseDown = (event: ReactMouseEvent<HTMLDivElement>, column: number): void => {
    if ((event.button !== 0 && event.button !== 2) || rowCount === 0) return
    if ((event.target as HTMLElement).classList.contains('grid-resizer')) return
    const secondary = isSecondary(event)
    // As on the cells: a right-click on a header the selection reaches keeps the selection.
    if (secondary && ranges.some((range) => column >= range.left && column <= range.right)) return
    if (!secondary && !event.shiftKey && isToggling(event)) {
      const next = toggledSelection(selection, 'column', column, { row: lastRow, column: lastColumn })
      // As for the rows: a drag goes on from a column that was added, not from one that was taken away.
      if (next.anchor.column === column) startDrag('columns', event.clientX, event.clientY)
      else drag.current?.stop()
      select(next)
      return
    }
    if (!secondary) startDrag('columns', event.clientX, event.clientY)
    const extended = event.shiftKey && !secondary ? selection : null
    select(withOthers(columnSelection(extended ? extended.anchor.column : column, column, lastRow), extended))
  }

  /** Opens the menu at a place on the page. `cell` is the one View Value is for, and `header` the column Fit Column is for, where there is one. */
  const openMenu = (cell: GridCell | null, x: number, y: number, header?: number): void => {
    const items: MenuItem[] = []
    if (rowCount > 0) items.push({ label: 'Copy', shortcut: keyHint('Mod+C'), run: () => copy(false) })
    items.push({ label: 'Copy with Headers', shortcut: keyHint('Mod+Shift+C'), run: () => copy(true) })
    if (rowCount > 0) {
      items.push({ label: 'Select All', shortcut: keyHint('Mod+A'), run: selectAll })
    }
    // Also without rows, as the names of the columns are searched too. The pane around the grid has the search.
    const find = (): void => void scrollerRef.current?.dispatchEvent(new CustomEvent(FIND_EVENT, { bubbles: true, cancelable: true }))
    items.push({ label: 'Find in Results…', shortcut: keyHint('Mod+F'), run: find })
    if (rowCount > 0 && cell) items.push('separator', { label: 'View Value', shortcut: 'Enter', run: () => onView(viewKey, cell) })
    if (header !== undefined) items.push('separator', { label: 'Fit Column', shortcut: keyHint('Alt+Enter'), run: () => fit(header) })
    items.push('separator', { label: 'Save Results As…', run: () => onSave(viewKey) })
    setMenu({ x, y, items })
  }

  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    // View Value is for the cell under the pointer, which need not be where the selection ends.
    const target = targetOf(event)
    const cell = target && target.column !== null ? { row: target.row, column: target.column } : null
    const header = (event.target as HTMLElement).closest<HTMLElement>('.grid-hcell')?.dataset.column
    openMenu(cell, event.clientX, event.clientY, header === undefined ? undefined : Number(header))
  }

  /** Opens the menu for the cell the keyboard is on, which is the one View Value is for. */
  const openMenuFromKeyboard = (scroller: HTMLElement): void => {
    const cell = selection && hasSelection ? activeCell(selection) : null
    const box = viewOfScroller(scroller)
    const left = scroller.getBoundingClientRect().left
    const rowsTop = box.top + HEADER_HEIGHT
    const rowsLeft = left + ROW_NUMBER_WIDTH
    const band = rowsInView({ top: rowsTop, bottom: box.bottom }, scrollingAncestors(scroller).map(viewOfScroller))
    const { x, y } = menuPlace(
      cell && {
        left: rowsLeft + offsets[cell.column] - scroller.scrollLeft,
        bottom: rowsTop + (cell.row + 1) * ROW_HEIGHT - scroller.scrollTop
      },
      { left: rowsLeft, right: left + scroller.clientWidth, top: band.top, bottom: band.bottom }
    )
    openMenu(cell, x, y)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    const mod = event.ctrlKey || event.metaKey
    const key = event.key
    // By the letter the key stands for, so the shortcuts work on layouts without Latin letters too.
    const letter = mod && !event.altKey ? letterOf(event.nativeEvent) : ''
    if (asksForMenu(event)) openMenuFromKeyboard(event.currentTarget)
    else if (letter === 'c') copy(event.shiftKey)
    else if (letter === 'a' && !event.shiftKey) selectAll()
    else if (key === ' ' && event.shiftKey !== event.ctrlKey && !event.metaKey && !event.altKey && rowCount > 0) {
      // Ctrl on macOS too, where the system has Cmd+Space. The grid stays where it was scrolled, as for a click on a header.
      select(wholeLinesOf(upToDate(selection, lastRow), event.shiftKey ? 'row' : 'column', { row: lastRow, column: lastColumn }))
    }
    else if (key === 'Enter' && !mod && !event.altKey && selection && hasSelection) {
      // A key held down opens the viewer once.
      if (!event.repeat) onView(viewKey, activeCell(selection))
    }
    else if (event.altKey && !mod && !event.shiftKey && key === 'Enter' && selection && hasSelection) {
      if (!event.repeat) fit(activeCell(selection).column)
    }
    else if (event.altKey && !mod && !event.shiftKey && (key === 'ArrowLeft' || key === 'ArrowRight') && selection && hasSelection) {
      // The handle on the edge of a header is for the mouse; this is the keyboard's way to it.
      const column = activeCell(selection).column
      const width = widths[column] === undefined ? null : keyedColumnWidth(widths[column], key)
      if (width !== null) resize(column, width)
    } else if (!event.altKey && rowCount > 0 && columns.length > 0 && moveKeys.has(key)) {
      const page = Math.max(1, Math.floor((viewHeight - HEADER_HEIGHT) / ROW_HEIGHT) - 1)
      const current = upToDate(selection, lastRow)
      const next = movedSelection(current, event.shiftKey, (from) => {
        let { row, column } = from
        if (!selection) {
          // The first key press only puts the selection somewhere.
        } else if (key === 'ArrowUp') row = mod ? 0 : row - 1
        else if (key === 'ArrowDown') row = mod ? lastRow : row + 1
        else if (key === 'ArrowLeft') column = mod ? 0 : column - 1
        else if (key === 'ArrowRight') column = mod ? lastColumn : column + 1
        else if (key === 'PageUp') row -= page
        else if (key === 'PageDown') row += page
        else if (key === 'Home') {
          column = 0
          if (mod) row = 0
        } else if (key === 'End') {
          column = lastColumn
          if (mod) row = lastRow
        }
        return { row: Math.max(0, Math.min(lastRow, row)), column: Math.max(0, Math.min(lastColumn, column)) }
      }, lastColumn)
      select(next)
      // The cell the keyboard is on, which for whole columns and rows is not at their far end.
      const now = activeCell(next)
      const was = current ? activeCell(current) : null
      // Whole columns and rows are followed only the way the key moved them: the grid stays where
      // it was scrolled to the other way, and all of it stays put for a key that moved nothing.
      if (next.active && was) reveal(now, now.row !== was.row, now.column !== was.column)
      else reveal(now)
    } else return
    event.preventDefault()
  }

  // Edit > Select All arrives as an event of the app's own: the browser's Select All selects the
  // page's text, of which a grid has none to select, and Edit > Copy then no longer comes to the grid.
  const latestSelectAll = useRef(selectAll)
  latestSelectAll.current = selectAll
  useEffect(() => {
    const scroller = scrollerRef.current!
    const onSelectAll = (event: Event): void => {
      // Also when there are no rows, or the text of the page would be selected instead.
      event.preventDefault()
      latestSelectAll.current()
    }
    scroller.addEventListener(SELECT_ALL_EVENT, onSelectAll)
    return () => scroller.removeEventListener(SELECT_ALL_EVENT, onSelectAll)
  }, [])

  // Find in Results goes from match to match while the keyboard stays in its box. A match in the name of a column
  // selects the column, from its first cell, and leaves the rows where they are.
  const goTo = ({ row, column }: GridCell): void => {
    if (row >= 0) {
      select({ anchor: { row, column }, focus: { row, column } })
      reveal({ row, column })
      return
    }
    if (rowCount > 0) select(columnSelection(column, column, lastRow))
    reveal({ row: 0, column }, false)
  }
  const latestGoTo = useRef(goTo)
  latestGoTo.current = goTo
  useEffect(() => {
    const scroller = scrollerRef.current!
    const onGoTo = (event: Event): void => latestGoTo.current((event as CustomEvent<GridCell>).detail)
    scroller.addEventListener(GO_TO_CELL_EVENT, onGoTo)
    return () => scroller.removeEventListener(GO_TO_CELL_EVENT, onGoTo)
  }, [])

  // Edit > Copy arrives here rather than as a key press.
  const onCopy = (event: ReactClipboardEvent<HTMLDivElement>): void => {
    event.preventDefault()
    copy(false)
  }

  const visible = []
  for (let r = first; r < last; r++) {
    const row = rows[r]
    if (!row) break
    const inRows = ranges.some((range) => r >= range.top && r <= range.bottom)
    visible.push(
      <GridRow
        key={r}
        index={r}
        row={row}
        columns={columns}
        widths={widths}
        firstColumn={firstColumn}
        endColumn={endColumn}
        before={before}
        width={totalWidth}
        selectedFrom={inRows ? ranges[0].left : -1}
        selectedTo={inRows ? ranges[ranges.length - 1].right : -1}
        picked={inRows ? picked : null}
        focusColumn={active && active.row === r ? active.column : -1}
        wanted={active && active.row === r && !selection?.allRows ? wanted : ''}
        focusId={focusId}
      />
    )
  }
  // The cell the keyboard is on is only named while it is in the DOM: scrolled far away, it is not.
  const focusShown =
    hasSelection &&
    active !== null &&
    active.row >= first &&
    active.row < first + visible.length &&
    active.column >= firstColumn &&
    active.column < endColumn
  const headerCells = []
  for (let c = firstColumn; c < endColumn; c++) {
    let className = 'grid-hcell'
    if (columns[c].align === 'right') className += ' is-right'
    if (ranges.some((range) => c >= range.left && c <= range.right)) className += ' is-selected'
    headerCells.push(
      <div
        className={className}
        key={c}
        role="columnheader"
        aria-colindex={c + 2}
        data-column={c}
        style={{ width: widths[c] }}
        title={`${columns[c].name} (${columns[c].type})`}
        onMouseDown={(e) => onHeaderMouseDown(e, c)}
      >
        <span className="grid-hcell-text" dir="auto">
          {/* A match in a name has all of the column selected. */}
          {wanted !== '' && selection?.allRows && active?.column === c ? (
            <MarkedText text={columns[c].name} wanted={wanted} width={widths[c]} />
          ) : (
            columns[c].name
          )}
        </span>
        <span className="grid-resizer" aria-hidden="true" onPointerDown={(e) => startResize(e, c)} onDoubleClick={() => fit(c)} />
      </div>
    )
  }

  return (
    <>
      <div
        className="grid"
        ref={scrollerRef}
        tabIndex={0}
        role="grid"
        aria-label={label}
        aria-readonly="true"
        aria-multiselectable="true"
        aria-rowcount={rowCount + 1}
        aria-colcount={columns.length + 1}
        aria-activedescendant={focusShown ? focusId : undefined}
        onKeyDown={onKeyDown}
        onCopy={onCopy}
        onContextMenu={onContextMenu}
        onScroll={(e) => {
          const view = viewOf(viewKey)
          view.scrollTop = e.currentTarget.scrollTop
          view.scrollLeft = e.currentTarget.scrollLeft
          setTopRow(Math.floor(view.scrollTop / ROW_HEIGHT))
          setLeftStep(Math.floor(view.scrollLeft / COLUMN_STEP))
        }}
      >
        <div className="grid-header" role="row" aria-rowindex={1} style={{ width: totalWidth, height: HEADER_HEIGHT }}>
          <div
            className="grid-corner"
            role="columnheader"
            aria-colindex={1}
            aria-label="Row"
            style={{ width: ROW_NUMBER_WIDTH }}
            title="Select all"
            onMouseDown={(e) => {
              // A right-click for the menu selects everything only when nothing is selected yet.
              if (isSecondary(e) ? !hasSelection : e.button === 0) selectAll()
            }}
          />
          {before > 0 && <div className="grid-gap" role="presentation" style={{ width: before }} />}
          {headerCells}
        </div>
        <div
          className="grid-body"
          role="rowgroup"
          style={{ width: totalWidth, height: rowCount * ROW_HEIGHT }}
          onMouseDown={onBodyMouseDown}
          onMouseOver={(event) => {
            // A value that is cut short has all of it as its tooltip. Only the browser knows which are, so it is asked when it matters.
            const cell = (event.target as HTMLElement).closest<HTMLElement>('.grid-cell')
            if (!cell) return
            if (cell.querySelector('mark')) {
              // Shown from where the match is.
              const { row, column } = targetOf(event)!
              cell.title = shownText(rows[row]?.[column!] ?? null, columns[column!].numbers)
            } else if (cell.scrollWidth > cell.clientWidth) cell.title = cell.textContent ?? ''
            else cell.removeAttribute('title')
          }}
          onDoubleClick={(event) => {
            const target = targetOf(event)
            if (target && target.column !== null) onView(viewKey, { row: target.row, column: target.column })
          }}
        >
          {visible}
        </div>
      </div>
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </>
  )
})

const moveKeys = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'])

/** Height a grid needs to show all its rows, for stacking several result sets. */
export function naturalGridHeight(rowCount: number): number {
  return HEADER_HEIGHT + rowCount * ROW_HEIGHT + 18
}
