import { useEffect, useLayoutEffect, useReducer, useRef, useSyncExternalStore } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { CellValue } from '../../../shared/protocol'
import { keyHint, letterOf } from '../keys'
import { isMac } from '../platform'
import { searchResult } from '../resultSearch'
import type { FoundPlace, ResultSearch } from '../resultSearch'
import type { ResultSet } from '../state/model'
import { gridViews, rowStore, watchSelections } from '../state/rows'
import { matchIn, pieceAround } from '../foundText'
import { activeCell, wholeText } from './Grid'

const NO_ROWS: never[] = []
/** How much of a value is read out as it is found, before and after the match. */
const READ_BEFORE = 30
const READ_AFTER = 70

/** The part of a value to read out: around the first match, which may be far into it. */
function readOut(text: string, wanted: string): string {
  const { before, match, after } = pieceAround(text, matchIn(text, wanted) ?? { start: 0, end: 0 }, READ_BEFORE, READ_AFTER)
  return before + match + after
}

/** What the bar is asked for: to take the keyboard, or with `way` to go to the next match (1) or the previous one (-1). */
export interface FindRequest {
  way?: 1 | -1
}

/** Whether a key goes to the next match, or with Shift to the one before: F3, and on macOS Cmd+G as well. */
export function goesToMatch(event: ReactKeyboardEvent): boolean {
  if (event.ctrlKey || event.altKey) return false
  return event.metaKey ? isMac() && letterOf(event.nativeEvent) === 'g' : event.key === 'F3'
}

/**
 * How a search stands, for the bar: which match of how many, and of what, where that is not all of the result.
 * `place` is which match the active cell was taken to, or 0 when it is not at one. The count is only said once it is whole: a screen reader reads each change.
 */
export function foundText(
  { done, total, place }: { done: boolean; total: number; place: number },
  result: Pick<ResultSet, 'done' | 'rowCount' | 'truncated' | 'truncatedBy' | 'partial'>
): string {
  if (!done) return 'Searching…'
  const count = total.toLocaleString('en-US')
  const found = total === 0 ? 'No matches' : place > 0 ? `${place.toLocaleString('en-US')} of ${count}` : `${count} ${total === 1 ? 'match' : 'matches'}`
  if (result.truncated || result.partial) return `${found} in the first ${result.rowCount.toLocaleString('en-US')} rows`
  return result.done ? found : `${found} so far`
}

/**
 * The place the search goes on from: the active cell, or the name of a column when all of one column is selected. With
 * nothing selected it is `last`, the match gone to last: in a grid without rows there is nothing to select.
 */
function placeNow(key: string, last: FoundPlace | null): FoundPlace {
  const selection = gridViews.get(key)?.selection
  if (!selection) return last ?? { row: -1, column: -1 }
  if (selection.allRows && selection.anchor.column === selection.focus.column) return { row: -1, column: selection.focus.column }
  return activeCell(selection)
}

/**
 * Find in Results: searches the rows of one grid for what is typed, and takes its active cell from match to match
 * while the keyboard stays in the box.
 */
export function FindBar({ result, text, asked, onText, onGo, onClose }: {
  result: ResultSet
  text: string
  /** A new object for each request. */
  asked: FindRequest
  onText(text: string): void
  onGo(place: FoundPlace): void
  onClose(): void
}) {
  const box = useRef<HTMLInputElement>(null)
  const [, draw] = useReducer((count: number) => count + 1, 0)
  const search = useRef<ResultSearch | null>(null)
  const searched = useRef<{ rows: unknown; text: string } | null>(null)
  /** The match gone to last. */
  const at = useRef<FoundPlace | null>(null)
  /** Where to go once the search has got there. */
  const wanted = useRef<{ way: 1 | -1; here: boolean } | null>(null)
  const { key, columns } = result
  const rows: CellValue[][] = rowStore.get(key) ?? NO_ROWS
  // Drawn again as the active cell is taken elsewhere, which is then no longer the match gone to.
  useSyncExternalStore(watchSelections, () => gridViews.get(key)?.selection)

  const go = (way: 1 | -1, here = false): void => {
    const found = search.current?.nextFrom(placeNow(key, at.current), way, here)
    wanted.current = found === undefined && search.current ? { way, here } : null
    if (found) {
      at.current = found
      onGo(found)
    }
    draw()
  }
  const latestGo = useRef(go)
  latestGo.current = go

  useEffect(() => {
    const narrows = searched.current?.rows === rows && text.toLowerCase().includes(searched.current.text.toLowerCase()) ? search.current : null
    at.current = null
    search.current = null
    searched.current = null
    if (text !== '') {
      const begun = searchResult(columns, rows, text, placeNow(key, null).row, () => {
        if (wanted.current) latestGo.current(wanted.current.way, wanted.current.here)
        else draw()
      }, narrows ?? undefined)
      search.current = begun
      searched.current = { rows, text }
      begun.start()
      return () => begun.stop()
    }
    wanted.current = null
    draw()
    return undefined
  }, [key, columns, rows, text])
  // Rows that have come since are searched too.
  useEffect(() => search.current?.start(), [result.rowCount])

  useLayoutEffect(() => {
    if (asked.way) return
    box.current?.focus()
    box.current?.select()
  }, [asked])
  // After the search is begun, which for another grid than before is anew.
  useEffect(() => {
    if (asked.way) latestGo.current(asked.way)
  }, [asked])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing) return
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey
    if (event.key === 'Escape' && plain && !event.shiftKey) onClose()
    else if (goesToMatch(event) || (plain && event.key === 'Enter' && event.target === box.current)) {
      go(event.shiftKey ? -1 : 1)
    } else return
    event.preventDefault()
  }

  const now = search.current
  const here = placeNow(key, at.current)
  const isAt = at.current !== null && at.current.row === here.row && at.current.column === here.column
  const place = now?.done() && at.current && isAt ? now.placeOf(at.current) : 0
  const status = now ? foundText({ done: now.done(), total: now.total(), place }, result) : ''
  const more = result.truncated && status !== '' ? `. The result was cut off at the ${result.truncatedBy === 'memory' ? 'memory' : 'row'} limit, and the rest of its rows cannot be searched.` : ''
  const value = at.current && at.current.row >= 0 ? rows[at.current.row]?.[at.current.column] : undefined
  const button = (label: string, keys: string, glyph: string, run: () => void): React.JSX.Element => (
    // The keyboard stays in the box, as it does in the find box of the editor.
    <button className="icon-button" title={`${label} (${keys})`} aria-label={label} onMouseDown={(event) => event.preventDefault()} onClick={run}>
      {glyph}
    </button>
  )
  return (
    <div className="find-bar" role="search" aria-label="Find in results" onKeyDown={onKeyDown}>
      <input
        ref={box}
        type="text"
        value={text}
        aria-label="Find in results"
        placeholder="Find in results"
        title="Finds this in the cells and the column names, whatever the case"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          wanted.current = { way: 1, here: true }
          onText(event.target.value)
        }}
      />
      {/* There also while it is empty: what then comes into it is read out. */}
      <span className="find-count" role="status" title={status + more}>
        {status}
        {place > 0 && at.current && (
          <span className="find-where">
            {`, ${at.current.row < 0 ? 'column name' : `row ${at.current.row + 1}`}, ${columns[at.current.column].name}`}
            {value === undefined ? '' : `: ${readOut(wholeText(value, columns[at.current.column].numbers), text)}`}
          </span>
        )}
      </span>
      {button('Previous Match', keyHint('Shift+Enter'), '↑', () => go(-1))}
      {button('Next Match', 'Enter', '↓', () => go(1))}
      {button('Close', 'Escape', '×', onClose)}
    </div>
  )
}
