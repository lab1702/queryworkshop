import { randomBytes } from 'node:crypto'
import { open, rename, rm, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { app, BrowserWindow, clipboard, dialog, ipcMain, MessageChannelMain, shell, utilityProcess } from 'electron'
import type { IpcMainEvent, UtilityProcess } from 'electron'
import { closeWarnings, NO_RISKS, readCloseRisks } from '../shared/closing'
import type { CloseRisks } from '../shared/closing'
import { MAX_RECENT_FILES } from '../shared/files'
import { formatOf } from '../shared/results'
import { stopProcess } from './engineStop'
import { installMenu } from './menu'
import type { MenuState } from './menu'
import type { FileStamp, WriteOutcome } from '../shared/protocol'
import { fileStamp, isFileStamp, isTextEncoding, readTextFile, writeTextFile } from './textFiles'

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
/** True once everything that must happen before the app ends has happened. */
let quitting = false
/** Engines that were asked to stop. Their ending is not news to the page. */
const stoppedOnPurpose = new WeakSet<UtilityProcess>()
/** Set while the engine is shutting down. */
let engineStopping: Promise<void> | null = null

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
    if (!quitting && !stoppedOnPurpose.has(child)) mainWindow?.webContents.send('engine:exited')
  })
  engine = child
  return child
}

/**
 * Has the engine close its databases and end, so that what was committed is in
 * the files themselves. Resolves when the process is gone, which it always is
 * after a few seconds: an engine that does not answer is killed.
 */
function stopEngine(): Promise<void> {
  if (engineStopping) return engineStopping
  const child = engine
  if (!child) return Promise.resolve()
  stoppedOnPurpose.add(child)
  const stopping = stopProcess(child).then(() => {
    // One that would not even be killed is given up on, and what it was writing with it.
    if (engine === child) {
      engine = null
      partsRemoved = removeEngineParts()
    }
    engineStopping = null
  })
  engineStopping = stopping
  return stopping
}

// --- Closing: the page is asked what would be lost, and the user is asked once if anything would ---

/** How long the page gets to say what is at risk. A page that hangs must not keep the window open. */
const CLOSE_ANSWER_MS = 2000
let nextCloseQuestion = 1
/** True once the window may close without asking: nothing is at risk, or the user said to close anyway. */
let closeAllowed = false
/** The question being asked right now, so that a second attempt to close does not ask it again. */
let closeCheck: Promise<boolean> | null = null

/** Asks the page what closing would lose. Resolves to nothing at risk if it cannot or does not answer. */
function closeRisks(window: BrowserWindow): Promise<CloseRisks> {
  const contents = window.webContents
  // A page that has not loaded has nothing to lose, and nothing in it would answer.
  if (contents.isCrashed() || contents.isLoadingMainFrame()) return Promise.resolve(NO_RISKS)
  return new Promise((resolve) => {
    const id = nextCloseQuestion++
    const done = (risks: CloseRisks): void => {
      clearTimeout(timer)
      ipcMain.removeListener('app:closeRisks', answered)
      contents.removeListener('render-process-gone', gone)
      contents.removeListener('destroyed', gone)
      resolve(risks)
    }
    const answered = (event: IpcMainEvent, question: unknown, risks: unknown): void => {
      if (event.sender === contents && question === id) done(readCloseRisks(risks))
    }
    const gone = (): void => done(NO_RISKS)
    const timer = setTimeout(gone, CLOSE_ANSWER_MS)
    ipcMain.on('app:closeRisks', answered)
    contents.once('render-process-gone', gone)
    contents.once('destroyed', gone)
    contents.send('app:closing', id)
  })
}

async function askToClose(window: BrowserWindow): Promise<boolean> {
  try {
    const risks = await closeRisks(window)
    // Results the page is writing through this process are known here, not there.
    const warnings = closeWarnings({ ...risks, exporting: risks.exporting + exportsOpen.size })
    if (warnings.length === 0 || window.isDestroyed()) return true
    if (window.isMinimized()) window.restore()
    const { response } = await dialog.showMessageBox(window, {
      type: 'warning',
      message: 'Close Querywright?',
      detail: warnings.join('\n'),
      buttons: ['Cancel', 'Close Anyway'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    return response === 1
  } catch {
    // Better to close without asking than to be impossible to close.
    return true
  }
}

/**
 * Whether the window may close. Quick and silent when nothing is at risk;
 * otherwise the user is asked, once however many times closing is tried.
 */
function mayClose(window: BrowserWindow): Promise<boolean> {
  if (closeAllowed || window.isDestroyed()) return Promise.resolve(true)
  closeCheck ??= askToClose(window).then((allowed) => {
    closeCheck = null
    closeAllowed = allowed
    return allowed
  })
  return closeCheck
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
  closeAllowed = false

  window.once('ready-to-show', () => window.show())
  window.on('close', (event) => {
    if (quitting || closeAllowed) return
    // The answer takes a moment, so the window stays for now and is closed again once it is in.
    event.preventDefault()
    void mayClose(window).then((allowed) => {
      if (allowed && !window.isDestroyed()) window.close()
    })
  })
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null
    void abandonExports()
    // Nothing is left to use the engine. Where the app goes on without a window, the
    // database files must not stay open behind the user's back.
    void stopEngine()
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
  const page = event.sender
  const connect = (): void => {
    // While the user is still being asked whether to quit, the answer may be no, and
    // the page would then wait for ever for a connection that was refused meanwhile.
    if (quitting || quitDecided || page.isDestroyed()) return
    const child = ensureEngine()
    const { port1, port2 } = new MessageChannelMain()
    child.postMessage({ type: 'connect' }, [port1])
    page.postMessage('engine:port', null, [port2])
  }
  // An engine that is shutting down takes no more connections; the page gets the next one.
  if (engineStopping) void engineStopping.then(connect)
  else connect()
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

ipcMain.handle('file:stamp', async (event, path: unknown): Promise<FileStamp | null> => {
  if (!mainWindow || event.sender !== mainWindow.webContents || typeof path !== 'string') return null
  return fileStamp(path)
})

ipcMain.handle(
  'file:write',
  async (event, path: unknown, text: unknown, encoding: unknown, expected: unknown): Promise<WriteOutcome> => {
    if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('Not allowed.')
    if (typeof path !== 'string' || typeof text !== 'string' || !isTextEncoding(encoding)) throw new Error('Not allowed.')
    // Without a stamp it is not known how the file should look, and it is written as it always was.
    return writeTextFile(path, text, encoding, isFileStamp(expected) ? expected : undefined)
  }
)

ipcMain.handle('dialog:confirmOverwrite', async (event, name: unknown): Promise<boolean> => {
  const window = mainWindow
  if (!window || event.sender !== window.webContents) return false
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: `${typeof name === 'string' ? name : 'This file'} was changed outside Querywright.`,
    detail: 'Another program has changed the file since it was opened or last saved here. Saving now replaces those changes with the text in the query window.',
    buttons: ['Overwrite', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  })
  return response === 0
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

/** The steps before quitting, while they are under way. */
let quitPending: Promise<void> | null = null
/** Set once a quit can no longer be called off: from then on the engine is not started again. */
let quitDecided = false

/**
 * Everything that must happen before the app ends, in order. Resolves to false
 * if the user chose not to close after all. Every step ends by itself, so
 * quitting cannot hang.
 */
async function prepareToQuit(): Promise<boolean> {
  const window = mainWindow
  if (window && !(await mayClose(window))) return false
  quitDecided = true
  // Half-written files are removed first; that takes a moment, so the quit waits for it.
  await abandonExports()
  await Promise.allSettled([...exportsEnding])
  // From here the page has no engine, and it is not told: it must not be used meanwhile.
  if (window && !window.isDestroyed()) window.hide()
  await stopEngine()
  // A Parquet file the engine was writing is removed once the engine is gone and has let go of it.
  await partsRemoved
  return true
}

app.on('before-quit', (event) => {
  if (quitting) return
  const nothingToDo = !mainWindow && !engine && !engineStopping && exportsOpen.size === 0 && exportsEnding.size === 0
  if (nothingToDo) {
    quitting = true
    return
  }
  event.preventDefault()
  // A second request to quit while the first is being prepared changes nothing.
  if (quitPending) return
  const proceed = (allowed: boolean): void => {
    quitPending = null
    if (!allowed) return
    quitting = true
    app.quit()
  }
  // Whatever goes wrong on the way, the app still quits.
  quitPending = prepareToQuit().then(proceed, () => proceed(true))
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
