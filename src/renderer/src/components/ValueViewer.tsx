import { useEffect, useMemo, useRef, useState } from 'react'
import type { CellValue, ColumnInfo, NumberShape } from '../../../shared/protocol'
import { cellText, indentedJson, isNested, pasteText, strictJson } from '../../../shared/results'
import { keyboardBack } from '../dialogs'
import { matchIn } from '../foundText'
import { SELECT_ALL_EVENT, letterOf } from '../keys'
import { mapTypes, memberType } from '../valueTypes'
import { MIN_VIEWER, keyedViewerSize, setValueView, valueView, viewerSizeWithin } from '../valueView'
import type { ViewerSize } from '../valueView'

/** How many members of a list or struct are shown before "Show more". */
const PAGE = 200

export interface ViewedValue {
  column: ColumnInfo
  /** Zero-based. */
  row: number
  value: CellValue
  /** What Find in Results was looking for as it was opened, which is marked in it. */
  wanted?: string
}

/** Whether a nested value is a map, which arrives as a list of {key, value}: its type says so, or where it has none its shape. */
const isMap = (value: CellValue, type: string, shape: NumberShape | undefined): boolean =>
  Array.isArray(value) && (mapTypes(type) !== null || (typeof shape === 'object' && 'map' in shape))

function summary(value: CellValue[] | { [key: string]: CellValue }, map: boolean): string {
  if (map) return value.length === 1 ? '1 entry' : `${Number(value.length).toLocaleString('en-US')} entries`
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

/** Whether a value that is not nested is text. A large integer or decimal arrives as text, but is a number, and is shown as one. */
const isText = (value: CellValue, shape: NumberShape | undefined): boolean => typeof value === 'string' && shape !== 'number' && shape !== 'json'

/**
 * How a value is written in the tree. Text is in double quotes, written as JSON writes it, as the grid and Copy write it:
 * so the text "42" does not look like the number 42, nor "true" like true, and empty text is there to see. A screen reader
 * reads the quotes too. A JSON member arrives as its JSON text: one that holds no object or array is shown as it is, as
 * the grid shows it. A negative zero keeps its sign, as it does when it is copied and saved.
 */
const leafText = (value: CellValue, shape: NumberShape | undefined): string => (isText(value, shape) ? JSON.stringify(value) : cellText(value, shape))

function Leaf({ value, shape }: { value: CellValue; shape: NumberShape | undefined }) {
  const kind = value === null ? 'value-null' : isText(value, shape) ? 'value-string' : 'value-scalar'
  // Text goes the way it is read, as Arabic and Hebrew do from the right. In quotes it is all on one line.
  return (
    <span className={kind} dir={kind === 'value-string' ? 'auto' : undefined}>
      {leafText(value, shape)}
    </span>
  )
}

/** A letter read from the right, as those of Hebrew, Arabic and their kin are, or a mark that has text read so. */
const FROM_RIGHT = '[\\u0590-\\u08ff\\ufb1d-\\ufdff\\ufe70-\\ufefc\\u200f\\u{10800}-\\u{10fff}\\u{1e800}-\\u{1efff}]'
const HAS_FROM_RIGHT = new RegExp(FROM_RIGHT, 'u')
/** The first letter of each line, and in the group whether it is one of those. */
const FIRST_LETTERS = new RegExp(`^[^\\p{L}\\n]*?(?:(${FROM_RIGHT})|\\p{L})`, 'gmu')

/** The longest line, and the most lines, of a text that is drawn fast with each line going its own way. */
const LONGEST_LINE = 10_000
const MOST_LINES = 20_000

/** Whether a text has lines no longer than that, and no more of them. */
function hasFewShortLines(text: string): boolean {
  let start = 0
  for (let lines = 1; lines <= MOST_LINES; lines++) {
    const end = text.indexOf('\n', start)
    if ((end === -1 ? text.length : end) - start > LONGEST_LINE) return false
    if (end === -1) return true
    start = end + 1
  }
  return false
}

/**
 * Which way a text goes: 'by line' is each line the way that line is read, by its first letter. The time that takes to
 * draw grows with the square of the length of a line and of the number of lines, up to half a minute, and is taken
 * again each time the text is wrapped anew: so a text with a very long line, or very many, goes all one way, that of
 * most of its lines. Text that is all read from the left has nothing to choose.
 */
export function wayOf(text: string): 'ltr' | 'rtl' | 'by line' {
  if (!HAS_FROM_RIGHT.test(text)) return 'ltr'
  if (hasFewShortLines(text)) return 'by line'
  let fromRight = 0
  for (const [, right] of text.matchAll(FIRST_LETTERS)) fromRight += right === undefined ? -1 : 1
  return fromRight > 0 ? 'rtl' : 'ltr'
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

/** A value inside another, with what it is called: its name, the number that SQL has for it, or in a map its key. */
interface Member {
  label: string
  /** Set for an item of a list, whose number is no part of the value. */
  isItem?: true
  value: CellValue
  /** What its column's `numbers` says of it. */
  shape: NumberShape | undefined
  /** Its type, or nothing where it has none, as in JSON. */
  type: string
  /** Whether it is inside JSON, whose arrays count from 0 in SQL as well (`j->0`), where the items of a list are counted from 1 (`l[1]`). */
  json: boolean
}

/** The first `count` of the values inside a nested one. */
function membersOf(value: CellValue[] | { [key: string]: CellValue }, { shape, type, json }: Omit<Member, 'label' | 'value'>, count = Infinity): Member[] {
  if (!Array.isArray(value)) {
    return Object.entries(value)
      .slice(0, count)
      .map(([key, child]) => ({ label: key, value: child, shape: memberShape(value, shape, key), type: memberType(type, key, value.tag), json }))
  }
  const items = value.slice(0, count)
  if (!isMap(value, type, shape)) {
    return items.map((child, place) => {
      const key = String(place)
      return { label: json ? key : String(place + 1), isItem: true, value: child, shape: memberShape(value, shape, key), type: memberType(type, key), json }
    })
  }
  return (items as { key: CellValue; value: CellValue }[]).map((entry, place) => {
    const fields = memberShape(value, shape, String(place))
    const label = leafText(entry.key, memberShape(entry, fields, 'key'))
    return { label, value: entry.value, shape: memberShape(entry, fields, 'value'), type: mapTypes(type)?.value ?? '', json }
  })
}

/** A member as it is shown: one that is JSON is read as the tree it describes. */
function readMember(member: Member): Member {
  const { value, shape } = readJsonMember(member.value, member.shape)
  return value === member.value ? member : { ...member, value, shape, type: '', json: true }
}

/** The way to the first value inside `given` that has `wanted` in it or in its name, by the places of those it is inside of. */
function wayToMatch(given: Member, wanted: string): number[] | null {
  const member = readMember(given)
  if (!isNested(member.value)) return matchIn(leafText(member.value, member.shape), wanted) ? [] : null
  for (const [place, inner] of membersOf(member.value, member).entries()) {
    const way = !inner.isItem && matchIn(inner.label, wanted) ? [] : wayToMatch(inner, wanted)
    if (way) return [place, ...way]
  }
  return null
}

/**
 * One value in the tree: a line, and under it the values inside, when it is
 * open. `way` leads to what was looked for, if that is inside it: it is then
 * open to begin with, as far as there.
 */
function Node({ member: given, way = null, depth }: { member: Member; way?: number[] | null; depth: number }) {
  const [next] = way ?? []
  const [open, setOpen] = useState(depth < 2 || next !== undefined)
  const [shown, setShown] = useState(PAGE * Math.ceil(((next ?? 0) + 1) / PAGE))
  const member = useMemo(() => readMember(given), [given])
  const { label, value, shape, type } = member
  const members = useMemo(() => (open && isNested(value) ? membersOf(value, member, shown) : []), [open, value, member, shown])
  const className = 'value-node' + (member.isItem ? ' is-item' : '')
  if (!isNested(value)) {
    return (
      <div className={className} style={{ paddingLeft: depth * 16 + 18 }}>
        <span className="value-key">{label}</span>
        <Leaf value={value} shape={shape} />
      </div>
    )
  }
  const total = Array.isArray(value) ? value.length : Object.keys(value).length
  const map = isMap(value, type, shape)
  const [before, after] = Array.isArray(value) && !map ? ['[ ', ' ]'] : ['{ ', ' }']
  return (
    <>
      <div className={className} style={{ paddingLeft: depth * 16 }}>
        <button className="value-toggle" aria-expanded={open} aria-label={`${open ? 'Collapse' : 'Expand'} ${label}`} onClick={() => setOpen(!open)}>
          {open ? '▾' : '▸'}
        </button>
        <span className="value-key">{label}</span>
        <span className="value-summary">
          {before}
          {summary(value, map)}
          {after}
        </span>
      </div>
      {members.map((inner, place) => (
        // By place, which is as good as a name: the value never changes.
        <Node key={place} member={inner} way={place === next ? way!.slice(1) : null} depth={depth + 1} />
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

/** The texts of the value in the viewer, in their order: names, keys and what they hold, or the one text it is. */
const textsIn = (body: HTMLElement): HTMLElement[] =>
  // The name at the top is of the column.
  [...body.querySelectorAll<HTMLElement>('.value-key, .value-scalar, .value-string, .value-summary, .value-null, pre.value-text')].slice(
    body.querySelector('.value-tree') ? 1 : 0
  )

/** Whether all of the value is selected, as by Select All, and not a part of it. */
function isAllSelected(body: HTMLElement, selection: Selection): boolean {
  const [first, last] = [body.querySelector('.value-key, .value-text'), textsIn(body).at(-1)]
  if (!first || !last || selection.rangeCount === 0) return false
  const selected = selection.getRangeAt(0)
  const all = document.createRange()
  all.setStart(first.firstChild ?? first, 0)
  all.setEnd(last.lastChild ?? last, (last.lastChild ?? last).textContent!.length)
  return selected.compareBoundaryPoints(Range.START_TO_START, all) <= 0 && selected.compareBoundaryPoints(Range.END_TO_END, all) >= 0
}

/** The name the stylesheet has for the match that is marked in the viewer. */
const FOUND = 'value-found'

/** Marks the first match of `wanted` in the viewer, and scrolls to it. Marked beside the text, which is copied as it is. */
function showMatch(body: HTMLElement, wanted: string): void {
  for (const element of textsIn(body)) {
    // The number of an item, and how many there are, are not in the value.
    if (element.matches('.is-item > .value-key, .value-summary')) continue
    const text = element.firstChild
    const span = text && matchIn(text.textContent!, wanted)
    if (!span) continue
    const range = document.createRange()
    range.setStart(text, span.start)
    range.setEnd(text, span.end)
    CSS.highlights?.set(FOUND, new Highlight(range))
    const [at, view] = [range.getBoundingClientRect(), body.getBoundingClientRect()]
    if (at.top < view.top || at.bottom > view.top + body.clientHeight) body.scrollTop += at.top - view.top - body.clientHeight / 3
    if (at.left < view.left || at.right > view.left + body.clientWidth) body.scrollLeft += at.left - view.left - body.clientWidth / 3
    return
  }
}

/** The column that EXPLAIN gives its plan in: boxes drawn with characters, which fall apart when their lines are wrapped. */
const PLAN_COLUMN = 'explain_value'

/** The corner of the viewer: dragged, or with the arrow keys, it makes it larger or smaller. A double click gives it its first size again. */
function Corner({ onSize }: { onSize(size: ViewerSize | null, done: boolean): void }) {
  /** Where a drag began, and how large the viewer was then. */
  const origin = useRef<{ x: number; y: number; size: ViewerSize; last: ViewerSize } | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  /** How large the viewer is, and how wide it can be, for a screen reader. */
  const [now, setNow] = useState({ ...MIN_VIEWER, most: MIN_VIEWER.width })
  const measured = (): ViewerSize => {
    const { width, height } = ref.current!.closest('dialog')!.getBoundingClientRect()
    return { width: Math.round(width), height: Math.round(height) }
  }
  const within = (size: ViewerSize): ViewerSize => viewerSizeWithin(size, { width: window.innerWidth, height: window.innerHeight })
  useEffect(() => {
    const observer = new ResizeObserver(() => setNow({ ...measured(), most: within({ width: Infinity, height: Infinity }).width }))
    observer.observe(ref.current!.closest('dialog')!)
    return () => observer.disconnect()
  }, [])
  const stop = (): void => {
    const drag = origin.current
    origin.current = null
    if (drag && drag.last !== drag.size) onSize(drag.last, true)
  }
  return (
    <div
      className="value-viewer-corner"
      ref={ref}
      role="separator"
      tabIndex={0}
      aria-label="Size of the value viewer"
      aria-valuenow={now.width}
      aria-valuemin={MIN_VIEWER.width}
      aria-valuemax={now.most}
      aria-valuetext={`${now.width} by ${now.height}`}
      title="Drag to size the viewer. Double-click for its usual size."
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        const size = measured()
        origin.current = { x: event.clientX, y: event.clientY, size, last: size }
      }}
      onPointerMove={(event) => {
        const drag = origin.current
        if (!drag) return
        // It stays in the middle of the window, so it grows as much on the other side.
        drag.last = within({ width: drag.size.width + 2 * (event.clientX - drag.x), height: drag.size.height + 2 * (event.clientY - drag.y) })
        onSize(drag.last, false)
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onDoubleClick={() => onSize(null, true)}
      onKeyDown={(event) => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
        const next = keyedViewerSize(measured(), event.key)
        if (!next) return
        event.preventDefault()
        onSize(within(next), true)
      }}
    />
  )
}

/**
 * Shows one cell's whole value: a list, struct or map as a tree that opens and
 * closes, anything else as text that is not cut off.
 */
export function ValueViewer({ viewed, onClose }: { viewed: ViewedValue; onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const { column, row, value, wanted = '' } = viewed
  const [size, setSize] = useState(() => valueView().size)
  const isPlan = column.name === PLAN_COLUMN
  const [wrap, setWrap] = useState(() => !isPlan && valueView().wrap)
  /** Why the last copy did not get on the clipboard, which the status bar says too, but behind the viewer. */
  const [notCopied, setNotCopied] = useState<string | null>(null)
  useEffect(() => window.queryWorkshop.onCopyProblem(setNotCopied), [])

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
  /** The value, or in place of a JSON column's text the tree it describes, as the top of a tree. */
  const top = useMemo(
    (): Member => ({ label: column.name, value: tree, shape, type: isNested(value) ? column.type : '', json: !isNested(value) }),
    [column, value, tree, shape]
  )
  const way = useMemo(() => (wanted !== '' && isNested(tree) ? wayToMatch(top, wanted) : null), [top, tree, wanted])
  useEffect(() => {
    if (wanted === '') return
    showMatch(bodyRef.current!, wanted)
    return () => void CSS.highlights?.delete(FOUND)
  }, [wanted])

  const copy = (): void =>
    window.queryWorkshop.copyText(pasteText(isNested(value) ? indentedJson(value, column.numbers) : cellText(value, column.numbers)))

  const text = useMemo(() => (isNested(value) ? '' : cellText(value, column.numbers)), [value, column.numbers])
  const goes = useMemo(() => wayOf(text), [text])

  const length = useMemo(() => sizeText(value, column.type), [value, column.type])

  const typeText = length === null ? column.type : `${column.type}, ${length}`
  const canWrap = !isNested(tree) && typeof value === 'string' && value !== '' && column.align !== 'right'

  return (
    <dialog
      className="value-viewer"
      ref={ref}
      // Kept as it was chosen: a smaller window shows it smaller, and a larger one has it back.
      style={size ? { width: `min(${size.width}px, 96vw)`, height: `min(${size.height}px, 96vh)` } : undefined}
      // For the key and for Edit > Copy. A part that is selected is copied as it is, and all of the value, or nothing, as by
      // the button: what is drawn of a tree is not the value, and has nothing of what is closed. What the viewer says of an
      // empty text is no part of it, and selected it leaves nothing to copy.
      onCopy={(event) => {
        const selection = window.getSelection()
        const body = bodyRef.current
        const hasPart = selection && body && !selection.isCollapsed && body.contains(selection.anchorNode) && !isAllSelected(body, selection) && selection.toString() !== ''
        if (hasPart) return
        event.preventDefault()
        copy()
      }}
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
        <span className="value-viewer-name" title={column.name} dir="auto">
          {column.name}
        </span>
        <span className="value-viewer-type" title={typeText}>
          {typeText}
        </span>
        <span className="value-viewer-row">Row {(row + 1).toLocaleString('en-US')}</span>
      </div>
      <div className="value-viewer-body" ref={bodyRef} tabIndex={0}>
        {isNested(tree) ? (
          <div className="value-tree">
            <Node member={top} way={way} depth={0} />
          </div>
        ) : value === null ? (
          <div className="value-text value-null">NULL</div>
        ) : value === '' ? (
          // Not the value, so it is not selected with it: there is nothing to copy.
          <div className="value-text value-empty">{column.type === 'BLOB' ? '(empty)' : '(empty text)'}</div>
        ) : (
          <pre
            className={'value-text' + (goes === 'by line' ? ' is-by-line' : '') + (wrap ? '' : ' is-unwrapped')}
            dir={goes === 'rtl' ? 'rtl' : undefined}
          >
            {text}
          </pre>
        )}
      </div>
      <div className="value-viewer-foot">
        {canWrap && (
          <label className="value-viewer-wrap">
            <input
              type="checkbox"
              checked={wrap}
              onChange={(event) => {
                setWrap(event.target.checked)
                // A plan is never wrapped to begin with, so what is chosen for one is for that one.
                if (!isPlan) setValueView({ wrap: event.target.checked })
              }}
            />
            Wrap
          </label>
        )}
        <span className="value-viewer-said" role="status">
          {notCopied !== null && `Nothing was copied: ${notCopied}.`}
        </span>
        <button className="dialog-button" onClick={copy}>Copy</button>
        <button className="dialog-button" onClick={() => ref.current?.close()}>
          Close
        </button>
      </div>
      <Corner
        onSize={(next, done) => {
          setSize(next)
          if (done) setValueView({ size: next })
        }}
      />
    </dialog>
  )
}
