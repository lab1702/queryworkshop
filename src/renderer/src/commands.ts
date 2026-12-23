import type { AppCommand } from '../../shared/protocol'
import { commandForKey, editorKey, statementKeyInTextBox } from './commandKeys'
import type { DatabaseActions } from './components/ObjectExplorer'
import { dialogOpen } from './dialogs'
import { editorView, setEditorView } from './editorView'
import { EDIT_EVENT, FIND_EVENT, SELECT_ALL_EVENT, editTextBox } from './keys'
import type { Page } from './page'
import { nextPane } from './panes'
import type { Panes } from './panes'
import { clearRecent } from './recent'
import type { QueryRuns } from './runs'
import type { ScriptFiles } from './scriptFiles'
import type { ResultSet } from './state/model'
import { activeGrid } from './state/rows'

/** Where a command comes from. */
export type CommandSource = 'key' | 'menu' | 'button'

/** What the commands are done with. */
export interface CommandParts {
  runs: Pick<QueryRuns, 'execute' | 'cancel'>
  closing: { close(tabId: string): Promise<unknown> }
  scripts: Pick<ScriptFiles, 'save' | 'saveAll' | 'reopenClosed'>
  files: { openFiles(paths: string[], tabId: string): Promise<void> }
  databases: Pick<DatabaseActions, 'open' | 'refresh'>
  exports: { save(result: ResultSet | undefined): Promise<void> }
  /** What goes away when the results pane is hidden, or null while it is. */
  resultsPart(): Element | null
  /** The panes F6 goes between, as they are now. */
  panes(): Panes
  /** The database dropdown of the toolbar. */
  databaseBox(): HTMLElement | null
  /** Goes to the filter of Object Explorer. False when that has none to go to. */
  filterExplorer(): boolean
  /** Shows the list of the keyboard shortcuts. */
  onShortcuts(): void
  /** Told whether executing also shows each query's plan, for the toolbar. */
  onActualPlan(on: boolean): void
}

/** The commands of the menu, the toolbar and the shortcuts. */
export function pageCommands(page: Page, parts: CommandParts) {
  const { state, dispatch, failed, api, switches } = page
  const { runs, closing, scripts, files, databases, exports } = parts

  /** Whether executing also shows each query's plan. */
  let actualPlan = false
  let lastShortcut: { command: AppCommand; source: CommandSource; at: number } | null = null
  const run = (asked: AppCommand, source: CommandSource): void => {
    // The same key press, whichever of the two names it comes under: the menu's item is Execute.
    const command = asked === 'executeOrRefresh' ? 'execute' : asked
    // On some platforms a shortcut reaches both the key listener and the menu; act on the first only.
    if (source !== 'button') {
      const now = performance.now()
      const last = lastShortcut
      if (last && last.command === command && last.source !== source && now - last.at < 150) return
      lastShortcut = { command, source, at: now }
    }

    // Not held back by an open dialog: the menu has already changed its tick, and must agree with what happens.
    if (command === 'toggleActualPlan') {
      const on = !actualPlan
      actualPlan = on
      parts.onActualPlan(on)
      api.setActualPlan(on)
      // Its button shows it too, but only to who looks there, and it changes what every later run does.
      const text = on ? 'Actual plans are on: each query you execute also shows its plan.' : 'Actual plans are off.'
      dispatch({ type: 'notice', notice: { text, error: false } })
      return
    }
    // Nor is View > Tab Moves Focus, for the same reason. The editor behind a dialog cannot have the keyboard, but
    // its mode changes all the same. Without an editor nothing changes, and the menu is told so.
    if (command === 'toggleTabFocus') {
      const editor = page.editor()
      if (editor) editor.command(command)
      else api.setTabMovesFocus(state().tabMovesFocus)
      return
    }
    // Nor are these, which leave the keyboard where it is.
    if (command === 'toggleWordWrap') {
      setEditorView({ wordWrap: !editorView().wordWrap })
      api.setWordWrap(editorView().wordWrap)
      return
    }
    if (command === 'largerText' || command === 'smallerText' || command === 'normalText') {
      const steps = { largerText: 1, smallerText: -1, normalText: 0 }[command]
      setEditorView({ textZoom: steps === 0 ? 0 : editorView().textZoom + steps })
      return
    }
    // Nor is this: it needs no query window, and main counts it done once it is sent.
    if (command === 'clearRecent') {
      clearRecent()
      return
    }
    // Nor this, as the text in a dialog can be selected too. It is for what has the keyboard, and
    // where neither the grid nor the editor does, for the browser's own Select All.
    if (command === 'selectAll') {
      const asked = new CustomEvent(SELECT_ALL_EVENT, { bubbles: true, cancelable: true })
      if ((document.activeElement ?? document.body).dispatchEvent(asked)) document.execCommand('selectAll')
      return
    }
    if (command === 'undo' || command === 'redo' || command === 'delete') {
      const asked = new CustomEvent(EDIT_EVENT, { bubbles: true, cancelable: true, detail: command })
      if ((document.activeElement ?? document.body).dispatchEvent(asked)) editTextBox(command)
      return
    }
    if (dialogOpen()) return
    const current = state()
    const tab = current.tabs.find((t) => t.id === current.activeId)
    if (!tab) return
    // A name still being typed in a tab is taken first, as going elsewhere takes it: Save suggests it, and the box is
    // gone once the window is on a file.
    if ((command === 'saveFile' || command === 'saveFileAs') && document.activeElement?.matches('.doc-tab-rename')) page.editor()?.focus()
    switch (command) {
      case 'execute':
        // As in SSMS, F5 is for what has the keyboard: run from the tree, a script could change data a second time.
        if (asked === 'executeOrRefresh' && parts.panes().explorer?.contains(document.activeElement)) {
          databases.refresh()
          break
        }
        runs.execute(tab, actualPlan ? 'actual' : undefined)
        break
      case 'executeStatement':
        runs.execute(tab, actualPlan ? 'actual' : undefined, true)
        break
      case 'estimatedPlan':
        runs.execute(tab, 'estimated')
        break
      case 'cancel':
        runs.cancel(tab)
        break
      case 'newQuery':
        // It starts in the database the window was last put in, as its dropdown shows, also while
        // the engine has not yet made that switch.
        dispatch({ type: 'newTab', id: crypto.randomUUID(), database: switches.chosen(tab.id) })
        break
      case 'closeQuery':
        void closing.close(tab.id)
        break
      case 'reopenQuery':
        void scripts.reopenClosed()
        break
      case 'openFile':
        void api.chooseFiles().then(
          (paths) => (paths.length > 0 ? files.openFiles(paths, tab.id) : undefined),
          (error: unknown) => failed('Could not open', error)
        )
        break
      case 'saveFile':
        void scripts.save(tab.id, false)
        break
      case 'saveFileAs':
        void scripts.save(tab.id, true)
        break
      case 'saveAll':
        void scripts.saveAll()
        break
      case 'nextQuery':
      case 'previousQuery': {
        const index = current.tabs.indexOf(tab)
        const step = command === 'nextQuery' ? 1 : current.tabs.length - 1
        dispatch({ type: 'activate', id: current.tabs[(index + step) % current.tabs.length].id })
        break
      }
      case 'toggleResults':
        // Hiding the pane takes away a grid, a tab or the splitter above it that has focus, and
        // the keys would then reach nothing at all. The editor has them instead.
        if (current.resultsVisible && parts.resultsPart()?.contains(document.activeElement)) page.editor()?.focus()
        dispatch({ type: 'toggleResults' })
        break
      case 'format':
        page.editor()?.format()
        break
      case 'find':
        // What has the keyboard is what is searched: Object Explorer has a filter of its own for that.
        if (parts.panes().explorer?.contains(document.activeElement) && parts.filterExplorer()) break
        // So do the results, while a grid has the keyboard.
        if (!(document.activeElement ?? document.body).dispatchEvent(new CustomEvent(FIND_EVENT, { bubbles: true, cancelable: true }))) break
        page.editor()?.command(command)
        break
      case 'replace':
      case 'goToLine':
      case 'toggleComment':
      case 'upperCase':
      case 'lowerCase':
        page.editor()?.command(command)
        break
      case 'nextPane':
      case 'previousPane':
        nextPane(parts.panes(), document.activeElement, command === 'nextPane' ? 1 : -1, () => page.editor()?.focus())
        break
      case 'chooseDatabase': {
        const box = parts.databaseBox()
        // It is not to be used while the window is busy, and then cannot have the keyboard.
        if (box && !box.matches(':disabled')) box.focus()
        else dispatch({ type: 'notice', notice: { text: 'The database can be changed once the query has finished.', error: false } })
        break
      }
      case 'showShortcuts':
        parts.onShortcuts()
        break
      case 'openDatabase':
        databases.open('open')
        break
      case 'openDatabaseReadOnly':
        databases.open('readOnly')
        break
      case 'newDatabase':
        databases.open('create')
        break
      case 'saveResults':
        void exports.save(tab.results.find((result) => result.key === activeGrid.key) ?? tab.results[0])
        break
    }
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    // Undone, found or commented by the editor itself: the menu, where the key reaches it too, must not do so again.
    const inEditor = editorKey(event, api.platform === 'darwin')
    if (inEditor && (event.target as Element | null)?.closest?.('.monaco-editor')) {
      lastShortcut = { command: inEditor, source: 'key', at: performance.now() }
    }
    // Nor may it run a statement for a key that is for a text box.
    if (statementKeyInTextBox(event, api.platform === 'darwin')) {
      lastShortcut = { command: 'executeStatement', source: 'key', at: performance.now() }
    }
    const command = commandForKey(event, api.platform === 'darwin')
    if (!command) return
    // A dialog is in front: the shortcuts are for what is behind it.
    if (dialogOpen()) return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) run(command, 'key')
  }

  return { run, onKeyDown }
}
