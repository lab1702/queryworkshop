import { useEffect, useMemo, useRef, useState } from 'react'
import type { CellValue, ColumnInfo, NumberShape } from '../../../shared/protocol'
import { cellText, indentedJson, isNested, pasteText, strictJson } from '../../../shared/results'
import { keyboardBack } from '../dialogs'
import { SELECT_ALL_EVENT, letterOf } from '../keys'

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
  if (typeof value === 'string') {
    // A large integer or decimal arrives as text, but is a number, and is shown as one. A JSON
    // member arrives as its JSON text: one that holds no object or array is shown as it is, as
    // the grid shows it.
    if (shape === 'number' || shape === 'json') return <span className="value-scalar">{value}</span>
    // Text is in double quotes, written as JSON writes it, as the grid and Copy write it: so the
    // text "42" does not look like the number 42, nor "true" like true, and empty text is there
    // to see. A screen reader reads the quotes too.
    return <span className="value-string">{JSON.stringify(value)}</span>
  }
  // As it is copied and saved: a negative zero keeps its sign.
  return <span className="value-scalar">{cellText(value)}</span>
}

/**
 * Reads a JSON column's text as the tree it describes, with the shape that
 * says which members are numbers. A number too large or too precise for
 * JavaScript is kept as it was written, as text, and the shape is what still
 * shows it as a number rather than as text.
 */
export function parseJsonTree(text: string): { tree: CellValue; shape: NumberShape | undefined } {
  // The keys, in the object or array that holds them, whose numbers were kept as written.
  const exact = new WeakMap<object, Set<string>>()
  let exactCount = 0
  const reviver = function (this: object, key: string, parsed: unknown, context?: { source?: string }): unknown {
    if (typeof parsed !== 'number' || context?.source === undefined || String(parsed) === context.source) return parsed
    const keys = exact.get(this) ?? new Set<string>()
    keys.add(key)
    exact.set(this, keys)
    exactCount++
    return context.source
  }
  // Read as strict JSON: DuckDB's own may hold NaN or Infinity, or end a list with a comma, which
  // JavaScript's parser refuses. Such a number is then shown in quotes, as the grid shows it.
  const tree = JSON.parse(strictJson(text), reviver as (key: string, value: unknown) => unknown) as CellValue
  // Nearly every JSON value has no such number, and then there is no need to walk the tree again.
  if (exactCount === 0) return { tree, shape: undefined }
  const shapeOf = (value: CellValue): NumberShape | undefined => {
    if (!isNested(value)) return undefined
    const marked = exact.get(value)
    const fields: [string, NumberShape][] = []
    for (const [key, member] of Array.isArray(value) ? value.map((item, place) => [String(place), item] as const) : Object.entries(value)) {
      const shape = marked?.has(key) ? 'number' : shapeOf(member)
      if (shape !== undefined) fields.push([key, shape])
    }
    // A struct's numbers can be listed by place, which is how a list's own are told apart here.
    // Object.fromEntries makes a member named __proto__ a field like any other.
    return fields.length > 0 ? { struct: Object.fromEntries(fields) } : undefined
  }
  return { tree, shape: shapeOf(tree) }
}

/**
 * A JSON member of a list, struct or map, which arrives as its JSON text, read as the tree it
 * describes, as a JSON column is. Any other member, and JSON that holds no object or array, is
 * left as it is.
 */
export function readJsonMember(value: CellValue, shape: NumberShape | undefined): { value: CellValue; shape: NumberShape | undefined } {
  if (shape !== 'json' || typeof value !== 'string') return { value, shape }
  try {
    const parsed = parseJsonTree(value)
    if (isNested(parsed.tree)) return { value: parsed.tree, shape: parsed.shape }
  } catch {
    // Not JSON after all: shown as text.
  }
  return { value, shape }
}

/**
 * One value in the tree: a line, and under it the values inside, when it is
 * open. `shape` is what its column's `numbers` says of it. `json` says that it
 * is inside JSON, whose arrays count from 0 in SQL as well (`j->0`), where the
 * items of a list are counted from 1 (`l[1]`).
 */
function Node({ label, value: given, shape: givenShape, json, depth }: { label: string; value: CellValue; shape: NumberShape | undefined; json: boolean; depth: number }) {
  const [open, setOpen] = useState(depth < 2)
  const [shown, setShown] = useState(PAGE)
  const { value, shape } = useMemo(() => readJsonMember(given, givenShape), [given, givenShape])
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
  // A nested value that is not the one given was read from the text of a JSON member.
  const inJson = json || value !== given
  /** What a member is called: its name, or the number that SQL has for it. */
  const labelOf = (key: string): string => (Array.isArray(value) && !inJson ? String(Number(key) + 1) : key)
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
        <Node key={key} label={labelOf(key)} value={child} shape={memberShape(value, shape, key)} json={inJson} depth={depth + 1} />
      ))}
      {open && total > shown && (
        <div className="value-node" style={{ paddingLeft: (depth + 1) * 16 + 18 }}>
          <button
            className="value-more"
            onClick={(event) => {
              // The last page takes this button away, and the keyboard with it: it goes to the value
              // first, as when the viewer opened, so that Page Down and Enter still reach the viewer.
              if (total <= shown + PAGE) {
                event.currentTarget.closest<HTMLElement>('.value-viewer-body')?.focus({ preventScroll: true })
              }
              setShown(shown + PAGE)
            }}
          >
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
 * How long a text or a BLOB is, for beside its type: a text of only spaces does not show it. Characters are counted as
 * length() in DuckDB counts them, so an emoji put together from others is more than one, and bytes as octet_length()
 * does. Null for a value of any other type.
 */
export function sizeText(value: CellValue, type: string): string | null {
  if (typeof value !== 'string' || (type !== 'VARCHAR' && type !== 'BLOB')) return null
  let count = value.length
  for (let at = 0; at < value.length; at++) {
    const code = value.charCodeAt(at)
    // A BLOB arrives as DuckDB writes it, where a byte that is not a plain character is \xNN, a backslash included.
    if (type === 'BLOB') count -= code === 0x5c ? 3 : 0
    // The first half of a character that takes two places in a JavaScript string.
    else if (code >= 0xd800 && code <= 0xdbff) count--
  }
  const unit = type === 'BLOB' ? 'byte' : 'character'
  return `${count.toLocaleString('en-US')} ${unit}${count === 1 ? '' : 's'}`
}

/**
 * Shows one cell's whole value: a list, struct or map as a tree that opens and
 * closes, anything else as text that is not cut off.
 */
export function ValueViewer({ viewed, onClose }: { viewed: ViewedValue; onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const { column, row, value } = viewed

  // Only the value: the browser's own Select All takes the page's text, and with it what is around the value.
  const selectAll = (event: { preventDefault(): void }): void => {
    event.preventDefault()
    if (bodyRef.current) window.getSelection()?.selectAllChildren(bodyRef.current)
  }
  useEffect(() => {
    const dialog = ref.current!
    dialog.addEventListener(SELECT_ALL_EVENT, selectAll)
    return () => dialog.removeEventListener(SELECT_ALL_EVENT, selectAll)
  }, [])

  useEffect(() => {
    const dialog = ref.current!
    if (!dialog.open) dialog.showModal()
    // The keyboard goes to the value, so the arrow keys, Page Down and Space scroll a long
    // one at once. Enter still closes the viewer from there: see `closesViewer`.
    bodyRef.current?.focus()
  }, [])

  // A JSON column arrives as text; it is shown as the tree it describes.
  const { tree, shape } = useMemo((): { tree: CellValue; shape: NumberShape | undefined } => {
    if (isNested(value)) return { tree: value, shape: column.numbers }
    if (typeof value === 'string' && column.type === 'JSON') {
      try {
        const parsed = parseJsonTree(value)
        if (isNested(parsed.tree)) return parsed
      } catch {
        // Not JSON after all: shown as text.
      }
    }
    return { tree: null, shape: undefined }
  }, [value, column.type, column.numbers])

  // A JSON column is copied as its own text, not as the tree read from it. A nested value
  // is copied with the numbers in it as numbers, as the grid copies it.
  const copy = (): void =>
    window.queryWorkshop.copyText(pasteText(isNested(value) ? indentedJson(value, column.numbers) : cellText(value, column.numbers)))

  const size = useMemo(() => sizeText(value, column.type), [value, column.type])

  return (
    <dialog
      className="value-viewer"
      ref={ref}
      onClose={() => {
        onClose()
        keyboardBack()
      }}
      onKeyDown={(event) => {
        const held = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
        if (held && letterOf(event.nativeEvent) === 'a') return selectAll(event)
        if (!closesViewer(event, (event.target as HTMLElement).closest('button') !== null)) return
        event.preventDefault()
        ref.current?.close()
      }}
      aria-label={`Value of ${column.name}, row ${row + 1}`}
    >
      <div className="value-viewer-head">
        <span className="value-viewer-name">{column.name}</span>
        <span className="value-viewer-type">{size === null ? column.type : `${column.type}, ${size}`}</span>
        <span className="value-viewer-row">Row {(row + 1).toLocaleString('en-US')}</span>
      </div>
      <div className="value-viewer-body" ref={bodyRef} tabIndex={0}>
        {isNested(tree) ? (
          <div className="value-tree">
            <Node label={column.name} value={tree} shape={shape} json={!isNested(value)} depth={0} />
          </div>
        ) : value === null ? (
          <div className="value-text value-null">NULL</div>
        ) : value === '' ? (
          // Not the value, so it is not selected with it: there is nothing to copy.
          <div className="value-text value-empty">{column.type === 'BLOB' ? '(empty)' : '(empty text)'}</div>
        ) : (
          <pre className="value-text">{cellText(value, column.numbers)}</pre>
        )}
      </div>
      <div className="value-viewer-foot">
        <button className="dialog-button" onClick={copy}>Copy</button>
        <button className="dialog-button" onClick={() => ref.current?.close()}>
          Close
        </button>
      </div>
    </dialog>
  )
}
