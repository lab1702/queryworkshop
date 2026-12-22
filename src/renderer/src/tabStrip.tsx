import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { ContextMenu } from './components/ContextMenu'
import type { MenuState } from './components/ContextMenu'
import { tabTarget } from './components/ResultsPane'
import { isMac } from './platform'
import type { QueryTab } from './state/model'

/** What was done with the keys in the tab strip, which is to leave the keyboard there. */
export type TabKeys = { activated: string } | { closed: string }

/**
 * Whether what was done with the keys in the tab strip has come about: the tab gone to is
 * showing, or the tab closed is gone. Until then the keyboard is not to be put back in the strip.
 */
export function tabKeysDone(keys: TabKeys | null, activeId: string, tabs: { id: string }[]): boolean {
  if (!keys) return false
  return 'activated' in keys ? keys.activated === activeId : !tabs.some((tab) => tab.id === keys.closed)
}

/**
 * What a key with no modifier does in the query tab strip, from the tab `fromId`, the one that has
 * the keyboard: close it, go to the tab at an index, or nothing (null). Delete closes the tab, and
 * so does Backspace on a Mac, whose key labelled delete sends it.
 */
export function queryTabKey(
  tabs: { id: string }[],
  fromId: string,
  key: string,
  mac: boolean
): { close: string } | { activate: number } | null {
  const index = tabs.findIndex((tab) => tab.id === fromId)
  if (index === -1) return null
  if (key === 'Delete' || (mac && key === 'Backspace')) return { close: fromId }
  const next = tabTarget(tabs.length, index, key)
  return next === -1 ? null : { activate: next }
}

/** What a tab and the list of queries say of a window that has BEGIN behind it, and no COMMIT or ROLLBACK yet. */
const OPEN_TRANSACTION = 'Open transaction'
/** The same where DuckDB has aborted it for an error. */
const FAILED_TRANSACTION = 'Failed transaction'

const transactionOf = (tab: QueryTab): string => (tab.transactionFailed ? FAILED_TRANSACTION : OPEN_TRANSACTION)

/** Whether a query's file does not have its text as it is now. One without a file is not marked: it never has. */
const changed = (tab: QueryTab): boolean => tab.file !== null && tab.dirty

/**
 * The query tabs above the editor, which is their panel, `panelId`. Tab stops at the tab that is
 * showing, and the arrow keys, Home and End go between the tabs as in the results pane; Delete
 * (or Backspace on a Mac) closes the tab the keyboard is on. The close buttons are for the mouse,
 * so they are left out of the Tab order and out of the tab list a screen reader is told of: Delete
 * and Ctrl+F4 do what they do. The tabs keep their width, and a strip too narrow for them all
 * scrolls: the button after it lists every query.
 * `byKeys` says that a tab was gone to or closed with the keys, and not with the mouse.
 */
export function QueryTabs({ tabs, activeId, panelId, tabIdOf, onActivate, onClose }: {
  tabs: QueryTab[]
  activeId: string
  panelId: string
  /** The id of a tab's element, which the panel is labelled by. */
  tabIdOf(id: string): string
  onActivate(id: string, byKeys: boolean): void
  onClose(id: string, byKeys: boolean): void
}) {
  const stripRef = useRef<HTMLDivElement>(null)
  const [list, setList] = useState<MenuState | null>(null)
  // The press that is to close the list closes it before the button hears of it, and must not open it again.
  const listClosed = useRef(false)
  const closeList = (): void => {
    setList(null)
    listClosed.current = true
    setTimeout(() => (listClosed.current = false))
  }
  const leaveClosed = useRef(false)

  // A tab the keyboard moved to, a new one, or one gone to with Ctrl+Tab may be scrolled out of
  // a strip too narrow for all of them: it is brought into view. So is one that a mark makes wider, but not
  // one that loses a mark: a query that ends must not take the strip from under the pointer.
  const active = tabs.find((tab) => tab.id === activeId)
  const place = `${activeId}\n${tabs.length}\n${active?.title}`
  const marks = active ? Number(changed(active)) + Number(active.status === 'running') + Number(active.transaction) : 0
  const last = useRef({ place: '', marks: 0 })
  useEffect(() => {
    const was = last.current
    last.current = { place, marks }
    if (was.place === place && marks <= was.marks) return
    stripRef.current?.querySelector('.doc-tab.is-active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [place, marks])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    // The tab the keys go from is the one that has the keyboard, which a right-click can put on a
    // tab that is not showing. Anywhere else in the strip they go from the tab that is showing.
    const focused = (event.target as Element).closest<HTMLElement>('[role="tab"]')?.dataset.tabId
    const action = queryTabKey(tabs, focused ?? activeId, event.key, isMac())
    if (!action) return
    event.preventDefault()
    if ('close' in action) {
      onClose(action.close, true)
      return
    }
    onActivate(tabs[action.activate].id, true)
    event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[action.activate]?.focus()
  }

  const strip = (
    <div
      className="doc-tabs"
      role="tablist"
      aria-label="Queries"
      ref={stripRef}
      onKeyDown={onKeyDown}
      // The strip only scrolls sideways, and a mouse wheel only turns the other way.
      onWheel={(event) => {
        if (event.deltaX !== 0 || event.deltaY === 0) return
        event.currentTarget.scrollLeft += event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY
      }}
    >
      {tabs.map((tab) => {
        const active = tab.id === activeId
        const running = tab.status === 'running'
        return (
          <div
            key={tab.id}
            role="presentation"
            className={'doc-tab' + (active ? ' is-active' : '')}
            onAuxClick={(e) => e.button === 1 && onClose(tab.id, false)}
          >
            <button
              role="tab"
              id={active ? tabIdOf(tab.id) : undefined}
              aria-selected={active}
              aria-controls={active ? panelId : undefined}
              aria-keyshortcuts={isMac() ? 'Delete Backspace' : 'Delete'}
              data-tab-id={tab.id}
              tabIndex={active ? 0 : -1}
              className={
                'doc-tab-title' +
                (running ? ' is-running' : '') +
                (changed(tab) ? ' is-changed' : '') +
                (tab.transaction ? ' is-in-transaction' : '')
              }
              // Says the whole of a long name that is cut short, and what the marks beside it are.
              title={[
                tab.file?.path ?? tab.title,
                ...(changed(tab) ? ['Unsaved changes'] : []),
                ...(running ? ['Executing'] : []),
                ...(tab.transaction ? [transactionOf(tab)] : [])
              ].join('\n')}
              onClick={() => onActivate(tab.id, false)}
            >
              {running && <span className="doc-tab-running" role="img" aria-label="Executing" />}
              <span className="doc-tab-name">{tab.title}</span>
              {changed(tab) && <span className="doc-tab-changed">*</span>}
              {tab.transaction && (
                <span
                  className={'doc-tab-transaction' + (tab.transactionFailed ? ' is-failed' : '')}
                  role="img"
                  aria-label={transactionOf(tab)}
                />
              )}
            </button>
            <button
              className="doc-tab-close"
              aria-hidden="true"
              tabIndex={-1}
              title={`Close ${tab.title}`}
              // The keyboard stays where it is, as a click on a tab's close button in a browser leaves it.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onClose(tab.id, false)}
            >
              ×
            </button>
          </div>
        )
      })}
    </div>
  )

  return (
    <div className="doc-tab-bar">
      {strip}
      {tabs.length > 1 && (
        <button
          className="doc-tab-list"
          aria-haspopup="menu"
          aria-expanded={list !== null}
          aria-label="Open queries"
          title="Open queries"
          // As on a tab's close button: chosen or not, the keyboard goes back to where it was.
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={() => (leaveClosed.current = listClosed.current)}
          onClick={(e) => {
            const leave = leaveClosed.current
            leaveClosed.current = false
            if (leave) return
            const { left, bottom } = e.currentTarget.getBoundingClientRect()
            const items = tabs.map((tab) => ({
              label:
                `${tab.title}${changed(tab) ? '*' : ''}${tab.status === 'running' ? ' (executing)' : ''}` +
                (tab.transaction ? ` (${transactionOf(tab).toLowerCase()})` : ''),
              title: tab.file?.path,
              current: tab.id === activeId,
              run: () => onActivate(tab.id, false)
            }))
            setList({ x: left, y: bottom, below: true, items })
          }}
        />
      )}
      {list && <ContextMenu menu={list} onClose={closeList} />}
    </div>
  )
}
