import { app, BrowserWindow, Menu, shell } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import type { AppCommand } from '../shared/protocol'

/** Ctrl+M as in SSMS; on macOS that key minimizes the window. */
const ACTUAL_PLAN_KEY = process.platform === 'darwin' ? 'Cmd+Shift+M' : 'Ctrl+M'
/**
 * Ctrl+F4 as in SSMS. On macOS it is Cmd+W, which closes a tab in every
 * program that has tabs; the window is closed with Cmd+Shift+W there. The
 * page does not listen for Cmd+W: on macOS the menu acts on its own shortcuts.
 */
const CLOSE_QUERY_KEY = process.platform === 'darwin' ? 'Cmd+W' : 'Ctrl+F4'

/**
 * Electron has no accelerator name for the Break key, so the hint is part of the label.
 * Not on macOS: a Mac keyboard has no Break key, and the item itself is how to cancel there.
 */
const CANCEL_LABEL =
  process.platform === 'darwin' ? '&Cancel Executing Query' : '&Cancel Executing Query (Alt+Break)'

/** The project's page. Its releases are all listed under /releases; /releases/latest leaves out the betas. */
const PROJECT_URL = 'https://github.com/lab1702/queryworkshop'

/** A Help item that opens a page in the browser. */
const webLink = (label: string, url: string): MenuItemConstructorOptions => ({
  label,
  // Without a browser to open it in there is nothing more to do.
  click: () => void shell.openExternal(url).catch(() => {})
})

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
}

/** Passes a command, or a recent file to open, on to the page. */
export type SendToPage = (channel: 'app:command' | 'app:openRecent', value: string) => void

/** Switches the theme; the main process does that itself, without the page. */
export type SetDark = (on: boolean) => void

export function installMenu(
  send: SendToPage,
  { recent, actualPlan, dark }: MenuState = { recent: [], actualPlan: false, dark: false },
  setDark: SetDark = () => {}
): void {
  const command = (label: string, id: AppCommand, accelerator?: string): MenuItemConstructorOptions => ({
    label,
    accelerator,
    registerAccelerator: false,
    click: () => send('app:command', id)
  })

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
        ...(process.platform === 'darwin' ? MAC_EDIT_ITEMS : [])
      ]
    },
    {
      label: '&Query',
      submenu: [
        command('E&xecute', 'execute', 'F5'),
        command(CANCEL_LABEL, 'cancel'),
        { type: 'separator' },
        command('Display &Estimated Execution Plan', 'estimatedPlan', 'CmdOrCtrl+L'),
        {
          ...command('Include &Actual Execution Plan', 'toggleActualPlan', ACTUAL_PLAN_KEY),
          type: 'checkbox',
          checked: actualPlan
        },
        { type: 'separator' },
        command('&Format SQL', 'format', 'Shift+Alt+F')
      ]
    },
    {
      label: '&View',
      submenu: [
        command('&Results Pane', 'toggleResults', 'CmdOrCtrl+R'),
        // The same as the button at the right of the toolbar.
        { label: '&Dark Mode', type: 'checkbox', checked: dark, click: (item) => setDark(item.checked) },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' }
      ]
    },
    // Minimize, Zoom and Bring All to Front, which every Mac program has.
    ...(process.platform === 'darwin' ? [{ role: 'windowMenu' } as MenuItemConstructorOptions] : []),
    {
      role: 'help',
      submenu: [
        webLink('&Report a Problem', `${PROJECT_URL}/issues`),
        webLink('&Downloads and Release Notes', `${PROJECT_URL}/releases`),
        { type: 'separator' },
        { label: `Query Workshop ${app.getVersion()}`, enabled: false }
      ]
    }
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
