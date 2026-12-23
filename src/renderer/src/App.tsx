import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { fileName } from '../../shared/files'
import type { PieceLine } from '../../shared/protocol'
import { trimBlanks } from '../../shared/tokens'
import { closedQueries } from './closedQueries'
import { pageCommands } from './commands'
import { Editor } from './components/Editor'
import type { EditorHandle, FormatOutcome } from './components/Editor'
import { ObjectExplorer } from './components/ObjectExplorer'
import type { ObjectExplorerHandle } from './components/ObjectExplorer'
import { ResultsPane } from './components/ResultsPane'
import { ShortcutsDialog } from './components/ShortcutsDialog'
import { StatusBar } from './components/StatusBar'
import { databaseActions } from './databaseActions'
import { attachedDatabases } from './databases'
import { editorView } from './editorView'
import { engine } from './engineClient'
import { engineRestart, useNotStopped } from './engineRestart'
import { useErrorMarks } from './errorMarks'
import { resultExports } from './exports'
import { fileOpening } from './fileOpening'
import { pageOf } from './page'
import { publishRecent } from './recent'
import { queryRuns } from './runs'
import { scriptFiles } from './scriptFiles'
import { MIN_EXPLORER_WIDTH, MIN_RESULTS_HEIGHT, Splitter } from './splitter'
import { keptConnections, pageCloseRisks, strayTabs } from './state/closing'
import { isBusy } from './state/model'
import type { AppState } from './state/model'
import { STORAGE_FULL, formattedNotice, notCopiedNotice } from './state/notices'
import { reducer } from './state/reducer'
import { heldSizes, keepRows } from './state/rows'
import { shownNames } from './tabNames'
import { forgetStraySql, initialState, keepClosed, loadClosed, loadSql, saveTabs, sqlStorage } from './state/storage'
import { databaseSwitches } from './switches'
import { QueryTabs, tabKeysDone } from './tabStrip'
import type { TabKeys } from './tabStrip'
import type { TabActions } from './tabMenu'
import { Toolbar, databaseBox, runButtons } from './toolbar'
import { useFileDrop } from './useFileDrop'
import { usePaneSizes } from './usePaneSizes'
import { windowClosing } from './windowClosing'
import { useWindowTitle } from './windowTitle'

/**
 * The page: its state, what does its work, and what is drawn. The work is done in modules of its own, which
 * are put together here once, and which have what they need of the page from `pageOf`.
 */
export function App() {
  const [state, dispatch] = useReducer(reducer, undefined, initialState)
  const stateRef = useRef<AppState>(state)
  stateRef.current = state
  const editorRef = useRef<EditorHandle>(null)
  const editorPartRef = useRef<HTMLDivElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const explorerRef = useRef<ObjectExplorerHandle>(null)
  const explorerPartRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const { documentRef, ...panes } = usePaneSizes()
  // Whether executing also shows each query's plan, as the commands have it.
  const [actualPlan, setActualPlan] = useState(false)
  /** Whether Help > Keyboard Shortcuts is open. */
  const [shortcuts, setShortcuts] = useState(false)

  /**
   * The database last chosen for each query window that has a switch the engine has not answered
   * yet, which the dropdown shows meanwhile. The engine makes a switch in turn with its other work
   * on databases, such as opening a large file for another window, so that can take seconds.
   */
  const [switching, setSwitching] = useState<ReadonlyMap<string, string>>(() => new Map())
  /**
   * The query windows with a run waiting, which the status bar says for as long as it waits: that
   * can be seconds, longer than a notice is shown.
   */
  const [waitingTabs, setWaitingTabs] = useState<ReadonlySet<string>>(() => new Set())

  // Made once: what they remember, as which runs wait, is for as long as the page is there.
  const [{ databases, runs, closing, scripts, files, actions, exports, commands, tabActions, restart }] = useState(() => {
    const page = pageOf({
      state: () => stateRef.current,
      dispatch,
      editor: () => editorRef.current,
      api: window.queryWorkshop,
      engine,
      switches: databaseSwitches((tabId, chosen) =>
        setSwitching((now) => {
          const next = new Map(now)
          if (chosen === null) next.delete(tabId)
          else next.set(tabId, chosen)
          return next
        })
      )
    })
    const closed = closedQueries({ start: loadClosed(), changed: keepClosed })
    const runs = queryRuns(page, { isClosing: (tabId) => closing.isClosing(tabId), onWaiting: setWaitingTabs, onNotStopped: () => void restart.ask() })
    const restart = engineRestart(page)
    const databases = attachedDatabases(page, runs.waits, (name) => explorerRef.current?.showDatabase(name))
    const scripts = scriptFiles(page, closed)
    const startingTabIds = new Set(state.tabs.map((tab) => tab.id))
    const closing = windowClosing(page, { closed, startingTabIds, runs, databases, scripts })
    const files = fileOpening(page, databases, runs, scripts)
    const actions = databaseActions(page, databases, runs, files)
    const exports = resultExports(page)
    const resultsPart = (): Element | null => resultsRef.current
    const commands = pageCommands(page, {
      runs,
      closing,
      scripts,
      files,
      databases: actions,
      exports,
      resultsPart,
      panes: () => ({ editor: editorPartRef.current, results: resultsRef.current, explorer: explorerPartRef.current }),
      databaseBox: () => toolbarRef.current?.querySelector<HTMLElement>('.database-box') ?? null,
      filterExplorer: () => {
        explorerRef.current?.focusFilter()
        return explorerRef.current !== null
      },
      onShortcuts: () => setShortcuts(true),
      onActualPlan: setActualPlan
    })
    const tabActions: TabActions = {
      save: (id) => void scripts.save(id, false),
      rename: (id, title) => dispatch({ type: 'renameTab', id, title }),
      move: (id, to) => dispatch({ type: 'moveTab', id, to }),
      closeAll: (ids) => void closing.closeAll(ids),
      copyPath: page.api.copyText,
      showInFolder: (path) =>
        void page.api.showInFolder(path).catch((error) => page.failed(`Could not open the folder of "${fileName(path)}"`, error, path)),
      sqlOf: (id) => page.editor()?.snapshot(id).text ?? loadSql(id),
      toEditor: () => page.editor()?.focus()
    }
    return { databases, runs, closing, scripts, files, actions, exports, commands, tabActions, restart }
  })

  const activeTab = state.tabs.find((tab) => tab.id === state.activeId) ?? state.tabs[0]
  useWindowTitle(state.tabs, activeTab)
  // Also while a result is being saved as Parquet: the engine is running its query again.
  const running = isBusy(activeTab)

  // Engine events: rows go to the row store, everything goes through the reducer.
  useEffect(() => {
    const unsubscribe = engine.subscribe((event) => {
      // The connections the engine has kept from before a reload. A window that did not come
      // back has nothing that could ever close its connection, which holds its temporary tables
      // and maybe a transaction that is in the way of detaching a database: it is closed, as
      // when a window is closed. Closing it counts as asking about it, so the second list does
      // not close it again.
      const kept = keptConnections(event)
      for (const tabId of strayTabs(stateRef.current.tabs, kept, engine.addressedTabs)) engine.send({ type: 'closeTab', tabId })
      keepRows(stateRef.current.tabs, event)
      databases.heard(event)
      dispatch({ type: 'engine', event, now: Date.now() })
      runs.heard(event)
    })
    engine.onConnected = () => {
      // This page still has the results of the engine before, which take up room for those of this one.
      const tabs = heldSizes(stateRef.current.tabs)
      if (Object.keys(tabs).length > 0) engine.send({ type: 'resultsHeld', tabs })
      databases.restore()
    }
    engine.connect()
    return () => {
      engine.onConnected = null
      unsubscribe()
    }
  }, [databases, runs])

  useNotStopped(state.tabs, dispatch)

  // Whatever could not be reopened is in the state now, and the list of what is open is remembered after it.
  useEffect(() => databases.unavailableListed(), [databases, state.unavailable])
  useEffect(() => databases.remember(), [databases, state.engine.state, state.catalog, state.unavailable])

  // Text left behind by query windows that did not come back would use up the space for good.
  useEffect(() => forgetStraySql(stateRef.current.tabs.map((tab) => tab.id)), [])

  const tabsSignature = state.tabs
    .map((tab) => `${tab.id}\n${tab.title}\n${tab.database}\n${tab.databaseFile}\n${tab.file?.path}\n${tab.file?.encoding}\n${tab.file?.stamp?.mtimeMs}\n${tab.file?.stamp?.size}\n${tab.file?.cr}\n${tab.file?.incomplete}\n${tab.file?.unfinished}\n${tab.file?.lost}\n${tab.dirty}`)
    .join('\n')
  useEffect(() => {
    saveTabs(stateRef.current)
  }, [tabsSignature, state.activeId, state.nextNumber])

  useEffect(() => {
    if (state.transactionsKnown) closing.transactionsKnown()
  }, [closing, state.transactionsKnown])

  useEffect(() => scripts.refreshAll(), [scripts])
  // Another program may have changed a script while the user was in it, and coming back is when to see that.
  useEffect(() => {
    const onFocus = (): void => void scripts.lookAtDisk()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [scripts])

  useEffect(
    () =>
      window.queryWorkshop.onCopyProblem((why) => {
        if (why !== null) dispatch({ type: 'notice', notice: notCopiedNotice(why) })
        else if (stateRef.current.notice?.notCopied) dispatch({ type: 'notice', notice: null })
      }),
    []
  )

  const onDropped = useCallback((paths: string[]) => void files.openFiles(paths, stateRef.current.activeId), [files])
  const onNothingDropped = useCallback(
    () => dispatch({ type: 'notice', notice: { text: 'Only files on this computer can be dropped here.', error: true } }),
    []
  )
  const dropping = useFileDrop(onDropped, onNothingDropped)

  useEffect(() => {
    // Capture phase, so the shortcuts win over the editor's own bindings.
    window.addEventListener('keydown', commands.onKeyDown, true)
    return () => window.removeEventListener('keydown', commands.onKeyDown, true)
  }, [commands])

  useEffect(() => {
    sqlStorage.onFull = () => dispatch({ type: 'notice', notice: STORAGE_FULL })
    // The browser may keep it to itself for a minute, and a crash would take that with it.
    sqlStorage.onStored = window.queryWorkshop.storageChanged
    // What was stored as the page started, before this.
    window.queryWorkshop.storageChanged()
    return () => {
      sqlStorage.onFull = null
      sqlStorage.onStored = null
    }
  }, [])

  // Before the window closes, the main process asks what would be lost.
  useEffect(() => {
    window.queryWorkshop.onCloseRequested(() => {
      // What was typed a moment ago is kept first, or is known not to fit.
      editorRef.current?.flushSaves()
      // So is the list of query windows, for which there may be room again as well.
      saveTabs(stateRef.current)
      // While the engine has not said which windows are inside a transaction, as just after a
      // reload, the answer says so: the main process asks the engine for those, which knows.
      return pageCloseRisks(stateRef.current)
    })
  }, [])

  // "Formatted." is only news for a moment; a problem, or news that warns, stays until the next action.
  useEffect(() => {
    if (!state.notice || state.notice.error || state.notice.stays) return
    const timer = setTimeout(() => dispatch({ type: 'notice', notice: null }), 4000)
    return () => clearTimeout(timer)
  }, [state.notice])

  useEffect(() => window.queryWorkshop.onCommand((command) => commands.run(command, 'menu')), [commands])

  // File > Open Recent.
  useEffect(() => publishRecent(), [])
  // The menu outlives the page; a new page starts with actual plans off.
  useEffect(() => window.queryWorkshop.setActualPlan(false), [])
  // Nor does a new page have Tab moving the keyboard: the menu's tick is told now, and whenever it changes.
  useEffect(() => window.queryWorkshop.setTabMovesFocus(state.tabMovesFocus), [state.tabMovesFocus])
  // This it keeps from one launch to the next, and the menu has it from the page.
  useEffect(() => window.queryWorkshop.setWordWrap(editorView().wordWrap), [])
  useEffect(() => window.queryWorkshop.onOpenRecent(files.openRecent), [files])

  useErrorMarks(state.tabs, () => editorRef.current)

  const formatSql = useCallback((sql: string, pieces?: PieceLine[]) => engine.format(sql, pieces), [])
  const onFormatted = useCallback(
    (outcome: FormatOutcome) => dispatch({ type: 'notice', notice: formattedNotice(outcome) }),
    []
  )
  // Kept in the state and not only said once: the status bar says it for as long as it is so.
  const onTabMovesFocus = useCallback((on: boolean) => dispatch({ type: 'tabMovesFocus', on }), [])
  const onExecute = useCallback(() => commands.run('execute', 'button'), [commands])
  const startsDirty = useCallback((tabId: string) => stateRef.current.tabs.find((tab) => tab.id === tabId)?.dirty ?? false, [])
  const onDirty = useCallback((tabId: string, dirty: boolean) => dispatch({ type: 'tabDirty', tabId, dirty }), [])

  const tabIds = state.tabs.map((tab) => tab.id)
  const tabIdsKey = tabIds.join('|')
  const stableTabIds = useRef(tabIds)
  if (stableTabIds.current.join('|') !== tabIdsKey) stableTabIds.current = tabIds

  // While a switch is pending the box shows the database chosen, where what is run next will run,
  // and not the one the window is leaving. It goes back if the switch fails.
  const box = databaseBox(state, switching.get(activeTab.id) ?? activeTab.database)
  // A run waiting for the window's switches can be called off from the toolbar too.
  const buttons = runButtons(activeTab, waitingTabs.has(activeTab.id))
  // Looked at as the window comes in front and as its text is first changed, or changed back: often enough to say how to
  // begin only where nothing has been.
  const empty = useMemo(
    () => activeTab.status === 'idle' && trimBlanks(tabActions.sqlOf(activeTab.id)) === '',
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [tabActions, activeTab.id, activeTab.status, activeTab.dirty]
  )
  const panelId = `${useId()}-panel`
  const tabIdOf = (id: string): string => `${panelId}-tab-${id}`

  // A run that starts or ends disables the toolbar control it was started, stopped or waited for
  // with, and a control that is disabled loses the keyboard: what is typed next would reach
  // nothing. The editor has it then, as after F5. Focus that is anywhere else is left alone.
  useLayoutEffect(() => {
    const held = document.activeElement
    if (held && toolbarRef.current?.contains(held) && held.matches(':disabled')) editorRef.current?.focus()
  }, [buttons.run, buttons.cancel, running])

  /**
   * The tab last gone to or closed with the keys in the tab strip, which is to have the keyboard
   * once that is done. Only set for a close as it is done: one that was asked about and called off
   * leaves the keyboard where it is.
   */
  const tabKeys = useRef<TabKeys | null>(null)
  // The editor takes the keyboard whenever its tab changes, which is what a click on a tab is for.
  // A tab gone to with the arrow keys, or closed with Delete, leaves the keyboard in the strip
  // instead, so the keys can go on from there. This runs after the editor's own effects, being
  // the page's.
  useEffect(() => {
    if (!tabKeysDone(tabKeys.current, state.activeId, state.tabs)) return
    tabKeys.current = null
    document.getElementById(tabIdOf(state.activeId))?.focus()
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [state.activeId, state.tabs])

  return (
    <div className="app">
      <Toolbar
        ref={toolbarRef}
        database={box}
        running={running}
        buttons={buttons}
        actualPlan={actualPlan}
        onCommand={(command) => commands.run(command, 'button')}
        onDatabase={(name) => void databases.switchDatabase(activeTab.id, name)}
      />

      <div className="workspace">
        <div className="explorer-wrap" ref={explorerPartRef} style={{ width: panes.explorerWidth }}>
          <ObjectExplorer
            ref={explorerRef}
            engine={state.engine}
            vocabulary={state.vocabulary}
            currentDatabase={activeTab.database}
            currentSchema={activeTab.schema}
            temporary={activeTab.temporary}
            catalog={state.catalog}
            catalogProblem={state.catalogProblem}
            unavailable={state.unavailable}
            actions={actions}
          />
        </div>
        <Splitter
          direction="vertical"
          label="Object Explorer width"
          grows={1}
          size={panes.explorerWidth}
          min={MIN_EXPLORER_WIDTH}
          max={panes.explorerMax}
          onResize={panes.setExplorerWidth}
        />

        <div className="document" ref={documentRef}>
          <QueryTabs
            tabs={state.tabs}
            activeId={activeTab.id}
            panelId={panelId}
            tabIdOf={tabIdOf}
            onActivate={(id, byKeys) => {
              // Gone to with the keys, the tab that is showing already keeps the keyboard: the editor does not take it.
              tabKeys.current = byKeys && id !== activeTab.id ? { activated: id } : null
              dispatch({ type: 'activate', id })
              // A click is to go on with the query, also on the tab that is showing, for which the editor does nothing.
              if (!byKeys && id === activeTab.id) editorRef.current?.focus()
            }}
            onClose={(id, byKeys) => {
              tabKeys.current = null
              void closing.close(id, byKeys ? () => (tabKeys.current = { closed: id }) : undefined)
            }}
            actions={tabActions}
          />

          <div
            className="editor-wrap"
            ref={editorPartRef}
            role="tabpanel"
            id={panelId}
            aria-labelledby={tabIdOf(activeTab.id)}
          >
            <Editor
              ref={editorRef}
              tabIds={stableTabIds.current}
              activeId={state.activeId}
              name={shownNames(state.tabs).get(activeTab.id) ?? activeTab.title}
              unsaved={activeTab.file !== null && activeTab.dirty}
              formatSql={formatSql}
              onFormatted={onFormatted}
              catalog={state.namedCatalog}
              database={activeTab.database}
              schema={activeTab.schema}
              temporary={activeTab.temporary}
              files={activeTab.files}
              vocabulary={state.vocabulary}
              startsDirty={startsDirty}
              onDirty={onDirty}
              onTabMovesFocus={onTabMovesFocus}
              onNoError={() => dispatch({ type: 'notice', notice: { text: 'No error is marked in this script.', error: false } })}
              onExecute={onExecute}
              onAppCommand={(command) => commands.run(command, 'button')}
            />
          </div>

          {state.resultsVisible && (
            // All that goes when the pane is hidden, the splitter too, so that a toggle can tell
            // whether the keyboard goes with it. It takes no room of its own in the layout.
            <div className="results-part" ref={resultsRef} style={{ display: 'contents' }}>
              <Splitter
                direction="horizontal"
                label="Results height"
                grows={-1}
                size={panes.resultsHeight}
                min={MIN_RESULTS_HEIGHT}
                max={panes.resultsMax}
                onResize={panes.setResultsHeight}
              />
              <div className="results-wrap" style={{ height: panes.resultsHeight }}>
                <ResultsPane
                  key={activeTab.id}
                  tab={activeTab}
                  onPane={(pane) => dispatch({ type: 'setPane', tabId: activeTab.id, pane })}
                  onSave={exports.save}
                  onProblem={(text) => dispatch({ type: 'notice', notice: { text, error: true } })}
                  onPlace={(place) => editorRef.current?.goTo(place, activeTab.script)}
                  onOpen={empty ? () => commands.run('openFile', 'button') : undefined}
                />
              </div>
            </div>
          )}
          <StatusBar
            engine={state.engine}
            tab={activeTab}
            databaseMissing={databaseBox(state, activeTab.database).missing}
            notice={state.notice}
            tabMovesFocus={state.tabMovesFocus}
            waitingFor={waitingTabs.has(activeTab.id) ? switching.get(activeTab.id) : undefined}
            onRestartEngine={() => void restart.ask()}
            onKeyboardLost={() => editorRef.current?.focus()}
            onGoToLine={() => editorRef.current?.command('goToLine')}
            onOpenQuery={files.openOffered}
            isOpen={(id) => state.tabs.some((tab) => tab.id === id)}
            onPlace={(place, script, id) => {
              // At once, so that the editor has the text of that window when it goes there.
              if (id !== activeTab.id) flushSync(() => dispatch({ type: 'activate', id }))
              editorRef.current?.goTo(place, script)
            }}
          />
        </div>
      </div>
      {shortcuts && <ShortcutsDialog onClose={() => setShortcuts(false)} onKeyboardLost={() => editorRef.current?.focus()} />}
      {dropping && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-message">Drop SQL, CSV, Parquet, JSON or database files to open them</div>
        </div>
      )}
    </div>
  )
}
