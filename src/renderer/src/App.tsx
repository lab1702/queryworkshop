import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { AppCommand } from '../../shared/protocol'
import { Editor } from './components/Editor'
import type { EditorHandle } from './components/Editor'
import { ObjectExplorer } from './components/ObjectExplorer'
import { ResultsPane } from './components/ResultsPane'
import { StatusBar } from './components/StatusBar'
import { engine } from './engineClient'
import { dropRows, forgetSql, initialState, reducer, resultKey, rowStore, saveTabs } from './state'
import type { AppState } from './state'

const isMac = window.duckstudio.platform === 'darwin'

type CommandSource = 'key' | 'menu' | 'button'

/** Height of the document column that is not editor or results: tabs, editor minimum, splitter, status bar. */
const DOCUMENT_FIXED_HEIGHT = 26 + 60 + 4 + 22
const MIN_RESULTS_HEIGHT = 60
const MIN_EXPLORER_WIDTH = 120
const MIN_DOCUMENT_WIDTH = 260

/**
 * The letter a key press stands for. Uses the character the layout produces,
 * so Ctrl+E is the key labelled E on Dvorak or Colemak too; falls back to the
 * key's position only for layouts without Latin letters.
 */
function letterOf(event: KeyboardEvent): string {
  const key = event.key.length === 1 ? event.key.toLowerCase() : ''
  if (/^[a-z]$/.test(key)) return key
  if (key === '' || key.charCodeAt(0) > 127) return event.code.startsWith('Key') ? event.code.slice(3).toLowerCase() : ''
  return ''
}

/** Maps a key press to a command, using the SSMS shortcuts. */
function commandForKey(event: KeyboardEvent): AppCommand | null {
  const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
  const modOnly = mod && !event.altKey && !event.shiftKey
  if (event.key === 'F5' && plain) return 'execute'
  if ((event.key === 'Pause' || event.key === 'Cancel') && event.altKey) return 'cancel'
  if (event.key === 'F4' && modOnly) return 'closeQuery'
  // Ctrl+Tab on every platform, as in browsers and SSMS.
  if (event.key === 'Tab' && event.ctrlKey && !event.metaKey && !event.altKey) {
    return event.shiftKey ? 'previousQuery' : 'nextQuery'
  }
  if (event.shiftKey && event.altKey && !event.ctrlKey && !event.metaKey && letterOf(event) === 'f') return 'format'
  if (modOnly) {
    const letter = letterOf(event)
    if (letter === 'e') return 'execute'
    if (letter === 'r') return 'toggleResults'
    if (letter === 'n') return 'newQuery'
  }
  return null
}

/** Drag handle between two panes. Reports the pointer's movement since the drag started. */
function Splitter({ direction, onDragStart, onDrag }: {
  direction: 'vertical' | 'horizontal'
  onDragStart(): void
  onDrag(delta: number): void
}) {
  const origin = useRef<number | null>(null)
  const position = (e: ReactPointerEvent): number => (direction === 'vertical' ? e.clientX : e.clientY)
  return (
    <div
      className={`splitter splitter-${direction}`}
      role="separator"
      aria-orientation={direction}
      onPointerDown={(e) => {
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        origin.current = position(e)
        onDragStart()
      }}
      onPointerMove={(e) => {
        if (origin.current !== null) onDrag(position(e) - origin.current)
      }}
      onPointerUp={() => (origin.current = null)}
      onPointerCancel={() => (origin.current = null)}
    />
  )
}

export function App() {
  const [state, dispatch] = useReducer(reducer, undefined, initialState)
  const stateRef = useRef<AppState>(state)
  stateRef.current = state
  const editorRef = useRef<EditorHandle>(null)
  const documentRef = useRef<HTMLDivElement>(null)

  const [explorerWidth, setExplorerWidth] = useState(260)
  const [resultsHeight, setResultsHeight] = useState(300)
  const dragStart = useRef(0)

  const activeTab = state.tabs.find((tab) => tab.id === state.activeId) ?? state.tabs[0]
  const running = activeTab.status === 'running'

  // Engine events: rows go to the row store, everything goes through the reducer.
  useEffect(() => {
    const unsubscribe = engine.subscribe((event) => {
      if (event.type === 'rows') {
        const tab = stateRef.current.tabs.find((t) => t.id === event.tabId)
        if (!tab || tab.runId !== event.runId) return
        const key = resultKey(event.runId, event.resultId)
        let rows = rowStore.get(key)
        if (!rows) rowStore.set(key, (rows = []))
        for (const row of event.rows) rows.push(row)
      }
      dispatch({ type: 'engine', event, now: Date.now() })
    })
    engine.connect()
    return unsubscribe
  }, [])

  const tabsSignature = state.tabs.map((tab) => `${tab.id}\n${tab.title}`).join('\n')
  useEffect(() => {
    saveTabs(stateRef.current)
  }, [tabsSignature, state.activeId, state.nextNumber])

  const closeTab = useCallback((tabId: string) => {
    const tab = stateRef.current.tabs.find((t) => t.id === tabId)
    if (!tab) return
    engine.send({ type: 'closeTab', tabId })
    dropRows(tab)
    forgetSql(tabId)
    dispatch({ type: 'closeTab', id: tabId, replacementId: crypto.randomUUID() })
  }, [])

  const lastShortcut = useRef<{ command: AppCommand; source: CommandSource; at: number } | null>(null)
  const runCommand = useCallback(
    (command: AppCommand, source: CommandSource) => {
      // On some platforms a shortcut reaches both the key listener and the menu; act on the first only.
      if (source !== 'button') {
        const now = performance.now()
        const last = lastShortcut.current
        if (last && last.command === command && last.source !== source && now - last.at < 150) return
        lastShortcut.current = { command, source, at: now }
      }

      const current = stateRef.current
      const tab = current.tabs.find((t) => t.id === current.activeId)
      if (!tab) return
      switch (command) {
        case 'execute': {
          if (tab.status === 'running') return
          const sql = editorRef.current?.getRunText() ?? ''
          if (sql.trim() === '') return
          const runId = crypto.randomUUID()
          dropRows(tab)
          dispatch({ type: 'runStarted', tabId: tab.id, runId, now: Date.now() })
          engine.send({ type: 'run', tabId: tab.id, runId, sql })
          break
        }
        case 'cancel':
          if (tab.status === 'running' && tab.runId) engine.send({ type: 'cancel', tabId: tab.id, runId: tab.runId })
          break
        case 'newQuery':
          dispatch({ type: 'newTab', id: crypto.randomUUID() })
          break
        case 'closeQuery':
          closeTab(tab.id)
          break
        case 'nextQuery':
        case 'previousQuery': {
          const index = current.tabs.indexOf(tab)
          const step = command === 'nextQuery' ? 1 : current.tabs.length - 1
          dispatch({ type: 'activate', id: current.tabs[(index + step) % current.tabs.length].id })
          break
        }
        case 'toggleResults':
          dispatch({ type: 'toggleResults' })
          break
        case 'format':
          editorRef.current?.format()
          break
      }
    },
    [closeTab]
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const command = commandForKey(event)
      if (!command) return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) runCommand(command, 'key')
    }
    // Capture phase, so the shortcuts win over the editor's own bindings.
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [runCommand])

  const formatSql = useCallback((sql: string) => engine.format(sql), [])
  const onFormatted = useCallback(({ changed, problems }: { changed: boolean; problems: string[] }) => {
    const [problem] = problems
    if (problem) {
      dispatch({
        type: 'notice',
        notice: {
          text: `${changed ? 'Partly formatted' : 'Not formatted'}: ${problem.split('\n')[0]}`,
          detail: problems.join('\n\n'),
          error: true
        }
      })
    } else {
      dispatch({ type: 'notice', notice: { text: changed ? 'Formatted.' : 'Already formatted.', error: false } })
    }
  }, [])

  // "Formatted." is only news for a moment; a problem stays until the next action.
  useEffect(() => {
    if (!state.notice || state.notice.error) return
    const timer = setTimeout(() => dispatch({ type: 'notice', notice: null }), 4000)
    return () => clearTimeout(timer)
  }, [state.notice])

  useEffect(() => window.duckstudio.onCommand((command) => runCommand(command, 'menu')), [runCommand])

  const tabIds = state.tabs.map((tab) => tab.id)
  const tabIdsKey = tabIds.join('|')
  const stableTabIds = useRef(tabIds)
  if (stableTabIds.current.join('|') !== tabIdsKey) stableTabIds.current = tabIds

  const maxResultsHeight = (): number =>
    Math.max(MIN_RESULTS_HEIGHT, (documentRef.current?.clientHeight ?? 800) - DOCUMENT_FIXED_HEIGHT)
  const maxExplorerWidth = (): number =>
    Math.max(MIN_EXPLORER_WIDTH, Math.min(600, window.innerWidth - MIN_DOCUMENT_WIDTH))

  return (
    <div className="app">
      <div className="toolbar" role="toolbar">
        <button
          className="tool-button"
          onClick={() => runCommand('newQuery', 'button')}
          title={`New Query (${isMac ? '⌘' : 'Ctrl+'}N)`}
        >
          <span className="tool-glyph glyph-new" aria-hidden="true" />
          New Query
        </button>
        <span className="toolbar-separator" />
        <span className="database-box" title="Current database">
          {state.engine.database === ':memory:' ? 'memory' : state.engine.database || '…'}
        </span>
        <button
          className="tool-button"
          disabled={running}
          onClick={() => runCommand('execute', 'button')}
          title="Execute (F5)"
        >
          <span className="tool-glyph glyph-run" aria-hidden="true" />
          Execute
        </button>
        <button
          className="tool-button"
          disabled={!running}
          onClick={() => runCommand('cancel', 'button')}
          title="Cancel Executing Query (Alt+Break)"
          aria-label="Cancel Executing Query"
        >
          <span className="tool-glyph glyph-stop" aria-hidden="true" />
        </button>
        <span className="toolbar-separator" />
        <button
          className="tool-button"
          onClick={() => runCommand('format', 'button')}
          title="Format SQL (Shift+Alt+F), using DuckDB's own formatter"
        >
          Format
        </button>
      </div>

      <div className="workspace">
        <div className="explorer-wrap" style={{ width: explorerWidth }}>
          <ObjectExplorer
            engine={state.engine}
            catalog={state.catalog}
            onRefresh={() => engine.send({ type: 'refreshCatalog' })}
          />
        </div>
        <Splitter
          direction="vertical"
          onDragStart={() => (dragStart.current = Math.min(explorerWidth, maxExplorerWidth()))}
          onDrag={(delta) =>
            setExplorerWidth(Math.min(maxExplorerWidth(), Math.max(MIN_EXPLORER_WIDTH, dragStart.current + delta)))
          }
        />

        <div className="document" ref={documentRef}>
          <div className="doc-tabs" role="tablist" aria-label="Queries">
            {state.tabs.map((tab) => {
              const active = tab.id === state.activeId
              return (
                <div
                  key={tab.id}
                  className={'doc-tab' + (active ? ' is-active' : '')}
                  onAuxClick={(e) => e.button === 1 && closeTab(tab.id)}
                >
                  <button
                    role="tab"
                    aria-selected={active}
                    className="doc-tab-title"
                    onClick={() => dispatch({ type: 'activate', id: tab.id })}
                  >
                    {tab.title}
                    {tab.status === 'running' ? ' (executing)' : ''}
                  </button>
                  <button className="doc-tab-close" aria-label={`Close ${tab.title}`} onClick={() => closeTab(tab.id)}>
                    ×
                  </button>
                </div>
              )
            })}
          </div>

          <div className="editor-wrap">
            <Editor ref={editorRef} tabIds={stableTabIds.current} activeId={state.activeId} formatSql={formatSql} onFormatted={onFormatted} />
          </div>

          {state.resultsVisible && (
            <>
              <Splitter
                direction="horizontal"
                onDragStart={() => (dragStart.current = Math.min(resultsHeight, maxResultsHeight()))}
                onDrag={(delta) =>
                  setResultsHeight(Math.min(maxResultsHeight(), Math.max(MIN_RESULTS_HEIGHT, dragStart.current - delta)))
                }
              />
              <div className="results-wrap" style={{ height: resultsHeight }}>
                <ResultsPane
                  tab={activeTab}
                  onPane={(pane) => dispatch({ type: 'setPane', tabId: activeTab.id, pane })}
                />
              </div>
            </>
          )}
          <StatusBar engine={state.engine} tab={activeTab} notice={state.notice} />
        </div>
      </div>
    </div>
  )
}
