import { app, Menu } from 'electron'
import type { BrowserWindow, MenuItemConstructorOptions } from 'electron'
import type { AppCommand } from '../shared/protocol'

/** Ctrl+M as in SSMS; on macOS that key minimizes the window. */
const ACTUAL_PLAN_KEY = process.platform === 'darwin' ? 'Cmd+Shift+M' : 'Ctrl+M'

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
}

export function installMenu(
  getWindow: () => BrowserWindow | null,
  { recent, actualPlan }: MenuState = { recent: [], actualPlan: false }
): void {
  const command = (label: string, id: AppCommand, accelerator?: string): MenuItemConstructorOptions => ({
    label,
    accelerator,
    registerAccelerator: false,
    click: () => getWindow()?.webContents.send('app:command', id)
  })

  const recentItems: MenuItemConstructorOptions[] = recent.map((path, index) => ({
    // An & in a label marks the next letter as its shortcut; doubled, it is just an &.
    label: `${index < 9 ? `&${index + 1}  ` : ''}${path.replaceAll('&', '&&')}`,
    click: () => getWindow()?.webContents.send('app:openRecent', path)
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
        command('&Close Query', 'closeQuery', 'CmdOrCtrl+F4'),
        { type: 'separator' },
        command('Open Data&base…', 'openDatabase'),
        command('Open Database &Read-Only…', 'openDatabaseReadOnly'),
        command('New &Database…', 'newDatabase'),
        { type: 'separator' },
        command('Save Res&ults As…', 'saveResults'),
        { type: 'separator' },
        process.platform === 'darwin' ? { role: 'close' } : { role: 'quit', label: 'E&xit' }
      ]
    },
    { role: 'editMenu' },
    {
      label: '&Query',
      submenu: [
        command('E&xecute', 'execute', 'F5'),
        // Electron has no accelerator name for the Break key, so the hint is part of the label.
        command('&Cancel Executing Query (Alt+Break)', 'cancel'),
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
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' }
      ]
    },
    {
      role: 'help',
      submenu: [{ label: `Querywright ${app.getVersion()}`, enabled: false }]
    }
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
