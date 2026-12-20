import { useEffect, useMemo, useRef, useState } from 'react'
import type { CellValue, ColumnInfo, NumberShape } from '../../../shared/protocol'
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

/**
 * The shape of the member `key` of `value`, a nested value of `shape`: what
 * its column's `numbers` says of that member, as the clipboard and saved
 * files read it.
 */
export function memberShape(value: CellValue, shape: NumberShape | undefined, key: string): NumberShape | undefined {
  if (typeof shape !== 'object' || !isNested(value)) return undefined
  if (Array.isArray(value)) {
    if ('list' in shape) return shape.list
    // A struct whose fields have no names arrives as a list of them, and its numbers are listed by their place.
    if ('struct' in shape) return Object.hasOwn(shape.struct, key) ? shape.struct[key] : undefined
    if ('map' in shape) {
      // A map arrives as a list of {key, value}, which is a struct of those two.
      const fields: { [field: string]: NumberShape } = {}
      if (shape.map.key) fields.key = shape.map.key
      if (shape.map.value) fields.value = shape.map.value
      return { struct: fields }
    }
    return undefined
  }
  if ('struct' in shape) return Object.hasOwn(shape.struct, key) ? shape.struct[key] : undefined
  if ('union' in shape && key === 'value' && typeof value.tag === 'string') {
    return Object.hasOwn(shape.union, value.tag) ? shape.union[value.tag] : undefined
  }
  return undefined
}

function Leaf({ value, shape }: { value: CellValue; shape: NumberShape | undefined }) {
  if (value === null) return <span className="value-null">NULL</span>
  // A large integer or decimal arrives as text, but is a number, and is shown as one.
  if (typeof value === 'string' && shape !== 'number') return <span className="value-string">{value}</span>
  // As it is copied and saved: a negative zero keeps its sign.
  return <span className="value-scalar">{cellText(value)}</span>
}

/**
 * One value in the tree: a line, and under it the values inside, when it is
 * open. `shape` is what its column's `numbers` says of it.
 */
function Node({ label, value, shape, depth }: { label: string; value: CellValue; shape: NumberShape | undefined; depth: number }) {
  const [open, setOpen] = useState(depth < 2)
  const [shown, setShown] = useState(PAGE)
  if (!isNested(value)) {
    return (
      <div className="value-node" style={{ paddingLeft: depth * 16 + 18 }}>
        <span className="value-key">{label}</span>
        <Leaf value={value} shape={shape} />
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
        <Node key={key} label={key} value={child} shape={memberShape(value, shape, key)} depth={depth + 1} />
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

  // A JSON column is copied as its own text, not as the tree read from it. A nested value
  // is copied with the numbers in it as numbers, as the grid copies it.
  const copy = (): void =>
    window.querywright.copyText(isNested(value) ? indentedJson(value, column.numbers) : cellText(value, column.numbers))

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
            {/* A tree read from a JSON column's text holds real numbers already, and no shape speaks of it. */}
            <Node label={column.name} value={tree} shape={isNested(value) ? column.numbers : undefined} depth={0} />
          </div>
        ) : value === null ? (
          <div className="value-text value-null">NULL</div>
        ) : (
          <pre className="value-text">{cellText(value, column.numbers)}</pre>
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
