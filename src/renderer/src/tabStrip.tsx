import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { ContextMenu } from './components/ContextMenu'
import type { MenuState } from './components/ContextMenu'
import { tabTarget } from './components/ResultsPane'
import { ENDED, RunMark } from './components/RunMark'
import { TabRename } from './components/TabRename'
import { asksForMenu } from './keys'
import { isMac } from './platform'
import { isBusy } from './state/model'
import type { QueryTab } from './state/model'
import { useTabDrag } from './tabDrag'
import { tabMenu } from './tabMenu'
import type { TabActions } from './tabMenu'
import { firstSqlLine, shownNames } from './tabNames'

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

/** The id of the window whose name in the strip `element` is, or is in. */
const tabAt = (element: Element): string | null => element.closest<HTMLElement>('[role="tab"]')?.dataset.tabId ?? null

/** Whether a query's file does not have its text as it is now. One without a file is not marked: it never has. */
const changed = (tab: QueryTab): boolean => tab.file !== null && tab.dirty

/**
 * The query tabs above the editor, which is their panel, `panelId`. Tab stops at the tab that is
 * showing, and the arrow keys, Home and End go between the tabs as in the results pane; Delete
 * (or Backspace on a Mac) closes the tab the keyboard is on. The close buttons are for the mouse,
 * so they are left out of the Tab order and out of the tab list a screen reader is told of: Delete
 * and Ctrl+F4 do what they do. The tabs keep their width, and a strip too narrow for them all
 * scrolls: the button after it lists every query. A tab has a right-click menu, is dragged to another place, or moved
 * with Alt and the arrow keys, and one without a file is renamed with a double-click or F2.
 * `byKeys` says that a tab was gone to or closed with the keys, and not with the mouse.
 */
export function QueryTabs({ tabs, activeId, panelId, tabIdOf, onActivate, onClose, actions }: {
  tabs: QueryTab[]
  activeId: string
  panelId: string
  /** The id of a tab's element, which the panel is labelled by. */
  tabIdOf(id: string): string
  onActivate(id: string, byKeys: boolean): void
  onClose(id: string, byKeys: boolean): void
  actions: TabActions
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
  const [menu, setMenu] = useState<MenuState | null>(null)
  /** The window being renamed, and whether that began with the keys, which then stay in the strip. */
  const [renaming, setRenaming] = useState<{ id: string; byKeys: boolean } | null>(null)
  const drag = useTabDrag(stripRef, actions.move)
  const names = shownNames(tabs)
  /**
   * What the last click, or the first of a double-click, was begun on: the name of a window, a close button, or
   * neither. That press can move the tabs under the pointer, by bringing one into view, by taking a mark away or by
   * ending a renaming, so that the rest of the click, or the second one, is on another tab or on a close button.
   */
  const pressed = useRef<{ tab: string | null; close: boolean }>({ tab: null, close: false })

  const tabElement = (id: string): HTMLElement | undefined =>
    [...(stripRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])].find((each) => each.dataset.tabId === id)
  /** The tab that is to have the keyboard once the strip is drawn again: the one just moved loses it, being taken out and put in. */
  const keepOn = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (keepOn.current !== null) tabElement(keepOn.current)?.focus()
    keepOn.current = null
  }, [tabs, renaming])

  const openMenu = (tab: QueryTab, at: { x: number; y: number }, byKeys: boolean): void => {
    const rename = (): void => setRenaming({ id: tab.id, byKeys })
    const close = (): void => onClose(tab.id, byKeys)
    setMenu({ ...at, items: tabMenu(tab, tabs, { active: tab.id === activeId, byKeys }, actions, rename, close) })
  }

  // A tab the keyboard moved to, a new one, or one gone to with Ctrl+Tab may be scrolled out of
  // a strip too narrow for all of them: it is brought into view. So is one that a mark makes wider, but not
  // one that loses a mark: a query that ends must not take the strip from under the pointer.
  const active = tabs.find((tab) => tab.id === activeId)
  const place = `${activeId}\n${tabs.length}\n${active?.title}\n${active ? tabs.indexOf(active) : -1}`
  const marks = active ? Number(changed(active)) + Number(isBusy(active)) + Number(active.transaction) : 0
  const last = useRef({ place: '', marks: 0 })
  useEffect(() => {
    const was = last.current
    last.current = { place, marks }
    if (was.place === place && marks <= was.marks) return
    stripRef.current?.querySelector('.doc-tab.is-active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [place, marks])

  // So is the tab that is showing where the strip becomes narrower, as with the window, if it was in view until then: a
  // strip that was scrolled to another place by hand stays there.
  useEffect(() => {
    const strip = stripRef.current
    if (!strip) return
    let width = strip.clientWidth
    const observer = new ResizeObserver(() => {
      const was = width
      width = strip.clientWidth
      const tab = strip.querySelector('.doc-tab.is-active')
      if (width >= was || !tab) return
      const left = tab.getBoundingClientRect().left - strip.getBoundingClientRect().left
      if (left < was && left + tab.clientWidth > 0) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    })
    observer.observe(strip)
    return () => observer.disconnect()
  }, [])

  // The mark of a run that ended in another window is seen only: a screen reader is told as it comes.
  const [announced, setAnnounced] = useState('')
  const marked = useRef(new Map<string, string>())
  useEffect(() => {
    const now = new Map(tabs.flatMap(({ id, unseen }) => (unseen ? [[id, unseen] as const] : [])))
    const added = [...now].filter(([id, ended]) => marked.current.get(id) !== ended)
    const changes = added.length > 0 || now.size < marked.current.size
    marked.current = now
    if (!changes) return
    const called = shownNames(tabs)
    setAnnounced(added.map(([id, ended]) => `${called.get(id)}: ${ENDED[ended].toLowerCase()}`).join(', '))
  }, [tabs])

  // A save that was under way as the renaming began gives the window the name of its file, and the box goes.
  const overtaken = renaming !== null && tabs.some((tab) => tab.id === renaming.id && tab.file)
  useEffect(() => {
    if (!overtaken) return
    setRenaming(null)
    actions.toEditor()
  }, [overtaken, actions])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    // The tab the keys go from is the one that has the keyboard, which need not be the one that is
    // showing. Anywhere else in the strip they go from the tab that is showing.
    const focused = tabAt(event.target as Element)
    const from = tabs.findIndex((tab) => tab.id === (focused ?? activeId))
    if (from !== -1 && asksForMenu(event)) {
      event.preventDefault()
      const box = (tabElement(tabs[from].id) ?? event.currentTarget).getBoundingClientRect()
      openMenu(tabs[from], { x: box.left, y: box.bottom }, true)
      return
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault()
      const to = from + (event.key === 'ArrowLeft' ? -1 : 1)
      if (from === -1 || to < 0 || to >= tabs.length) return
      keepOn.current = tabs[from].id
      actions.move(tabs[from].id, to)
      return
    }
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    if (event.key === 'F2' && from !== -1 && !tabs[from].file) {
      event.preventDefault()
      setRenaming({ id: tabs[from].id, byKeys: true })
      return
    }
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
      onMouseDownCapture={(event) => {
        if (event.detail > 1) return
        const at = event.target as Element
        pressed.current = { tab: tabAt(at), close: at.closest('.doc-tab-close') !== null }
      }}
      // The wheel's button closes a tab. In a strip that scrolls the browser would have it begin to scroll instead.
      onMouseDown={(event) => {
        if (event.button === 1 && !(event.target as Element).closest('input')) event.preventDefault()
      }}
      // For the whole strip, as a click on a name goes to that window wherever it ends, and so does a double-click.
      onClick={(event) => {
        const at = event.target as Element
        // Without a press it is from a key or a screen reader, and on the tab it is for.
        const byPress = event.detail > 0
        if ((byPress && drag.moved()) || at.closest('input')) return
        const id = (byPress ? pressed.current.tab : null) ?? tabAt(at)
        if (tabs.some((tab) => tab.id === id)) onActivate(id!, false)
      }}
      onDoubleClick={() => {
        // A click and a drag right after it are one to the browser, wherever the tab is let go.
        if (drag.moved()) return
        const tab = tabs.find(({ id }) => id === pressed.current.tab)
        if (tab && !tab.file) setRenaming({ id: tab.id, byKeys: false })
      }}
      // The strip only scrolls sideways, and a mouse wheel only turns the other way.
      onWheel={(event) => {
        if (event.deltaX !== 0 || event.deltaY === 0) return
        event.currentTarget.scrollLeft += event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY
      }}
    >
      {tabs.map((tab, index) => {
        const active = tab.id === activeId
        // A save as Parquet runs its query again.
        const running = isBusy(tab)
        return (
          <div
            key={tab.id}
            role="presentation"
            className={
              'doc-tab' +
              (active ? ' is-active' : '') +
              (drag.gap === index ? ' is-drop-before' : '') +
              (drag.gap === tabs.length && index === tabs.length - 1 ? ' is-drop-after' : '')
            }
            // The keyboard stays where it is, and is there again once the menu is closed.
            // So it does for the middle button, which closes a query: on a tab that stays, Delete would close that one.
            onMouseDown={(e) => e.button !== 0 && e.preventDefault()}
            onContextMenu={(e) => {
              if ((e.target as Element).closest('input')) return
              e.preventDefault()
              openMenu(tab, { x: e.clientX, y: e.clientY }, false)
            }}
            onAuxClick={(e) => e.button === 1 && onClose(tab.id, false)}
          >
            {renaming?.id === tab.id && !tab.file ? (
              <TabRename
                title={tab.title}
                onDone={(title, byKey) => {
                  setRenaming(null)
                  if (title !== null) actions.rename(tab.id, title)
                  if (byKey && renaming.byKeys) keepOn.current = tab.id
                  else if (byKey) actions.toEditor()
                }}
              />
            ) : (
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
                  (tab.unseen ? ' has-ended' : '') +
                  (changed(tab) ? ' is-changed' : '') +
                  (tab.transaction ? ' is-in-transaction' : '')
                }
                // Says the whole of a long name that is cut short, and what the marks beside it are.
                title={[
                  tab.file?.path ?? tab.title,
                  ...(changed(tab) ? ['Unsaved changes'] : []),
                  ...(running ? ['Executing'] : []),
                  ...(tab.unseen ? [ENDED[tab.unseen]] : []),
                  ...(tab.transaction ? [transactionOf(tab)] : [])
                ].join('\n')}
                onPointerDown={(e) => drag.start(e, tab.id, index)}
              >
                {running && <span className="doc-tab-running" role="img" aria-label="Executing" />}
                {tab.unseen && <RunMark ended={tab.unseen} />}
                <span className="doc-tab-name">{names.get(tab.id)}</span>
                {changed(tab) && <span className="doc-tab-changed">*</span>}
                {tab.transaction && (
                  <span
                    className={'doc-tab-transaction' + (tab.transactionFailed ? ' is-failed' : '')}
                    role="img"
                    aria-label={transactionOf(tab)}
                  />
                )}
              </button>
            )}
            <button
              className="doc-tab-close"
              aria-hidden="true"
              tabIndex={-1}
              title={`Close ${tab.title}`}
              // The keyboard stays where it is, as a click on a tab's close button in a browser leaves it.
              onMouseDown={(e) => e.preventDefault()}
              // Quick clicks close one window after the other, but only where the first of them was to close one.
              onClick={(e) => (e.detail < 2 || pressed.current.close) && onClose(tab.id, false)}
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
                `${names.get(tab.id)}${changed(tab) ? '*' : ''}${isBusy(tab) ? ' (executing)' : ''}` +
                (tab.unseen ? ` (${ENDED[tab.unseen].toLowerCase()})` : '') +
                (tab.transaction ? ` (${transactionOf(tab).toLowerCase()})` : ''),
              title: tab.file?.path,
              details: [firstSqlLine(actions.sqlOf(tab.id)), tab.database],
              current: tab.id === activeId,
              run: () => onActivate(tab.id, false)
            }))
            setList({ x: left, y: bottom, below: true, items })
          }}
        />
      )}
      <div className="doc-tabs-announced" role="status">
        {announced}
      </div>
      {list && <ContextMenu menu={list} onClose={closeList} />}
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </div>
  )
}
