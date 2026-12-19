import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  ClipboardEvent as ReactClipboardEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent
} from 'react'
import type { CellValue, ColumnInfo } from '../../../shared/protocol'
import { cellText, clipboardText } from '../../../shared/results'
import type { CellRange } from '../../../shared/results'
import { letterOf } from '../keys'
import { activeGrid, gridViews } from '../state'
import type { GridCell, GridSelection, GridView } from '../state'
import { ContextMenu } from './ContextMenu'
import type { MenuItem, MenuState } from './ContextMenu'

const ROW_HEIGHT = 22
const HEADER_HEIGHT = 24
const ROW_NUMBER_WIDTH = 56
const OVERSCAN_ROWS = 10
const MIN_COLUMN_WIDTH = 36
const MAX_AUTO_CHARS = 60
const SAMPLE_ROWS = 200
const MAX_CELL_CHARS = 1000
/** How often a drag held past the edge scrolls the grid, and the most it scrolls each time. */
const DRAG_SCROLL_MS = 40
const DRAG_SCROLL_MAX = 240

interface Props {
  /** Identifies the result, to restore its scroll position and column widths after a remount. */
  viewKey: string
  columns: ColumnInfo[]
  /** Appended to in place as rows arrive; `rowCount` is what triggers a re-render. */
  rows: CellValue[][]
  rowCount: number
  /** Opens a cell's whole value in the viewer. */
  onView(viewKey: string, cell: GridCell): void
  /** Save Results As, for this result. */
  onSave(viewKey: string): void
}

function formatCell(value: CellValue): string {
  if (value === null) return 'NULL'
  if (typeof value !== 'string' && typeof value !== 'object') return String(value)
  const text = cellText(value)
  const capped = text.length > MAX_CELL_CHARS ? text.slice(0, MAX_CELL_CHARS) + '…' : text
  // A row is one line high: show line breaks as a mark rather than hiding what follows them.
  return capped.replace(/\r\n|\r|\n/g, '↵')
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

/** What a mouse event landed on, read from the data attributes the grid writes. */
function targetOf(event: ReactMouseEvent<HTMLElement>): { row: number; column: number | null } | null {
  const element = event.target as HTMLElement
  const row = element.closest<HTMLElement>('[data-row]')
  if (!row) return null
  const cell = element.closest<HTMLElement>('[data-column]')
  return { row: Number(row.dataset.row), column: cell ? Number(cell.dataset.column) : null }
}

/**
 * Read-only result grid. Only the rows in view are in the DOM. Cells are
 * selected as in a spreadsheet: click, drag, Shift+click, the arrow keys, a
 * column header or a row number.
 */
export const Grid = memo(function Grid({ viewKey, columns, rows, rowCount, onView, onSave }: Props) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(() => viewOf(viewKey).scrollTop)
  const [viewHeight, setViewHeight] = useState(0)
  const [resized, setResized] = useState<Record<number, number>>(() => viewOf(viewKey).resized)
  const [selection, setSelectionState] = useState<GridSelection | null>(() => viewOf(viewKey).selection)
  const [menu, setMenu] = useState<MenuState | null>(null)
  /** A drag with the mouse button held: what it extends, where the pointer is, and the timer that scrolls. */
  const drag = useRef<{ mode: 'cells' | 'rows'; x: number; y: number; timer: number; stop(): void } | null>(null)

  const select = (next: GridSelection | null): void => {
    viewOf(viewKey).selection = next
    setSelectionState(next)
  }

  useLayoutEffect(() => {
    const scroller = scrollerRef.current!
    const saved = viewOf(viewKey)
    scroller.scrollTop = saved.scrollTop
    scroller.scrollLeft = saved.scrollLeft
    const observer = new ResizeObserver(() => setViewHeight(scroller.clientHeight))
    observer.observe(scroller)
    setViewHeight(scroller.clientHeight)
    return () => observer.disconnect()
  }, [viewKey])

  // Sized once from the header and the first rows to arrive.
  const hasRows = rowCount > 0
  const autoWidths = useMemo(
    () =>
      columns.map((column, c) => {
        let chars = Math.max(column.name.length, 4)
        const sample = Math.min(rows.length, SAMPLE_ROWS)
        for (let r = 0; r < sample; r++) {
          chars = Math.max(chars, Math.min(formatCell(rows[r][c]).length, MAX_AUTO_CHARS))
        }
        return Math.round(chars * 7.3 + 18)
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [columns, hasRows]
  )
  const widths = autoWidths.map((width, c) => resized[c] ?? width)
  const totalWidth = ROW_NUMBER_WIDTH + widths.reduce((sum, width) => sum + width, 0)

  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN_ROWS)
  const last = Math.min(rowCount, Math.ceil((scrollTop + viewHeight) / ROW_HEIGHT) + OVERSCAN_ROWS)

  const lastRow = rowCount - 1
  const lastColumn = columns.length - 1
  const range = selection && rowCount > 0 ? rangeOf(selection, rowCount) : null

  const startResize = (event: ReactPointerEvent<HTMLSpanElement>, column: number): void => {
    event.preventDefault()
    const handle = event.currentTarget
    const startX = event.clientX
    const startWidth = widths[column]
    handle.setPointerCapture(event.pointerId)
    const move = (e: PointerEvent): void =>
      setResized((prev) => {
        const next = { ...prev, [column]: Math.max(MIN_COLUMN_WIDTH, startWidth + e.clientX - startX) }
        viewOf(viewKey).resized = next
        return next
      })
    const stop = (): void => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', stop)
      handle.removeEventListener('pointercancel', stop)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', stop)
    handle.addEventListener('pointercancel', stop)
  }

  /** Scrolls just far enough to bring a cell out from under the edges and the frozen header and row numbers. */
  const reveal = (cell: GridCell): void => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const top = cell.row * ROW_HEIGHT
    if (top < scroller.scrollTop) scroller.scrollTop = top
    else if (top + ROW_HEIGHT > scroller.scrollTop + scroller.clientHeight - HEADER_HEIGHT) {
      scroller.scrollTop = top + ROW_HEIGHT - scroller.clientHeight + HEADER_HEIGHT
    }
    let left = 0
    for (let c = 0; c < cell.column; c++) left += widths[c]
    const room = scroller.clientWidth - ROW_NUMBER_WIDTH
    if (left < scroller.scrollLeft) scroller.scrollLeft = left
    else if (left + widths[cell.column] > scroller.scrollLeft + room) {
      scroller.scrollLeft = Math.min(left, left + widths[cell.column] - room)
    }
  }

  const selectAll = (): void => {
    // `rows` is added to in place, so its length is right even when this was made for a menu a while ago.
    if (rows.length === 0 || columns.length === 0) return
    drag.current?.stop()
    select({ anchor: { row: 0, column: 0 }, focus: { row: rows.length - 1, column: lastColumn }, allRows: true })
  }

  const copy = (headers: boolean): void => {
    // Read from the stored selection: a menu item may run before the next render.
    const current = viewOf(viewKey).selection
    const range = current && rows.length > 0 ? rangeOf(current, rows.length) : null
    // With no rows there is nothing to select, but the column names can still be copied.
    if (!range && !headers) return
    const eol = window.querywright.platform === 'win32' ? '\r\n' : '\n'
    window.querywright.copyText(clipboardText(columns, rows, range, headers, eol))
  }

  // What the drag works with, kept current: the drag outlives the render it started in.
  const live = useRef({ widths, lastRow, lastColumn })
  live.current = { widths, lastRow, lastColumn }

  /**
   * Moves the end of the selection to the cell under the pointer. A pointer
   * past an edge of the cells scrolls the grid that way, faster the further out
   * it is, and the selection ends at the last cell in view.
   */
  const dragStep = (): void => {
    const scroller = scrollerRef.current
    const state = drag.current
    const current = viewOf(viewKey).selection
    if (!scroller || !state || !current) return
    const { widths, lastRow, lastColumn } = live.current
    const box = scroller.getBoundingClientRect()
    const top = box.top + HEADER_HEIGHT
    const bottom = box.top + scroller.clientHeight
    const left = box.left + ROW_NUMBER_WIDTH
    const right = box.left + scroller.clientWidth
    const speed = (over: number): number => Math.min(DRAG_SCROLL_MAX, 6 + Math.round(over))
    if (state.y < top) scroller.scrollTop -= speed(top - state.y)
    else if (state.y >= bottom) scroller.scrollTop += speed(state.y - bottom)
    if (state.mode === 'cells') {
      if (state.x < left) scroller.scrollLeft -= speed(left - state.x)
      else if (state.x >= right) scroller.scrollLeft += speed(state.x - right)
    }

    const y = Math.max(top, Math.min(bottom - 1, state.y)) - top + scroller.scrollTop
    const row = Math.max(0, Math.min(lastRow, Math.floor(y / ROW_HEIGHT)))
    let column = lastColumn
    if (state.mode === 'cells') {
      const x = Math.max(left, Math.min(right - 1, state.x)) - left + scroller.scrollLeft
      let edge = 0
      column = 0
      while (column < lastColumn && x >= edge + widths[column]) edge += widths[column++]
    }
    if (row !== current.focus.row || column !== current.focus.column) {
      select({ anchor: current.anchor, focus: { row, column } })
    }
  }

  const startDrag = (mode: 'cells' | 'rows', x: number, y: number): void => {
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
    // On a Mac, Ctrl+click is the other way to right-click.
    const secondary = event.button === 2 || (event.ctrlKey && window.querywright.platform === 'darwin')
    if (secondary) {
      // A right-click inside the selection keeps it; elsewhere it selects what was clicked.
      const inside =
        range && cell.row >= range.top && cell.row <= range.bottom && cell.column >= range.left && cell.column <= range.right
      if (inside && target.column !== null) return
      if (inside && range && range.left === 0 && range.right === lastColumn) return
    }
    const rowWise = target.column === null
    if (!secondary) startDrag(rowWise ? 'rows' : 'cells', event.clientX, event.clientY)
    if (event.shiftKey && selection && !secondary) select({ anchor: selection.anchor, focus: cell })
    else select({ anchor: { row: cell.row, column: rowWise ? 0 : cell.column }, focus: cell })
  }

  const onHeaderMouseDown = (event: ReactMouseEvent<HTMLDivElement>, column: number): void => {
    if (event.button !== 0 || rowCount === 0 || (event.target as HTMLElement).classList.contains('grid-resizer')) return
    const anchorColumn = event.shiftKey && selection ? selection.anchor.column : column
    drag.current?.stop()
    select({ anchor: { row: 0, column: anchorColumn }, focus: { row: lastRow, column }, allRows: true })
  }

  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    // View Value is for the cell under the pointer, which need not be where the selection ends.
    const target = targetOf(event)
    const cell = target && target.column !== null ? { row: target.row, column: target.column } : null
    const items: MenuItem[] = []
    if (rowCount > 0) items.push({ label: 'Copy', run: () => copy(false) })
    items.push({ label: 'Copy with Headers', run: () => copy(true) })
    if (rowCount > 0) {
      items.push({ label: 'Select All', run: selectAll })
      if (cell) items.push('separator', { label: 'View Value', run: () => onView(viewKey, cell) })
    }
    items.push('separator', { label: 'Save Results As…', run: () => onSave(viewKey) })
    setMenu({ x: event.clientX, y: event.clientY, items })
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    const mod = event.ctrlKey || event.metaKey
    const key = event.key
    // By the letter the key stands for, so the shortcuts work on layouts without Latin letters too.
    const letter = mod && !event.altKey ? letterOf(event.nativeEvent) : ''
    if (letter === 'c') copy(event.shiftKey)
    else if (letter === 'a' && !event.shiftKey) selectAll()
    else if (key === 'Enter' && !mod && !event.altKey && selection && range) onView(viewKey, selection.focus)
    else if (!event.altKey && rowCount > 0 && columns.length > 0 && moveKeys.has(key)) {
      const from = selection?.focus ?? { row: 0, column: 0 }
      const page = Math.max(1, Math.floor((viewHeight - HEADER_HEIGHT) / ROW_HEIGHT) - 1)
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
      const focus = { row: Math.max(0, Math.min(lastRow, row)), column: Math.max(0, Math.min(lastColumn, column)) }
      select({ anchor: event.shiftKey && selection ? selection.anchor : focus, focus })
      reveal(focus)
    } else return
    event.preventDefault()
  }

  // Edit > Copy arrives here rather than as a key press.
  const onCopy = (event: ReactClipboardEvent<HTMLDivElement>): void => {
    event.preventDefault()
    copy(false)
  }

  const visible = []
  for (let r = first; r < last; r++) {
    const row = rows[r]
    if (!row) break
    const inRows = range !== null && r >= range.top && r <= range.bottom
    visible.push(
      <div className="grid-row" key={r} data-row={r} style={{ top: r * ROW_HEIGHT, height: ROW_HEIGHT }}>
        <div className={'grid-rownum' + (inRows ? ' is-selected' : '')} style={{ width: ROW_NUMBER_WIDTH }}>
          {r + 1}
        </div>
        {columns.map((column, c) => {
          const value = row[c]
          let className = 'grid-cell'
          if (value === null) className += ' is-null'
          if (column.align === 'right') className += ' is-right'
          if (inRows && c >= range.left && c <= range.right) className += ' is-selected'
          if (selection && selection.focus.row === r && selection.focus.column === c) className += ' is-focus'
          return (
            <div className={className} key={c} data-column={c} style={{ width: widths[c] }}>
              {formatCell(value)}
            </div>
          )
        })}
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
        aria-rowcount={rowCount}
        aria-colcount={columns.length}
        onFocus={() => (activeGrid.key = viewKey)}
        onKeyDown={onKeyDown}
        onCopy={onCopy}
        onContextMenu={onContextMenu}
        onScroll={(e) => {
          const view = viewOf(viewKey)
          view.scrollTop = e.currentTarget.scrollTop
          view.scrollLeft = e.currentTarget.scrollLeft
          setScrollTop(view.scrollTop)
        }}
      >
        <div className="grid-header" style={{ width: totalWidth, height: HEADER_HEIGHT }}>
          <div className="grid-corner" style={{ width: ROW_NUMBER_WIDTH }} title="Select all" onMouseDown={(e) => e.button === 0 && selectAll()} />
          {columns.map((column, c) => (
            <div
              className={'grid-hcell' + (range && c >= range.left && c <= range.right ? ' is-selected' : '')}
              key={c}
              style={{ width: widths[c] }}
              title={`${column.name} (${column.type})`}
              onMouseDown={(e) => onHeaderMouseDown(e, c)}
            >
              <span className="grid-hcell-text">{column.name}</span>
              <span className="grid-resizer" onPointerDown={(e) => startResize(e, c)} />
            </div>
          ))}
        </div>
        <div
          className="grid-body"
          style={{ width: totalWidth, height: rowCount * ROW_HEIGHT }}
          onMouseDown={onBodyMouseDown}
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
