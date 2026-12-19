import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, MessageChannelMain, shell, utilityProcess } from 'electron'
import type { UtilityProcess } from 'electron'
import { installMenu } from './menu'

// Lets tests run against a throwaway profile.
if (process.env.DUCKSTUDIO_USER_DATA) app.setPath('userData', process.env.DUCKSTUDIO_USER_DATA)

let mainWindow: BrowserWindow | null = null
let engine: UtilityProcess | null = null
let quitting = false

/** Starts the engine process if it is not running. It owns the DuckDB instance. */
function ensureEngine(): UtilityProcess {
  if (engine) return engine
  const child = utilityProcess.fork(join(__dirname, 'engine.js'), [], {
    serviceName: 'DuckStudio Engine',
    stdio: 'inherit'
  })
  child.on('exit', () => {
    if (engine === child) engine = null
    if (!quitting) mainWindow?.webContents.send('engine:exited')
  })
  engine = child
  return child
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 640,
    minHeight: 400,
    show: false,
    title: 'DuckStudio',
    backgroundColor: '#eeeef2',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  })
  mainWindow = window

  window.once('ready-to-show', () => window.show())
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null
  })

  // The app is a single local page: nothing may navigate it away or open child windows.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  // A reload of the page itself is fine (the dev server relies on it).
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== window.webContents.getURL()) event.preventDefault()
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

ipcMain.on('engine:connect', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return
  const child = ensureEngine()
  const { port1, port2 } = new MessageChannelMain()
  child.postMessage({ type: 'connect' }, [port1])
  event.sender.postMessage('engine:port', null, [port2])
})

const DATABASE_FILTERS = [
  { name: 'DuckDB Database', extensions: ['duckdb', 'db', 'ddb'] },
  { name: 'All Files', extensions: ['*'] }
]

// The page asks for a file; only a path the user picked in the dialog goes back.
ipcMain.handle('dialog:database', async (event, mode: unknown): Promise<string | null> => {
  const window = mainWindow
  if (!window || event.sender !== window.webContents) return null
  if (mode === 'create') {
    const result = await dialog.showSaveDialog(window, {
      title: 'New Database',
      buttonLabel: 'Create',
      defaultPath: 'database.duckdb',
      filters: DATABASE_FILTERS
    })
    return result.canceled || !result.filePath ? null : result.filePath
  }
  const result = await dialog.showOpenDialog(window, {
    title: 'Open Database',
    properties: ['openFile'],
    filters: DATABASE_FILTERS
  })
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
})

app.on('before-quit', () => {
  quitting = true
  engine?.kill()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

void app.whenReady().then(() => {
  installMenu(() => mainWindow)
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})
