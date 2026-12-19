import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { CellValue, ColumnInfo } from '../../../shared/protocol'
import { gridViews } from '../state'
import type { GridView } from '../state'

const ROW_HEIGHT = 22
const HEADER_HEIGHT = 24
const ROW_NUMBER_WIDTH = 56
const OVERSCAN_ROWS = 10
const MIN_COLUMN_WIDTH = 36
const MAX_AUTO_CHARS = 60
const SAMPLE_ROWS = 200
const MAX_CELL_CHARS = 1000

interface Props {
  /** Identifies the result, to restore its scroll position and column widths after a remount. */
  viewKey: string
  columns: ColumnInfo[]
  /** Appended to in place as rows arrive; `rowCount` is what triggers a re-render. */
  rows: CellValue[][]
  rowCount: number
}

function formatCell(value: CellValue): string {
  if (value === null) return 'NULL'
  if (typeof value !== 'string' && typeof value !== 'object') return String(value)
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  const capped = text.length > MAX_CELL_CHARS ? text.slice(0, MAX_CELL_CHARS) + '…' : text
  // A row is one line high: show line breaks as a mark rather than hiding what follows them.
  return capped.replace(/\r\n|\r|\n/g, '↵')
}

function viewOf(viewKey: string): GridView {
  let view = gridViews.get(viewKey)
  if (!view) gridViews.set(viewKey, (view = { scrollTop: 0, scrollLeft: 0, resized: {} }))
  return view
}

/** Read-only result grid. Only the rows in view are in the DOM. */
export const Grid = memo(function Grid({ viewKey, columns, rows, rowCount }: Props) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(() => viewOf(viewKey).scrollTop)
  const [viewHeight, setViewHeight] = useState(0)
  const [resized, setResized] = useState<Record<number, number>>(() => viewOf(viewKey).resized)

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

  const visible = []
  for (let r = first; r < last; r++) {
    const row = rows[r]
    if (!row) break
    visible.push(
      <div className="grid-row" key={r} style={{ top: r * ROW_HEIGHT, height: ROW_HEIGHT }}>
        <div className="grid-rownum" style={{ width: ROW_NUMBER_WIDTH }}>
          {r + 1}
        </div>
        {columns.map((column, c) => {
          const value = row[c]
          const className =
            'grid-cell' + (value === null ? ' is-null' : '') + (column.align === 'right' ? ' is-right' : '')
          return (
            <div className={className} key={c} style={{ width: widths[c] }}>
              {formatCell(value)}
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <div
      className="grid"
      ref={scrollerRef}
      onScroll={(e) => {
        const view = viewOf(viewKey)
        view.scrollTop = e.currentTarget.scrollTop
        view.scrollLeft = e.currentTarget.scrollLeft
        setScrollTop(view.scrollTop)
      }}
    >
      <div className="grid-header" style={{ width: totalWidth, height: HEADER_HEIGHT }}>
        <div className="grid-corner" style={{ width: ROW_NUMBER_WIDTH }} />
        {columns.map((column, c) => (
          <div className="grid-hcell" key={c} style={{ width: widths[c] }} title={`${column.name} (${column.type})`}>
            <span className="grid-hcell-text">{column.name}</span>
            <span className="grid-resizer" onPointerDown={(e) => startResize(e, c)} />
          </div>
        ))}
      </div>
      <div className="grid-body" style={{ width: totalWidth, height: rowCount * ROW_HEIGHT }}>
        {visible}
      </div>
    </div>
  )
})

/** Height a grid needs to show all its rows, for stacking several result sets. */
export function naturalGridHeight(rowCount: number): number {
  return HEADER_HEIGHT + rowCount * ROW_HEIGHT + 18
}
