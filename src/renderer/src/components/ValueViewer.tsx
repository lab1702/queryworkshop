import { useEffect, useMemo, useRef, useState } from 'react'
import type { CellValue, ColumnInfo } from '../../../shared/protocol'
import { cellText, indentedJson, isNested } from '../../../shared/results'

/** How many members of a list or struct are shown before "Show more". */
const PAGE = 200

export interface ViewedValue {
  column: ColumnInfo
  /** Zero-based. */
  row: number
  value: CellValue
}

function summary(value: CellValue[] | { [key: string]: CellValue }): string {
  if (Array.isArray(value)) return value.length === 1 ? '1 item' : `${value.length.toLocaleString('en-US')} items`
  const count = Object.keys(value).length
  return count === 1 ? '1 field' : `${count.toLocaleString('en-US')} fields`
}

function Leaf({ value }: { value: CellValue }) {
  if (value === null) return <span className="value-null">NULL</span>
  if (typeof value === 'string') return <span className="value-string">{value}</span>
  // As it is copied and saved: a negative zero keeps its sign.
  return <span className="value-scalar">{cellText(value)}</span>
}

/** One value in the tree: a line, and under it the values inside, when it is open. */
function Node({ label, value, depth }: { label: string; value: CellValue; depth: number }) {
  const [open, setOpen] = useState(depth < 2)
  const [shown, setShown] = useState(PAGE)
  if (!isNested(value)) {
    return (
      <div className="value-node" style={{ paddingLeft: depth * 16 + 18 }}>
        <span className="value-key">{label}</span>
        <Leaf value={value} />
      </div>
    )
  }
  const entries: [string, CellValue][] = open
    ? Array.isArray(value)
      ? value.slice(0, shown).map((item, index) => [String(index), item])
      : Object.entries(value).slice(0, shown)
    : []
  const total = Array.isArray(value) ? value.length : Object.keys(value).length
  return (
    <>
      <div className="value-node" style={{ paddingLeft: depth * 16 }}>
        <button className="value-toggle" aria-expanded={open} aria-label={`${open ? 'Collapse' : 'Expand'} ${label}`} onClick={() => setOpen(!open)}>
          {open ? '▾' : '▸'}
        </button>
        <span className="value-key">{label}</span>
        <span className="value-summary">
          {Array.isArray(value) ? '[ ' : '{ '}
          {summary(value)}
          {Array.isArray(value) ? ' ]' : ' }'}
        </span>
      </div>
      {entries.map(([key, child]) => (
        <Node key={key} label={key} value={child} depth={depth + 1} />
      ))}
      {open && total > shown && (
        <div className="value-node" style={{ paddingLeft: (depth + 1) * 16 + 18 }}>
          <button className="value-more" onClick={() => setShown(shown + PAGE)}>
            Show {Math.min(PAGE, total - shown).toLocaleString('en-US')} more of {(total - shown).toLocaleString('en-US')}
          </button>
        </div>
      )}
    </>
  )
}

/**
 * Whether a key press in the viewer closes it. Enter closes what Enter opened,
 * wherever the keyboard is, except on a button, which Enter presses. A key
 * still held down from opening the viewer does not count.
 */
export function closesViewer(
  event: { key: string; repeat: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean },
  onButton: boolean
): boolean {
  return event.key === 'Enter' && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !onButton
}

/**
 * Shows one cell's whole value: a list, struct or map as a tree that opens and
 * closes, anything else as text that is not cut off.
 */
export function ValueViewer({ viewed, onClose }: { viewed: ViewedValue; onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const { column, row, value } = viewed

  useEffect(() => {
    const dialog = ref.current!
    if (!dialog.open) dialog.showModal()
    // The keyboard goes to the value, so the arrow keys, Page Down and Space scroll a long
    // one at once. Enter still closes the viewer from there: see `closesViewer`.
    bodyRef.current?.focus()
  }, [])

  // A JSON column arrives as text; it is shown as the tree it describes.
  const tree = useMemo((): CellValue => {
    if (isNested(value)) return value
    if (typeof value === 'string' && column.type === 'JSON') {
      try {
        // A number too large or too precise for JavaScript is shown as it was written.
        const exact = (_key: string, parsed: unknown, context?: { source?: string }): unknown =>
          typeof parsed === 'number' && context?.source !== undefined && String(parsed) !== context.source
            ? context.source
            : parsed
        const parsed = JSON.parse(value, exact as (key: string, value: unknown) => unknown) as CellValue
        if (isNested(parsed)) return parsed
      } catch {
        // Not JSON after all: shown as text.
      }
    }
    return null
  }, [value, column.type])

  // A JSON column is copied as its own text, not as the tree read from it.
  const copy = (): void => window.querywright.copyText(isNested(value) ? indentedJson(value) : cellText(value))

  return (
    <dialog
      className="value-viewer"
      ref={ref}
      onClose={onClose}
      onKeyDown={(event) => {
        if (!closesViewer(event, (event.target as HTMLElement).closest('button') !== null)) return
        event.preventDefault()
        ref.current?.close()
      }}
      aria-label={`Value of ${column.name}, row ${row + 1}`}
    >
      <div className="value-viewer-head">
        <span className="value-viewer-name">{column.name}</span>
        <span className="value-viewer-type">{column.type}</span>
        <span className="value-viewer-row">Row {(row + 1).toLocaleString('en-US')}</span>
      </div>
      <div className="value-viewer-body" ref={bodyRef} tabIndex={0}>
        {isNested(tree) ? (
          <div className="value-tree">
            <Node label={column.name} value={tree} depth={0} />
          </div>
        ) : value === null ? (
          <div className="value-text value-null">NULL</div>
        ) : (
          <pre className="value-text">{cellText(value)}</pre>
        )}
      </div>
      <div className="value-viewer-foot">
        <button onClick={copy}>Copy</button>
        <button onClick={() => ref.current?.close()}>
          Close
        </button>
      </div>
    </dialog>
  )
}
