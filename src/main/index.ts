import { randomBytes } from 'node:crypto'
import { open, rename, rm, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { app, BrowserWindow, clipboard, dialog, ipcMain, MessageChannelMain, shell, utilityProcess } from 'electron'
import type { UtilityProcess } from 'electron'
import { MAX_RECENT_FILES } from '../shared/files'
import { formatOf } from '../shared/results'
import { installMenu } from './menu'
import type { MenuState } from './menu'
import { isTextEncoding, readTextFile, writeTextFile } from './textFiles'

// Lets tests run against a throwaway profile.
if (process.env.QUERYWRIGHT_USER_DATA) app.setPath('userData', process.env.QUERYWRIGHT_USER_DATA)

// One instance to a profile: two would overwrite each other's saved query windows.
const firstInstance = app.requestSingleInstanceLock()
if (!firstInstance) app.quit()
app.on('second-instance', () => {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
})

let mainWindow: BrowserWindow | null = null
let engine: UtilityProcess | null = null
/** Unfinished Parquet files the engine is writing, by the name they have until they are complete. */
const engineParts = new Set<string>()
let partsRemoved: Promise<unknown> = Promise.resolve()

function removeEngineParts(): Promise<unknown> {
  const parts = [...engineParts]
  engineParts.clear()
  return Promise.allSettled(parts.map((part) => rm(part, { force: true })))
}
let quitting = false

/** Starts the engine process if it is not running. It owns the DuckDB instance. */
function ensureEngine(): UtilityProcess {
  if (engine) return engine
  const child = utilityProcess.fork(join(__dirname, 'engine.js'), [], {
    serviceName: 'Querywright Engine',
    stdio: 'inherit',
    // Relative paths in SQL are relative to this. Installed, the app starts in its own folder
    // (or in / on macOS), where a file would be lost at the next update or could not be made.
    ...(app.isPackaged ? { cwd: app.getPath('home') } : {})
  })
  child.on('exit', () => {
    // What it was writing as Parquet is unfinished, and nothing else will remove it.
    partsRemoved = removeEngineParts()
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
    title: 'Querywright',
    backgroundColor: '#eeeef2',
    // Elsewhere the icon comes with the executable.
    ...(process.platform === 'linux'
      ? { icon: app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(__dirname, '../../build/icon.png') }
      : {}),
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
    void abandonExports()
  })
  // The page that was writing them is gone, so nothing will finish these files.
  window.webContents.on('render-process-gone', () => void abandonExports())
  window.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) void abandonExports()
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

/** What the page has said the menu should show. */
const menuState: MenuState = { recent: [], actualPlan: false }

// The page keeps the list of recent files; the menu that shows it is built here.
ipcMain.on('recent:set', (event, paths: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !Array.isArray(paths)) return
  menuState.recent = paths.filter((path): path is string => typeof path === 'string').slice(0, MAX_RECENT_FILES)
  installMenu(() => mainWindow, menuState)
})

ipcMain.on('menu:actualPlan', (event, on: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return
  menuState.actualPlan = on === true
  installMenu(() => mainWindow, menuState)
})

ipcMain.handle('file:gone', async (event, path: unknown): Promise<boolean> => {
  if (!mainWindow || event.sender !== mainWindow.webContents || typeof path !== 'string') return false
  const missing = (target: string): Promise<boolean> =>
    stat(target).then(
      () => false,
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
    )
  // Gone only if the folder can be seen and the file is not in it.
  return (await missing(path)) && !(await missing(dirname(path)))
})

const SQL_FILTER = { name: 'SQL Files', extensions: ['sql'] }

ipcMain.handle('dialog:open', async (event): Promise<string[]> => {
  const window = mainWindow
  if (!window || event.sender !== window.webContents) return []
  const result = await dialog.showOpenDialog(window, {
    title: 'Open',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'SQL, Data and Database Files', extensions: ['sql', 'csv', 'tsv', 'parquet', 'json', 'jsonl', 'ndjson', 'duckdb', 'db', 'ddb'] },
      SQL_FILTER,
      { name: 'All Files', extensions: ['*'] }
    ]
  })
  return result.canceled ? [] : result.filePaths
})

ipcMain.handle('dialog:saveScript', async (event, suggestedName: unknown): Promise<string | null> => {
  const window = mainWindow
  if (!window || event.sender !== window.webContents) return null
  const result = await dialog.showSaveDialog(window, {
    title: 'Save As',
    defaultPath: typeof suggestedName === 'string' ? basename(suggestedName) : 'query.sql',
    filters: [SQL_FILTER, { name: 'All Files', extensions: ['*'] }]
  })
  return result.canceled || !result.filePath ? null : result.filePath
})

ipcMain.handle('dialog:confirmSave', async (event, name: unknown): Promise<'save' | 'discard' | 'cancel'> => {
  const window = mainWindow
  if (!window || event.sender !== window.webContents) return 'cancel'
  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    message: `Save changes to ${typeof name === 'string' ? name : 'this file'}?`,
    detail: 'Your changes will be lost if you do not save them.',
    buttons: ['Save', "Don't Save", 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true
  })
  return response === 0 ? 'save' : response === 1 ? 'discard' : 'cancel'
})

// Script files are read and written at the path the page gives. The page can
// already reach any file through DuckDB itself (read_text, COPY ... TO), so
// limiting these to paths picked in a dialog would protect nothing.
ipcMain.handle('file:read', async (event, path: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || typeof path !== 'string') throw new Error('Not allowed.')
  return readTextFile(path)
})

ipcMain.handle('file:write', async (event, path: unknown, text: unknown, encoding: unknown): Promise<void> => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('Not allowed.')
  if (typeof path !== 'string' || typeof text !== 'string' || !isTextEncoding(encoding)) throw new Error('Not allowed.')
  await writeTextFile(path, text, encoding)
})

ipcMain.on('clipboard:write', (event, text: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || typeof text !== 'string') return
  clipboard.writeText(text)
})

// --- Save Results As: the page sends the text, and it goes only to the file the user picked ---

interface OpenExport {
  path: string
  /** Written here first, so a failed save does not leave half a file under the chosen name. */
  partPath: string
  file: FileHandle
}

const exportsOpen = new Map<number, OpenExport>()
let nextExportId = 1

/** Files being closed, renamed or removed right now. Quitting waits for them. */
const exportsEnding = new Set<Promise<void>>()

function endExport(id: number, keep: boolean): Promise<void> {
  const ending = finishExport(id, keep)
  exportsEnding.add(ending)
  const done = (): void => void exportsEnding.delete(ending)
  ending.then(done, done)
  return ending
}

async function finishExport(id: number, keep: boolean): Promise<void> {
  const open = exportsOpen.get(id)
  if (!open) throw new Error('This file is no longer open for saving.')
  exportsOpen.delete(id)
  try {
    await open.file.close()
    if (keep) await rename(open.partPath, open.path)
  } catch (error) {
    await rm(open.partPath, { force: true }).catch(() => {})
    throw error
  }
  if (!keep) await rm(open.partPath, { force: true })
}

/** Throws away every file that is still being written. */
async function abandonExports(): Promise<void> {
  await Promise.allSettled([...exportsOpen.keys()].map((id) => endExport(id, false)))
}

ipcMain.handle('export:start', async (event, suggestedName: unknown, parquet: unknown): Promise<{ id: number | null; path: string; part?: string } | null> => {
  const window = mainWindow
  if (!window || event.sender !== window.webContents) return null
  const result = await dialog.showSaveDialog(window, {
    title: 'Save Results As',
    defaultPath: typeof suggestedName === 'string' ? basename(suggestedName) : 'results.csv',
    filters: [
      { name: 'CSV (comma-separated)', extensions: ['csv'] },
      { name: 'Tab-separated', extensions: ['tsv', 'txt'] },
      { name: 'JSON', extensions: ['json'] },
      ...(parquet === true ? [{ name: 'Parquet', extensions: ['parquet'] }] : [])
    ]
  })
  if (result.canceled || !result.filePath) return null
  const path = result.filePath
  // The engine writes Parquet; there is nothing to open here. The name it writes under is
  // made here, so the file can be removed if the engine does not live to do it.
  if (formatOf(path) === 'parquet') {
    const part = `${path}.${randomBytes(6).toString('hex')}.part`
    engineParts.add(part)
    return { id: null, path, part }
  }
  // A name of its own, so it cannot be a file that is already there or one another save is writing.
  const partPath = `${path}.${randomBytes(6).toString('hex')}.part`
  const file = await open(partPath, 'wx')
  const id = nextExportId++
  exportsOpen.set(id, { path, partPath, file })
  return { id, path }
})

ipcMain.on('export:parquetDone', (event, part: unknown) => {
  if (mainWindow && event.sender === mainWindow.webContents && typeof part === 'string') engineParts.delete(part)
})

ipcMain.handle('export:write', async (event, id: unknown, text: unknown): Promise<void> => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return
  const open = typeof id === 'number' ? exportsOpen.get(id) : undefined
  if (!open || typeof text !== 'string') throw new Error('This file is no longer open for saving.')
  await open.file.write(text)
})

ipcMain.handle('export:end', async (event, id: unknown, keep: unknown): Promise<void> => {
  if (!mainWindow || event.sender !== mainWindow.webContents || typeof id !== 'number') return
  await endExport(id, keep === true)
})

app.on('before-quit', (event) => {
  // Half-written files are removed first; that takes a moment, so the quit waits for it.
  if (exportsOpen.size > 0 || exportsEnding.size > 0) {
    event.preventDefault()
    void abandonExports()
      .then(() => Promise.allSettled([...exportsEnding]))
      .then(() => app.quit())
    return
  }
  // A Parquet file the engine is writing is removed once the engine is gone and has let go of it.
  if (engineParts.size > 0 && engine) {
    event.preventDefault()
    engine.once('exit', () => void partsRemoved.finally(() => app.quit()))
    engine.kill()
    return
  }
  quitting = true
  engine?.kill()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

void app.whenReady().then(() => {
  if (!firstInstance) return
  installMenu(() => mainWindow)
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})
