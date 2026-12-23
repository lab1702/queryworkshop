/** What the list of commands (F1) has, and the keys it shows: people look keys up there, so each must do what it says. */
import * as monaco from 'monaco-editor/editor/editor.api.js'
import type { AppCommand, HelpPage } from '../../shared/protocol'

/** What the list has of the menus that is no command of the page's or is for the script alone here, and the errors marked in it. */
export type PaletteAction = HelpPage | 'undo' | 'redo' | 'selectAll' | 'toggleDarkMode' | 'zoomIn' | 'zoomOut' | 'resetZoom' | 'nextError' | 'previousError'

export interface PaletteCommand {
  command: AppCommand | PaletteAction
  /** As its menu has it, a key without a name of its own included. */
  label: string
  /** The key, as the menu has it. The page takes it before the editor hears of it, so it is only shown. */
  key?: string
}

/**
 * The commands of the menus, in their order, but for those the editor adds with a key of their own: Execute, Execute
 * Statement, Format SQL and the ones for errors. Of the Edit menu, Monaco has those from Find on itself. Cut, Copy and
 * Paste are not there, nor is what Electron does by itself, as Exit.
 */
export function paletteCommands(platform: string): PaletteCommand[] {
  const mac = platform === 'darwin'
  return [
    { command: 'newQuery', label: 'New Query', key: 'CmdOrCtrl+N' },
    { command: 'openFile', label: 'Open…', key: 'CmdOrCtrl+O' },
    { command: 'clearRecent', label: 'Clear Recent Files' },
    { command: 'saveFile', label: 'Save', key: 'CmdOrCtrl+S' },
    { command: 'saveFileAs', label: 'Save As…', key: 'CmdOrCtrl+Shift+S' },
    { command: 'saveAll', label: 'Save All' },
    { command: 'closeQuery', label: 'Close Query', key: mac ? 'Cmd+W' : 'Ctrl+F4' },
    { command: 'reopenQuery', label: 'Reopen Closed Query', key: 'CmdOrCtrl+Shift+T' },
    { command: 'openDatabase', label: 'Open Database…' },
    { command: 'openDatabaseReadOnly', label: 'Open Database Read-Only…' },
    { command: 'newDatabase', label: 'New Database…' },
    { command: 'saveResults', label: 'Save Results As…' },
    { command: 'undo', label: 'Undo', key: 'CmdOrCtrl+Z' },
    { command: 'redo', label: 'Redo', key: platform === 'win32' ? 'Ctrl+Y' : 'CmdOrCtrl+Shift+Z' },
    { command: 'selectAll', label: 'Select All', key: 'CmdOrCtrl+A' },
    { command: 'cancel', label: mac ? 'Cancel Executing Query' : 'Cancel Executing Query (Alt+Break)' },
    { command: 'estimatedPlan', label: 'Display Estimated Execution Plan', key: 'CmdOrCtrl+L' },
    { command: 'toggleActualPlan', label: 'Include Actual Execution Plan', key: mac ? 'Cmd+Shift+M' : 'Ctrl+M' },
    { command: 'chooseDatabase', label: 'Change Database', ...(mac ? {} : { key: 'Ctrl+U' }) },
    { command: 'toggleResults', label: 'Results Pane', key: 'CmdOrCtrl+R' },
    { command: 'toggleDarkMode', label: 'Dark Mode' },
    { command: 'toggleWordWrap', label: 'Word Wrap', ...(mac ? {} : { key: 'Alt+Z' }) },
    { command: 'nextPane', label: 'Next Pane', key: 'F6' },
    { command: 'previousPane', label: 'Previous Pane', key: 'Shift+F6' },
    { command: 'nextQuery', label: 'Next Query', key: 'Ctrl+Tab' },
    { command: 'previousQuery', label: 'Previous Query', key: 'Ctrl+Shift+Tab' },
    { command: 'toggleTabFocus', label: 'Tab Moves Focus', key: 'Ctrl+Shift+M' },
    { command: 'largerText', label: 'Query Text Size: Larger' },
    { command: 'smallerText', label: 'Query Text Size: Smaller' },
    { command: 'normalText', label: 'Query Text Size: Normal' },
    // The key for larger is on another place of each keyboard, which Monaco has no name for.
    { command: 'zoomIn', label: `Zoom Window In (${mac ? 'Cmd' : 'Ctrl'}+Plus)` },
    { command: 'zoomOut', label: 'Zoom Window Out', key: 'CmdOrCtrl+-' },
    { command: 'resetZoom', label: 'Reset Window Zoom', key: 'CmdOrCtrl+0' },
    { command: 'showShortcuts', label: 'Keyboard Shortcuts' },
    { command: 'documentation', label: 'Documentation' },
    { command: 'comingFromSqlServer', label: 'Coming from SQL Server' },
    { command: 'reportProblem', label: 'Report a Problem' },
    { command: 'logFolder', label: 'Open Log Folder' },
    { command: 'downloads', label: 'Downloads and Release Notes' }
  ]
}

/** Keys Monaco has for its own commands that the page takes for something else, and which it would go on showing. */
export function takenKeys(mac: boolean): [key: string, command: string][] {
  return [
    ['CmdOrCtrl+L', 'expandLineSelection'],
    ['CmdOrCtrl+Enter', 'editor.action.insertLineAfter'],
    ['CmdOrCtrl+K CmdOrCtrl+D', 'editor.action.moveSelectionToNextFindMatch'],
    // The second of the two is Display Estimated Execution Plan also when it comes after the first.
    ['CmdOrCtrl+K CmdOrCtrl+L', 'editor.toggleFold'],
    ['CmdOrCtrl+Shift+L', 'editor.action.selectHighlights'],
    ['Shift+Alt+F', 'editor.action.formatDocument'],
    ...(mac ? ([['Cmd+E', 'actions.findWithSelection']] as [string, string][]) : []),
    // It knows nothing of the errors that are marked.
    ['Alt+F8', 'editor.action.marker.next'],
    ['Shift+Alt+F8', 'editor.action.marker.prev'],
    ['F8', 'editor.action.marker.nextInFiles'],
    ['Shift+F8', 'editor.action.marker.prevInFiles']
  ]
}

/** What of Monaco's own is not in the list: it does nothing here, is for who works on Monaco, or is there by another name. */
export const HIDDEN: ReadonlySet<string> = new Set([
  'editor.action.formatDocument',
  'editor.action.formatSelection',
  'editor.action.marker.next',
  'editor.action.marker.prev',
  'editor.action.marker.nextInFiles',
  'editor.action.marker.prevInFiles',
  'editor.action.fontZoomIn',
  'editor.action.fontZoomOut',
  'editor.action.fontZoomReset',
  'editor.action.toggleHighContrast',
  'editor.action.forceRetokenize',
  'editor.action.inspectTokens',
  'editor.action.debugEditorGpuRenderer',
  'editor.action.showDefinitionPreviewHover',
  'editor.action.inlineSuggest.trigger',
  'editor.action.inlineSuggest.toggleShowCollapsed',
  'editor.toggleImportFold'
])

/** What Monaco calls the keys that have another name in the menus. */
const KEY_NAMES: Record<string, keyof typeof monaco.KeyCode> = { '-': 'Minus', '0': 'Digit0' }

/** A key as the menus write it, or two pressed one after the other, as Monaco has it. */
export function keyNumber(key: string, mac: boolean): number {
  const [first, second] = key.split(' ').map((chord) =>
    chord.split('+').reduce((sum, part) => {
      if (part === 'CmdOrCtrl' || part === 'Cmd' || (part === 'Ctrl' && !mac)) return sum | monaco.KeyMod.CtrlCmd
      if (part === 'Ctrl') return sum | monaco.KeyMod.WinCtrl
      if (part === 'Shift') return sum | monaco.KeyMod.Shift
      if (part === 'Alt') return sum | monaco.KeyMod.Alt
      const name = KEY_NAMES[part] ?? ((/^[A-Z]$/.test(part) ? `Key${part}` : part) as keyof typeof monaco.KeyCode)
      return sum | monaco.KeyCode[name]
    }, 0)
  )
  return second === undefined ? first : monaco.KeyMod.chord(first, second)
}

/** A condition that is never met, for a key that is only shown. Of a command with one key Monaco shows it all the same. */
export const ONLY_SHOWN = 'queryWorkshopOnlyShown'

/** Takes what is hidden out of the list, and Monaco's names for formatting out of the right-click menu. */
export function tidyCommands(editor: monaco.editor.IStandaloneCodeEditor): void {
  const supported = editor.getSupportedActions.bind(editor)
  editor.getSupportedActions = () => supported().filter(({ id }) => !HIDDEN.has(id))
  const menu = editor.getContribution('editor.contrib.contextmenu') as unknown as {
    _getMenuActions?(...args: unknown[]): { id: string }[]
  } | null
  const items = menu?._getMenuActions?.bind(menu)
  if (menu && items) menu._getMenuActions = (...args) => items(...args).filter(({ id }) => !HIDDEN.has(id))
}
