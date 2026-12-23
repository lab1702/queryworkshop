import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, UIEvent as ReactUIEvent } from 'react'
import { flushSync } from 'react-dom'
import { FIND_EVENT, GO_TO_CELL_EVENT, SELECT_ALL_EVENT, asksForMenu, keyHint, letterOf } from '../keys'
import type { ScriptPlace } from '../../../shared/protocol'
import { MEMORY_FULL, MEMORY_ROOM, ONLY_ROWS_SHOWN, pasteText, resultText } from '../../../shared/results'
import type { LogMessage, QueryTab, ResultPane, ResultSet } from '../state/model'
import type { GridCell } from '../state/rows'
import { gridViews, hasUsedGrid, rowStore, keepUsedGrid, usedResult } from '../state/rows'
import { aroundLine, linkedLines } from '../places'
import { findTextOf, keepFindText } from '../findTexts'
import { selectAllIn } from '../modalDialog'
import { clipboardEol } from '../platform'
import { ContextMenu } from './ContextMenu'
import type { MenuItem, MenuState } from './ContextMenu'
import { FindBar, goesToMatch } from './FindBar'
import type { FindRequest } from './FindBar'
import { gridOf as gridIn } from '../panes'
import { resultNumber } from '../resultNames'
import { timeTaken } from '../runSummary'
import { Grid, naturalGridHeight } from './Grid'
import { textIsSelected } from './ObjectExplorer'
import { PlaceLink } from './PlaceLink'
import { PlanView } from './PlanView'
import { ValueViewer } from './ValueViewer'
import type { ViewedValue } from './ValueViewer'

/** What each of many grids has at the least, if it has rows for it: the pane then scrolls anyway. */
const STACKED_GRID_HEIGHT = 260
/** What each of two or three has at the least, so that they all show in a pane of the usual height: the header and three rows. */
const FEW_GRIDS = 3
const LEAST_GRID_HEIGHT = 90
/** The line that says a result was cut off, which takes its room from the grid above it. Among several grids it is never more than one line. */
const CUT_OFF_HEIGHT = 25
const NO_ROWS: never[] = []

interface Props {
  tab: QueryTab
  onPane(pane: ResultPane): void
  /** Save Results As, for one result. */
  onSave(result: ResultSet): void
  /** Something asked of a grid could not be done; `text` says what, for the status bar. */
  onProblem?(text: string): void
  /** An error's line was chosen, to go to its place in the script. */
  onPlace?(place: ScriptPlace): void
  /** Set while the window has nothing in it: shows the Open dialog, for a user who has yet to begin. */
  onOpen?(): void
}

/**
 * The tab a key moves to from the one at `index` of `count`, or -1 when the
 * key does not move. The arrows go round from the last tab to the first.
 */
export function tabTarget(count: number, index: number, key: string): number {
  if (key === 'ArrowRight') return (index + 1) % count
  if (key === 'ArrowLeft') return (index + count - 1) % count
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  return -1
}

/** Where focus is, as the results pane sees it: in the pane, on nothing (the page itself), or somewhere else. */
export type FocusPlace = 'pane' | 'none' | 'elsewhere'

/**
 * Where to put focus after the pane has changed: in the grid it belongs in, on the tab that is
 * showing, or nowhere (null) to leave it be. `hasGrid` says whether that grid is there: the one in
 * the place of the grid used last, which a script may bring only after others, or else the first.
 *
 * A run empties the results, and the grid that had focus goes with them: focus then falls to
 * the page, where the arrows and Ctrl+C do nothing. `lost` says that this has just happened;
 * `waiting` that it did before, and the pane is holding focus on its tab for the grid to come.
 * Focus that is anywhere else, the editor above all, is never taken.
 */
export function regainedFocus(
  lost: boolean,
  waiting: boolean,
  now: FocusPlace,
  hasGrid: boolean
): 'grid' | 'tab' | null {
  if (now === 'elsewhere') return null
  if (now === 'none') return lost || waiting ? (hasGrid ? 'grid' : 'tab') : null
  return waiting && hasGrid ? 'grid' : null
}

/**
 * How far each pane is scrolled, so that it comes back as it was left, as each grid in it does. Kept by
 * the first thing the pane shows: that stays the same object while the run adds more, the next run
 * brings another, and once it is let go of nothing is kept here either.
 */
const paneScroll = new WeakMap<object, number>()

/**
 * The runs, by their first message, whose messages the user has scrolled away from the end of, to read them: from then
 * on they are left where they are.
 */
const readBack = new WeakSet<object>()
/** The runs whose first error has been brought into view, which is done once. */
const errorShown = new WeakSet<object>()

/** What the scroll position of `pane` is kept by, if it shows anything. */
export function scrollOwner(tab: Pick<QueryTab, 'results' | 'messages' | 'plans' | 'earlierPlans'>, pane: ResultPane): object | undefined {
  if (pane === 'messages') return tab.messages[0]
  if (pane === 'plan') return (tab.earlierPlans ?? tab.plans)[0]
  // A result is a new object for each batch of its rows; how its grid was left is not.
  return tab.results.length > 0 ? gridViews.get(tab.results[0].key) : undefined
}

/**
 * The heights of several grids in a pane with `room` for them. The small ones have all that their rows need, and the
 * others share what is left, but none has less than the least there is for that many: then the pane scrolls.
 */
export function stackedHeights(results: Pick<ResultSet, 'rowCount' | 'truncated'>[], room: number): number[] {
  const sizes = results.map(({ rowCount, truncated }) => {
    const natural = naturalGridHeight(rowCount)
    const least = results.length > FEW_GRIDS ? STACKED_GRID_HEIGHT : LEAST_GRID_HEIGHT + (truncated ? CUT_OFF_HEIGHT : 0)
    return { natural, least: Math.min(natural, least) }
  })
  /** The heights when no grid has more than `most`, but for what it has at the least. */
  const upTo = (most: number): number[] => sizes.map(({ natural, least }) => Math.max(least, Math.min(natural, most)))
  // The most each can have for all of them to fit, found by halving.
  let low = 0
  let high = Math.max(0, Math.floor(room))
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (upTo(middle).reduce((sum, height) => sum + height, 0) <= room) low = middle
    else high = middle - 1
  }
  return upTo(low)
}

/**
 * What is said under the grid of a result that was cut off, where whoever reads or
 * copies the grid sees it. Only a result whose query can be run again can be saved whole, which one that
 * changes something cannot (see `ResultSource.changes`).
 */
export function cutOffNote(result: Pick<ResultSet, 'rowCount' | 'source' | 'truncatedBy'>): string {
  const shown = `only the first ${result.rowCount.toLocaleString('en-US')} rows are here`
  // What cannot be run again for its rows is not said to be: see `ONLY_ROWS_SHOWN`.
  const advice = result.source?.changes ? ` ${ONLY_ROWS_SHOWN}` : result.source ? ` ${MEMORY_ROOM}` : ''
  const rows =
    result.truncatedBy === 'memory'
      ? `Cut off at the memory limit: ${shown}, as ${MEMORY_FULL}.${advice}`
      : `Cut off at the row limit: ${shown}.`
  if (!result.source || result.source.changes) return rows
  return (
    `${rows} To save all of them, use Save Results As with a name that ends in .parquet, which runs the query again, ` +
    "or for a CSV file run COPY (your query) TO 'folder/file.csv'."
  )
}

/** What is said in the place of the grids while there are none. */
export function noResultsText({ status, planOnly }: Pick<QueryTab, 'status' | 'planOnly'>): string {
  if (status === 'running') return planOnly ? 'Estimating plan…' : 'Executing query…'
  // An estimated plan executes nothing, so the query is still to be executed.
  if (status === 'idle' || planOnly) return 'Press F5 to execute the query.'
  if (status === 'error') return 'The query completed with errors. See Messages.'
  if (status === 'cancelled') return 'The query was cancelled. See Messages.'
  return 'The query was executed and gave no result to show. See Messages.'
}

/** What a screen reader calls a grid. */
export function resultName(index: number, count: number, running: boolean): string {
  const number = resultNumber(index, count, running)
  return number ? resultText(number).replace('r', 'R') : 'Query result'
}

/**
 * One message. An error whose place is known goes there from its "LINE 3", or by a double click as in SSMS, and what is
 * said of a cancel goes to the statement from the line it names. The count of a statement's rows goes to its statement
 * from the line that is put after it, where there is more than one count, and not by a double click, which selects the
 * number as it does in any text: `counted` is then which it is. Of those only the first is a stop of the Tab key, and
 * the arrows go between them, as a script may have hundreds. Of statements that a message names together, each line goes to its own.
 */
const Message = memo(function Message({ message, counted, onPlace }: { message: LogMessage; counted?: 'first' | 'later'; onPlace?(place: ScriptPlace): void }) {
  const { text } = message
  const isError = message.severity === 'error'
  const isCount = isCountWithPlace(message)
  const place = isCount && !counted ? undefined : message.place
  const className = 'message' + (isError ? ' is-error' : '') + (isCount ? ' is-count' : '') + (message.drawn ? ' is-drawn' : '')
  if (message.places && onPlace) {
    return (
      <pre className={className}>
        {linkedLines(text, message.places).map((piece, index) =>
          piece.place ? <PlaceLink text={piece.text} onGo={() => onPlace(piece.place!)} key={index} /> : piece.text
        )}
      </pre>
    )
  }
  if (!place || !onPlace) return <pre className={className}>{text}</pre>
  const [before, line, after] = isCount ? [`${text} `, `line ${place.line}`, ''] : aroundLine(text, place)
  return (
    <pre className={className} onDoubleClick={isError ? () => onPlace(place) : undefined}>
      {before}
      {line !== '' && (
        <PlaceLink text={line} isStop={counted !== 'later'} onGo={() => onPlace(place)} onArrow={counted ? toNextCount : undefined} />
      )}
      {after}
    </pre>
  )
})

/** Whether a message is the count of a statement in a script of several. That names no line, and any other text with a place does. */
const isCountWithPlace = ({ severity, text, place }: LogMessage): boolean =>
  severity === 'info' && place !== undefined && !text.toLowerCase().includes(`line ${place.line}`)

/** Goes from the line of one count to that of the next or the one before, if there is one. */
function toNextCount(event: ReactKeyboardEvent<HTMLElement>): void {
  const lines = [...(event.currentTarget.closest('.messages-body')?.querySelectorAll<HTMLElement>('.message.is-count .message-place') ?? [])]
  const next = lines[lines.indexOf(event.currentTarget) + (event.key === 'ArrowDown' ? 1 : -1)]
  if (!next) return
  event.preventDefault()
  next.focus()
}

/** How to begin, in a query window with nothing to execute. */
function Beginning({ onOpen }: { onOpen(): void }) {
  return (
    <div className="results-empty">
      <p>Write a query and press F5 to execute it.</p>
      <p>
        To see what is in a CSV, Parquet, JSON or database file, drop it on this window or choose{' '}
        {/* As a toolbar button: the keyboard stays where it is. */}
        <button className="results-open" onMouseDown={(event) => event.preventDefault()} onClick={onOpen}>
          Open…
        </button>{' '}
        ({keyHint('Mod+O')}).
      </p>
    </div>
  )
}

/** The Results / Messages / Execution Plan tabs under the editor. */
export function ResultsPane({ tab, onPane, onSave, onProblem, onPlace, onOpen }: Props) {
  const single = tab.results.length === 1
  // The plan tab is only there when the last run made plans, or the one going on may.
  const plans = tab.earlierPlans ?? tab.plans
  const hasPlans = plans.length > 0
  const pane: ResultPane = tab.pane === 'plan' && !hasPlans ? 'results' : tab.pane
  const [viewed, setViewed] = useState<ViewedValue | null>(null)
  const id = useId()
  const panelId = `${id}-panel`
  const tabId = `${id}-tab`
  const panes: { pane: ResultPane; label: string }[] = [
    { pane: 'results', label: 'Results' },
    { pane: 'messages', label: 'Messages' }
  ]
  if (hasPlans) panes.push({ pane: 'plan', label: 'Execution Plan' })

  // Tab stops at the tab that is showing and the arrow keys go between the tabs, as in any tab strip.
  const onTabKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const next = tabTarget(
      panes.length,
      panes.findIndex((each) => each.pane === pane),
      event.key
    )
    if (next === -1) return
    event.preventDefault()
    onPane(panes[next].pane)
    event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus()
  }
  // The one pane in the DOM is the panel of the tab that is showing.
  const panel = {
    role: 'tabpanel',
    id: panelId,
    'aria-labelledby': tabId,
    onScroll: (event: ReactUIEvent<HTMLDivElement>): void => {
      const owner = scrollOwner(tab, pane)
      if (!owner) return
      const { scrollTop, scrollHeight, clientHeight } = event.currentTarget
      paneScroll.set(owner, scrollTop)
      if (pane !== 'messages') return
      // A few pixels are lost to rounding where the page is zoomed.
      if (scrollTop + clientHeight < scrollHeight - 4) readBack.add(owner)
      else readBack.delete(owner)
    }
  }

  // The room for the grids, which is shared out among several. Until it is known, as the pane is first drawn, there is none.
  const bodyRef = useRef<HTMLDivElement>(null)
  const [room, setRoom] = useState(0)
  useLayoutEffect(() => {
    const body = bodyRef.current
    if (!body) return
    const measure = (): void => setRoom(body.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    return () => observer.disconnect()
  }, [pane])
  const hasRoom = room > 0
  const heights = single ? [] : stackedHeights(tab.results, room)

  // The grids are memoised, so what they call must stay the same from one render to the next.
  const latest = useRef({ tab, onSave, onProblem, onPlace })
  latest.current = { tab, onSave, onProblem, onPlace }
  const searching = useRef<{ key: string; text: string } | null>(null)
  const view = useCallback((key: string, { row, column }: GridCell) => {
    const wanted = searching.current?.key === key ? searching.current.text : undefined
    const result = latest.current.tab.results.find((candidate) => candidate.key === key)
    const value = rowStore.get(key)?.[row]?.[column]
    if (result && value !== undefined) setViewed({ column: result.columns[column], row, value, wanted })
  }, [])
  const save = useCallback((key: string) => {
    const result = latest.current.tab.results.find((candidate) => candidate.key === key)
    if (result) latest.current.onSave(result)
  }, [])
  const problem = useCallback((text: string) => {
    if (latest.current.onProblem) latest.current.onProblem(text)
    else console.error(text)
  }, [])

  const goToPlace = useCallback((place: ScriptPlace) => latest.current.onPlace?.(place), [])
  // The messages that are the count of a statement in a script with other counts.
  const counts = pane === 'messages' ? tab.messages.filter(isCountWithPlace) : []

  const rootRef = useRef<HTMLDivElement>(null)
  const messagesRef = useRef<HTMLDivElement>(null)

  // Only the pane that is showing is in the DOM, and each is made anew at its top, having a key of its own.
  useLayoutEffect(() => {
    const owner = scrollOwner(latest.current.tab, pane)
    const top = owner && paneScroll.get(owner)
    const body = rootRef.current?.querySelector('[role="tabpanel"]')
    if (body && top !== undefined) body.scrollTop = top
    // Again once the grids have the heights they had, as there is not as much to scroll before that.
  }, [pane, hasRoom])
  // Plans that take the place of others stay scrolled as those were, of which no scroll event tells.
  useLayoutEffect(() => {
    const body = pane === 'plan' ? rootRef.current?.querySelector('[role="tabpanel"]') : null
    if (body && plans.length > 0) paneScroll.set(plans[0], body.scrollTop)
  }, [pane, plans])

  /** The run whose messages were last followed to their end as they came. */
  const followed = useRef<object>(undefined)
  // The messages of a run are followed as they come, as in SSMS. When it has failed, its first error is what
  // is brought into view, which after a long script is far from where the messages start.
  useLayoutEffect(() => {
    const owner = pane === 'messages' ? scrollOwner(tab, pane) : undefined
    const body = messagesRef.current
    if (!owner || !body || readBack.has(owner)) return
    if (tab.status === 'running') body.scrollTop = body.scrollHeight
    else if (tab.status === 'error' && !errorShown.has(owner)) {
      errorShown.add(owner)
      const error = body.querySelector<HTMLElement>('.message.is-error')
      // One that is taller than the pane says first what it is, and may go on with a long list: it is read from there.
      error?.scrollIntoView?.({ block: error.offsetHeight > body.clientHeight ? 'start' : 'nearest' })
    } else if (tab.status === 'ok' && followed.current === owner) {
      // The time the run took has come under them.
      body.scrollTop = body.scrollHeight
    }
    followed.current = tab.status === 'running' ? owner : undefined
    // What else changes in the window, as a row count does, is no reason to move what is being read.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [pane, tab.status, tab.messages])

  // The browser's own Select All starts from the whole page, most of which cannot be selected, and
  // ends up with none of the messages. So they are selected here, for the key and for Edit > Select All.
  const selectMessages = (event: { preventDefault(): void }): void => selectAllIn(messagesRef.current, event)
  useEffect(() => {
    const messages = messagesRef.current
    messages?.addEventListener(SELECT_ALL_EVENT, selectMessages)
    return () => messages?.removeEventListener(SELECT_ALL_EVENT, selectMessages)
  }, [pane])

  const [messagesMenu, setMessagesMenu] = useState<MenuState | null>(null)
  /** Opens the menu of the messages. `on` is what it is opened on, and going to a line is there for a message that names one. */
  const openMessagesMenu = (on: Element, x: number, y: number): void => {
    const body = messagesRef.current!
    const eol = clipboardEol()
    const copyItem = (label: string, text: string, shortcut?: string): MenuItem => ({
      label,
      shortcut,
      run: () => window.queryWorkshop.copyText(pasteText(text.replace(/\r?\n/g, eol)))
    })
    const items: MenuItem[] = []
    if (textIsSelected() && body.contains(window.getSelection()!.anchorNode)) items.push(copyItem('Copy', window.getSelection()!.toString(), keyHint('Mod+C')))
    items.push(copyItem('Copy All', [...body.children].map((message) => message.textContent).join('\n')))
    items.push({ label: 'Select All', shortcut: keyHint('Mod+A'), run: () => selectMessages({ preventDefault: () => undefined }) })
    const element = on.closest('.message')
    const message = element ? tab.messages[[...body.children].indexOf(element)] : undefined
    const place = message && (counts.length > 1 || !isCountWithPlace(message)) ? message.place : undefined
    if (place && onPlace) items.push('separator', { label: `Go to Line ${place.line}`, run: () => goToPlace(place) })
    setMessagesMenu({ x, y, items })
  }

  /** Find in Results, while it is open: the result it is for, and what it was last asked for. */
  const [finding, setFinding] = useState<{ key: string; asked: FindRequest } | null>(null)
  const [findText, setFindText] = useState(() => findTextOf(tab.id))
  const found = pane === 'results' && finding ? tab.results.find((result) => result.key === finding.key) : undefined
  searching.current = found ? { key: found.key, text: findText } : null
  /** The grid that shows a result. */
  const gridOf = (key: string | undefined): HTMLElement | null => gridIn(rootRef.current, key)
  /**
   * The result whose grid `target` is in, or if that is in the find bar, the one that is searched. The pane's tabs are
   * for no result of their own: from those, while the results show, it is the one whose grid was used last, or the first.
   */
  const searchedFrom = (target: EventTarget | null): string | undefined => {
    const element = target as Element | null
    if (element?.closest('.find-bar')) return finding?.key
    if (element?.closest('.pane-tabs')) {
      return pane === 'results' ? (usedResult(tab) ?? tab.results[0])?.key : undefined
    }
    return element?.closest('.grid')?.closest<HTMLElement>('.result-slot')?.dataset.result
  }
  const latestFrom = useRef(searchedFrom)
  latestFrom.current = searchedFrom
  // Ctrl+F searches what has the keyboard: here, the grid it is in, or what the Results tab shows.
  useEffect(() => {
    const root = rootRef.current
    const onFind = (event: Event): void => {
      const key = latestFrom.current(event.target)
      if (key === undefined) return
      event.preventDefault()
      // At once, so that what is typed right after the key goes in the box.
      flushSync(() => setFinding({ key, asked: {} }))
    }
    root?.addEventListener(FIND_EVENT, onFind)
    return () => root?.removeEventListener(FIND_EVENT, onFind)
  }, [])
  // Left open, it would take the keyboard again when the results are next shown.
  useEffect(() => {
    if (pane !== 'results') setFinding(null)
  }, [pane])
  const closeFind = (): void => {
    if (finding) gridOf(finding.key)?.focus({ preventScroll: true })
    setFinding(null)
  }
  /**
   * The keys of the find bar that work from a grid and the pane's tabs too, for the grid that is then searched. Those for
   * the next match and the one before go on with the last text once the bar is closed, as in the editor, and open it again.
   */
  const onFindKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const key = searchedFrom(event.target)
    if (key === undefined) return
    if (goesToMatch(event) && (found || findText !== '')) setFinding({ key, asked: { way: event.shiftKey ? -1 : 1 } })
    else if (found && event.key === 'Escape' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) setFinding(null)
    else return
    event.preventDefault()
  }

  const onTabsKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    // On to the grid in use, as F6 goes, where the browser would go to the first. The find bar comes before any.
    const inUse = event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && pane === 'results' && !found
    const grid = inUse ? gridOf(usedResult(tab)?.key) : null
    if (grid) {
      event.preventDefault()
      grid.focus()
      return
    }
    onTabKey(event)
    onFindKey(event)
  }

  // Whether focus is in the pane as this render begins, before the page is changed: once a grid
  // has gone, focus has gone from it without a word, and can no longer be asked where it was.
  const hadFocus = useRef(false)
  hadFocus.current = rootRef.current !== null && rootRef.current.contains(document.activeElement)
  // The tab focus was put on while the first grid of a run was still to come.
  const holding = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const active = document.activeElement
    const now: FocusPlace = root.contains(active) ? 'pane' : !active || active === document.body ? 'none' : 'elsewhere'
    // Only focus that is still on the tab it was put on is waiting: one the user moved is theirs.
    const waiting = holding.current !== null && (now === 'none' || active === holding.current)
    // The one in the place of the grid used last. A run that is over without a result there leaves the first.
    const used = usedResult(tab)
    const waits = !used && hasUsedGrid(tab.id) && tab.status === 'running'
    const grid = used ? gridOf(used.key) : waits ? null : root.querySelector<HTMLElement>('[role="grid"]')
    const target = regainedFocus(hadFocus.current && now === 'none', waiting, now, grid !== null)
    holding.current = null
    if (target === 'grid') grid?.focus()
    else if (target === 'tab' || waiting) {
      const shown = root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      if (target === 'tab') shown?.focus()
      // A run that is over has brought every grid it will: the tab is then the user's to stay on.
      if (tab.status === 'running' && shown && document.activeElement === shown) holding.current = shown
    }
  })

  return (
    <div className="results-pane" ref={rootRef}>
      <div className="pane-head">
        <div className="pane-tabs" role="tablist" aria-label="Query output" onKeyDown={onTabsKey}>
          {panes.map((each) => {
            const shown = each.pane === pane
            return (
              <button
                key={each.pane}
                role="tab"
                id={shown ? tabId : undefined}
                aria-selected={shown}
                aria-controls={shown ? panelId : undefined}
                tabIndex={shown ? 0 : -1}
                className={'pane-tab' + (shown ? ' is-active' : '')}
                onClick={() => onPane(each.pane)}
              >
                {each.label}
              </button>
            )
          })}
        </div>
        {found && finding && (
          <FindBar
            result={found}
            text={findText}
            asked={finding.asked}
            onText={(text) => {
              keepFindText(tab.id, text)
              setFindText(text)
            }}
            onGo={(detail) => gridOf(found.key)?.dispatchEvent(new CustomEvent(GO_TO_CELL_EVENT, { detail }))}
            onClose={closeFind}
          />
        )}
      </div>

      {pane === 'plan' ? (
        <PlanView tabId={tab.id} plans={plans} earlier={tab.earlierPlans !== undefined} panel={panel} onPlace={onPlace && goToPlace} />
      ) : pane === 'results' ? (
        <div key="results" className={'results-body' + (single ? ' is-single' : '')} ref={bodyRef} onKeyDown={onFindKey} {...panel}>
          {tab.results.length === 0 && tab.status === 'idle' && onOpen && <Beginning onOpen={onOpen} />}
          {tab.results.length === 0 && !(tab.status === 'idle' && onOpen) && (
            <div className="results-empty">{noResultsText(tab)}</div>
          )}
          {tab.results.map((result, index) => (
            <div
              className={'result-slot' + (result === found ? ' is-searched' : '')}
              key={result.key}
              data-result={result.key}
              onFocus={() => keepUsedGrid(tab.id, result.resultId)}
              style={single ? undefined : { height: heights[index] }}
            >
              <Grid
                viewKey={result.key}
                label={resultName(index, tab.results.length, tab.status === 'running')}
                columns={result.columns}
                rows={rowStore.get(result.key) ?? NO_ROWS}
                rowCount={result.rowCount}
                wanted={result === found ? findText : ''}
                onView={view}
                onSave={save}
                onProblem={problem}
              />
              {result.truncated && (
                <div className="result-cut-off" title={cutOffNote(result)}>
                  {cutOffNote(result)}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : (
        // In the Tab order, so that the keyboard can scroll through messages that do not fit.
        <div
          key="messages"
          className="messages-body"
          data-testid="messages"
          tabIndex={0}
          ref={messagesRef}
          onContextMenu={(event: ReactMouseEvent<HTMLDivElement>) => {
            event.preventDefault()
            openMessagesMenu(event.target as Element, event.clientX, event.clientY)
          }}
          onKeyDown={(event) => {
            if (asksForMenu(event)) {
              event.preventDefault()
              // At the line that has the keyboard, or at the top of the messages.
              const box = (event.target as Element).getBoundingClientRect()
              openMessagesMenu(event.target as Element, box.left, event.target === event.currentTarget ? box.top : box.bottom)
              return
            }
            const all = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && letterOf(event.nativeEvent) === 'a'
            if (all) selectMessages(event)
          }}
          {...panel}
        >
          {tab.messages.map((message, index) => (
            <Message
              message={message}
              counted={counts.length < 2 || !isCountWithPlace(message) ? undefined : message === counts[0] ? 'first' : 'later'}
              onPlace={onPlace && goToPlace}
              key={index}
            />
          ))}
          {/* Not one of the messages, which are the engine's: the page has the time, for the status bar. */}
          {tab.elapsedMs !== null && tab.messages.length > 0 && tab.status !== 'running' && !tab.planOnly && (
            <div className="message-time">Total time: {timeTaken(tab.elapsedMs)}</div>
          )}
        </div>
      )}
      {messagesMenu && <ContextMenu menu={messagesMenu} onClose={() => setMessagesMenu(null)} />}
      {viewed && <ValueViewer viewed={viewed} onClose={() => setViewed(null)} />}
    </div>
  )
}
