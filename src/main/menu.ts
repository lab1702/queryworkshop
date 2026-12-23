import { app, BrowserWindow, Menu, shell } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import type { AppCommand, HelpPage } from '../shared/protocol'
import { problemReportUrl } from './problemReport'

/** Ctrl+M as in SSMS; on macOS that key minimizes the window. */
const ACTUAL_PLAN_KEY = process.platform === 'darwin' ? 'Cmd+Shift+M' : 'Ctrl+M'
/**
 * Ctrl+F4 as in SSMS. On macOS it is Cmd+W, which closes a tab in every
 * program that has tabs; the window is closed with Cmd+Shift+W there. The
 * page does not listen for Cmd+W: on macOS the menu acts on its own shortcuts.
 */
const CLOSE_QUERY_KEY = process.platform === 'darwin' ? 'Cmd+W' : 'Ctrl+F4'

/**
 * The editor's own keys for these, which show here where to find it. On macOS Cmd+H hides the app, so replacing
 * is Cmd+Alt+F there. Go to Line and Tab Moves Focus are on Ctrl on macOS as well: Cmd+G finds the next match.
 */
const REPLACE_KEY = process.platform === 'darwin' ? 'Cmd+Alt+F' : 'Ctrl+H'
const GO_TO_LINE_KEY = 'Ctrl+G'
const TAB_MOVES_FOCUS_KEY = 'Ctrl+Shift+M'

/**
 * Electron has no accelerator name for the Break key, so the hint is part of the label.
 * Not on macOS: a Mac keyboard has no Break key, and the item itself is how to cancel there.
 */
const CANCEL_LABEL =
  process.platform === 'darwin' ? '&Cancel Executing Query' : '&Cancel Executing Query (Alt+Break)'

/**
 * More keys for the zoom, as browsers have them: the + key without Shift, and the number pad's. An item has one key, so
 * each of these has an item of its own, which is not shown. A hidden item's key works all the same.
 */
const ZOOM_KEYS: ['zoomIn' | 'zoomOut' | 'resetZoom', string][] = [
  ['zoomIn', 'CmdOrCtrl+='],
  ['zoomIn', 'CmdOrCtrl+numadd'],
  ['zoomOut', 'CmdOrCtrl+numsub'],
  ['resetZoom', 'CmdOrCtrl+num0']
]

/** The project's page. Its releases are all listed under /releases; /releases/latest leaves out the betas. */
const PROJECT_URL = 'https://github.com/lab1702/queryworkshop'

/** The address of what a Help item opens in the browser. */
const HELP_URLS: Record<Exclude<HelpPage, 'logFolder'>, () => string> = {
  documentation: () => `${PROJECT_URL}/blob/main/docs/guide.md`,
  comingFromSqlServer: () => `${PROJECT_URL}/blob/main/docs/guide.md#coming-from-sql-server`,
  reportProblem: () => problemReportUrl(PROJECT_URL, app.getVersion()),
  downloads: () => `${PROJECT_URL}/releases`
}

/** Opens what a Help item is for, as its name comes from the page too: any other does nothing. */
export function openHelp(page: unknown, openLogFolder: () => void): void {
  if (page === 'logFolder') return openLogFolder()
  if (typeof page !== 'string' || !Object.hasOwn(HELP_URLS, page)) return
  // Without a browser to open it in there is nothing more to do.
  void shell.openExternal(HELP_URLS[page as keyof typeof HELP_URLS]()).catch(() => {})
}

/** What the Edit menu of a Mac program has below Select All. */
const MAC_EDIT_ITEMS: MenuItemConstructorOptions[] = [
  { type: 'separator' },
  {
    label: 'Substitutions',
    submenu: [
      { role: 'showSubstitutions' },
      { type: 'separator' },
      { role: 'toggleSmartQuotes' },
      { role: 'toggleSmartDashes' },
      { role: 'toggleTextReplacement' }
    ]
  },
  { label: 'Speech', submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] }
]

/**
 * Builds the application menu. The shortcuts shown here are handled by the
 * renderer's own key listener, so they are displayed but not registered
 * (`registerAccelerator: false`). That flag has no effect on macOS, so the
 * renderer also ignores a menu command that immediately follows the same
 * command from the keyboard.
 */
export interface MenuState {
  /** The files File > Open Recent lists, most recent first. */
  recent: string[]
  /** Whether Query > Include Actual Execution Plan is ticked. */
  actualPlan: boolean
  /** Whether View > Dark Mode is ticked. */
  dark: boolean
  /** Whether View > Tab Moves Focus is ticked: Tab then leaves the editor instead of indenting. */
  tabMovesFocus: boolean
  /** Whether View > Word Wrap is ticked. */
  wordWrap: boolean
}

/** Passes a command, or a recent file to open, on to the page. */
export type SendToPage = (channel: 'app:command' | 'app:openRecent', value: string) => void

/** Switches the theme; the main process does that itself, without the page. */
export type SetDark = (on: boolean) => void

export function installMenu(
  send: SendToPage,
  { recent, actualPlan, dark, tabMovesFocus, wordWrap }: MenuState = { recent: [], actualPlan: false, dark: false, tabMovesFocus: false, wordWrap: false },
  setDark: SetDark = () => {},
  openLogFolder: () => void = () => {}
): void {
  const command = (label: string, id: AppCommand, accelerator?: string): MenuItemConstructorOptions => ({
    label,
    accelerator,
    registerAccelerator: false,
    click: () => send('app:command', id)
  })

  const help = (label: string, page: HelpPage): MenuItemConstructorOptions => ({ label, click: () => openHelp(page, openLogFolder) })

  /**
   * The system's own Select All reaches neither a grid nor the editor, and its Undo, Redo and Delete not the
   * editor, so the page is asked, which knows what has the keyboard. On macOS an open or save dialog takes
   * these items' keys too, and no window of the app has the keyboard then: they are for the name in the
   * dialog, which `action` reaches.
   */
  const edit = (label: string, id: AppCommand, action: string, accelerator?: string): MenuItemConstructorOptions => ({
    ...command(label, id, accelerator),
    click: (_item, window) => {
      if (process.platform === 'darwin' && !(window ?? BrowserWindow.getFocusedWindow())) Menu.sendActionToFirstResponder(action)
      else send('app:command', id)
    }
  })

  /**
   * Something for the editor alone. On macOS these keys come here as well while an open or save dialog has the
   * keyboard: the editor behind it must not begin to search then, and the dialog has no such things itself.
   */
  const inEditor = (label: string, id: AppCommand, accelerator: string): MenuItemConstructorOptions => ({
    ...command(label, id, accelerator),
    click: (_item, window) => {
      if (process.platform !== 'darwin' || (window ?? BrowserWindow.getFocusedWindow())) send('app:command', id)
    }
  })

  const recentItems: MenuItemConstructorOptions[] = recent.map((path, index) => ({
    // An & in a label marks the next letter as its shortcut; doubled, it is just an &.
    label: `${index < 9 ? `&${index + 1}  ` : ''}${path.replaceAll('&', '&&')}`,
    click: () => send('app:openRecent', path)
  }))

  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' } as MenuItemConstructorOptions] : []),
    {
      label: '&File',
      submenu: [
        command('&New Query', 'newQuery', 'CmdOrCtrl+N'),
        command('&Open…', 'openFile', 'CmdOrCtrl+O'),
        {
          label: 'Open &Recent',
          submenu:
            recent.length === 0
              ? [{ label: 'No Recent Files', enabled: false }]
              : [...recentItems, { type: 'separator' }, command('&Clear Recent Files', 'clearRecent')]
        },
        command('&Save', 'saveFile', 'CmdOrCtrl+S'),
        command('Save &As…', 'saveFileAs', 'CmdOrCtrl+Shift+S'),
        // Without a key: SSMS has it on Ctrl+Shift+S, which is Save As here, as in most programs.
        command('Sa&ve All', 'saveAll'),
        command('&Close Query', 'closeQuery', CLOSE_QUERY_KEY),
        command('Reopen C&losed Query', 'reopenQuery', 'CmdOrCtrl+Shift+T'),
        { type: 'separator' },
        command('Open Data&base…', 'openDatabase'),
        // Not R, which is Open Recent's: every item of a menu has a letter of its own.
        command('Open Database Read-Onl&y…', 'openDatabaseReadOnly'),
        command('New &Database…', 'newDatabase'),
        { type: 'separator' },
        command('Save Res&ults As…', 'saveResults'),
        { type: 'separator' },
        process.platform === 'darwin'
          ? { role: 'close', label: 'Close Window', accelerator: 'Cmd+Shift+W' }
          : { role: 'quit', label: 'E&xit' }
      ]
    },
    {
      // The items the role gives by itself, but for those the page does.
      role: 'editMenu',
      label: '&Edit',
      submenu: [
        edit('Undo', 'undo', 'undo:', 'CmdOrCtrl+Z'),
        edit('Redo', 'redo', 'redo:', process.platform === 'win32' ? 'Ctrl+Y' : 'CmdOrCtrl+Shift+Z'),
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        ...(process.platform === 'darwin' ? [{ role: 'pasteAndMatchStyle' } as MenuItemConstructorOptions] : []),
        edit('Delete', 'delete', 'delete:'),
        ...(process.platform === 'darwin' ? [] : [{ type: 'separator' } as MenuItemConstructorOptions]),
        edit('Select All', 'selectAll', 'selectAll:', 'CmdOrCtrl+A'),
        { type: 'separator' },
        inEditor('&Find…', 'find', 'CmdOrCtrl+F'),
        // Not R: the items above have no letter marked, and are found by their first one, as Redo is by R.
        inEditor('R&eplace…', 'replace', REPLACE_KEY),
        inEditor('&Go to Line…', 'goToLine', GO_TO_LINE_KEY),
        inEditor('&Toggle Line Comment', 'toggleComment', 'CmdOrCtrl+/'),
        // As SSMS has them, under Advanced. Not U, which finds Undo.
        inEditor('M&ake Uppercase', 'upperCase', 'CmdOrCtrl+Shift+U'),
        inEditor('Make &Lowercase', 'lowerCase', 'CmdOrCtrl+Shift+L'),
        ...(process.platform === 'darwin' ? MAC_EDIT_ITEMS : [])
      ]
    },
    {
      label: '&Query',
      submenu: [
        {
          ...command('E&xecute', 'execute', 'F5'),
          // On macOS the menu acts on F5 itself, which is for Object Explorer while that has the keyboard. Electron
          // does not tell the key from choosing the item with the keyboard, which then refreshes there as well.
          click: (_item, _window, event) =>
            send('app:command', process.platform === 'darwin' && event?.triggeredByAccelerator ? 'executeOrRefresh' : 'execute')
        },
        command('Execute &Statement', 'executeStatement', 'CmdOrCtrl+Enter'),
        command(CANCEL_LABEL, 'cancel'),
        { type: 'separator' },
        command('Display &Estimated Execution Plan', 'estimatedPlan', 'CmdOrCtrl+L'),
        {
          ...command('Include &Actual Execution Plan', 'toggleActualPlan', ACTUAL_PLAN_KEY),
          type: 'checkbox',
          checked: actualPlan
        },
        { type: 'separator' },
        command('&Format SQL', 'format', 'Shift+Alt+F'),
        { type: 'separator' },
        // As in SSMS. Cmd+U underlines in the programs of a Mac.
        command('Change &Database', 'chooseDatabase', process.platform === 'darwin' ? undefined : 'Ctrl+U')
      ]
    },
    {
      label: '&View',
      submenu: [
        command('&Results Pane', 'toggleResults', 'CmdOrCtrl+R'),
        // The same as the button at the right of the toolbar.
        { label: '&Dark Mode', type: 'checkbox', checked: dark, click: (item) => setDark(item.checked) },
        // No key on macOS, where the menu would take it before the page does: Option types characters there.
        { ...command('&Word Wrap', 'toggleWordWrap', process.platform === 'darwin' ? undefined : 'Alt+Z'), type: 'checkbox', checked: wordWrap },
        { type: 'separator' },
        command('&Next Pane', 'nextPane', 'F6'),
        command('&Previous Pane', 'previousPane', 'Shift+F6'),
        // Not T, which the two Toggle items below are found by.
        {
          ...command('Tab &Moves Focus', 'toggleTabFocus', TAB_MOVES_FOCUS_KEY),
          type: 'checkbox',
          checked: tabMovesFocus
        },
        { type: 'separator' },
        {
          label: '&Query Text Size',
          submenu: [command('&Larger', 'largerText'), command('&Smaller', 'smallerText'), command('&Normal', 'normalText')]
        },
        // Named for what they are of, to be told from the size of the query text alone.
        { role: 'zoomIn', label: 'Zoom Window &In' },
        { role: 'zoomOut', label: 'Zoom Window &Out' },
        { role: 'resetZoom', label: 'Reset Window &Zoom' },
        ...ZOOM_KEYS.map(([role, accelerator]): MenuItemConstructorOptions => ({ role, accelerator, visible: false })),
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' }
      ]
    },
    // Minimize, Zoom and Bring All to Front, which every Mac program has.
    ...(process.platform === 'darwin' ? [{ role: 'windowMenu' } as MenuItemConstructorOptions] : []),
    {
      role: 'help',
      label: '&Help',
      submenu: [
        command('&Keyboard Shortcuts', 'showShortcuts'),
        help('Documen&tation', 'documentation'),
        help('Coming from &SQL Server', 'comingFromSqlServer'),
        { type: 'separator' },
        help('&Report a Problem', 'reportProblem'),
        help('Open &Log Folder', 'logFolder'),
        help('&Downloads and Release Notes', 'downloads'),
        { type: 'separator' },
        { label: `Query Workshop ${app.getVersion()}`, enabled: false }
      ]
    }
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
