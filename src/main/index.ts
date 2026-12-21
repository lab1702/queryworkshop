import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { app, BrowserWindow, clipboard, dialog, ipcMain, MessageChannelMain, nativeTheme, session, shell, utilityProcess } from 'electron'
import type { IpcMainEvent, UtilityProcess } from 'electron'
import { closeWarnings, isCloseAnswer, NO_RISKS, readCloseRisks, withDatabases, withEngineRisks } from '../shared/closing'
import type { CloseRisks } from '../shared/closing'
import { MAX_RECENT_FILES } from '../shared/files'
import { formatOf } from '../shared/results'
import { engineEnv } from './engineEnv'
import { askCloseRisks, stopProcess } from './engineStop'
import {
  abandonExports,
  endExport,
  enginePartDone,
  enginePartsRemoved,
  expectEnginePart,
  ExportAbandonedError,
  exportsAbandoned,
  exportsBusy,
  exportsOpenCount,
  keepUnfinishedList,
  removeEngineParts,
  removeUnfinishedNow,
  removingEngineParts,
  startExport,
  writeExport
} from './exportFiles'
import { checkReplaceable } from './finishFile'
import { installMenu } from './menu'
import type { MenuState } from './menu'
import {
  followLinks,
  gatherPaths,
  isWebAddress,
  launchFiles,
  realPath,
  relaunchArgs,
  requestedPaths,
  RESULT_FILTERS,
  saveDialogPath
} from './paths'
import type { AppCommand, FileStamp, Theme, WriteOutcome } from '../shared/protocol'
import {
  confirmSaveDetail,
  fileStamp,
  isFileStamp,
  isTextEncoding,
  overwriteQuestion,
  readTextFile,
  saveForPage,
  savesBusy,
  savesEnded
} from './textFiles'
import { isTheme, readTheme, WINDOW_BACKGROUND, writeTheme } from './theme'

// Lets tests run against a throwaway profile.
if (process.env.QUERY_WORKSHOP_USER_DATA) app.setPath('userData', process.env.QUERY_WORKSHOP_USER_DATA)

// One instance to a profile: two would overwrite each other's saved query windows.
const firstInstance = app.requestSingleInstanceLock()
if (!firstInstance) app.quit()
app.on('second-instance', (_event, argv, workingDirectory) => {
  // This instance is on its way out, and the one that was just started has already given
  // way to it. What it was started for is done by a new instance once this one has ended.
  if (quitting || quitDecided) {
    relaunchLater(requestedPaths(argv.slice(1), workingDirectory))
    return
  }
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  } else if (app.isReady()) {
    // On macOS the app goes on without a window; a second start is a request for one.
    createWindow()
  }
  void openLaunchFiles(argv.slice(1), workingDirectory)
})
// macOS hands over a file to open this way, and may do so before the app is ready.
// Files opened together come one event each, so they are gathered and opened as
// one list, in which the databases come first. Before the app is ready, what is
// sent waits for the page with everything else.
const openFileGathered = gatherPaths((paths) => {
  if (quitting || quitDecided) relaunchLater(paths)
  else void openLaunchFiles(paths, process.cwd())
})
app.on('open-file', (event, path) => {
  event.preventDefault()
  // Not gathered while quitting: the app could be gone before the moment of waiting is over.
  if (quitting || quitDecided) relaunchLater([path])
  else openFileGathered(path)
})

// --- What is asked for while the app is quitting: a new instance does it once this one has ended ---

/** The files asked for since the quit was decided, in the order they came. */
const relaunchPaths: string[] = []
let relaunchWanted = false
/** True once the app is about to end, when it is too late to wait for anything else to be asked. */
let relaunchDue = false

/**
 * Has a new instance started, with these files, once this one has ended. The
 * quit is not called off: by then the window may be gone and the engine
 * stopped. All that is asked for meanwhile goes to the one new instance, as
 * one list, so that it opens the databases first as it does at any start.
 */
function relaunchLater(paths: readonly string[]): void {
  relaunchWanted = true
  for (const path of paths) if (!relaunchPaths.includes(path)) relaunchPaths.push(path)
  if (relaunchDue) relaunchNow()
}

function relaunchNow(): void {
  if (!relaunchWanted) return
  relaunchWanted = false
  const args = relaunchArgs(process.argv.slice(1), app.isPackaged ? null : app.getAppPath(), relaunchPaths)
  // An AppImage runs from a folder that goes away with this instance, so the new one is started from the AppImage itself.
  const appImage = process.platform === 'linux' ? process.env.APPIMAGE : undefined
  app.relaunch(appImage ? { args, execPath: appImage } : { args })
  relaunchPaths.length = 0
}

app.on('will-quit', () => {
  relaunchDue = true
  relaunchNow()
})

let mainWindow: BrowserWindow | null = null
/**
 * Counts the pages the window has had: one more each time its page crashes or starts
 * loading again. What a page asked for and is answered only later, once the user has
 * picked a file, is not started for a page that has been replaced meanwhile.
 */
let pageGeneration = 0
let engine: UtilityProcess | null = null
/** True once everything that must happen before the app ends has happened. */
let quitting = false
/** Engines that were asked to stop. Their ending is not news to the page. */
const stoppedOnPurpose = new WeakSet<UtilityProcess>()
/** Set while the engine is shutting down. */
let engineStopping: Promise<void> | null = null
/** Takes away the time the stop under way would give an engine that says it is still at work. */
let hurryEngineStop = (): void => undefined

/** Starts the engine process if it is not running. It owns the DuckDB instance. */
function ensureEngine(): UtilityProcess {
  if (engine) return engine
  const child = utilityProcess.fork(join(__dirname, 'engine.js'), [], {
    serviceName: 'Query Workshop Engine',
    stdio: 'inherit',
    env: engineEnv(process.env),
    // Relative paths in SQL are relative to this. Installed, the app starts in its own folder
    // (or in / on macOS), where a file would be lost at the next update or could not be made.
    ...(app.isPackaged ? { cwd: app.getPath('home') } : {})
  })
  child.on('exit', () => {
    // What it was writing as Parquet is unfinished, and nothing else will remove it.
    // Only its own: a newer engine may already be writing a file of its own.
    void removeEngineParts(child)
    if (engine === child) engine = null
    if (!quitting && !stoppedOnPurpose.has(child)) mainWindow?.webContents.send('engine:exited')
  })
  engine = child
  return child
}

/**
 * Has the engine close its databases and end, so that what was committed is in
 * the files themselves. Resolves when the process is gone: an engine that does
 * not answer is killed after a few seconds, and one that goes on saying it is
 * still writing its databases out is waited for, for some minutes at most.
 */
function stopEngine(): Promise<void> {
  if (engineStopping) return engineStopping
  const child = engine
  if (!child) return Promise.resolve()
  stoppedOnPurpose.add(child)
  const stop = stopProcess(child)
  hurryEngineStop = stop.hurry
  const stopping = stop.then(() => {
    // One that would not even be killed is given up on, and what it was writing with it.
    if (engine === child) {
      engine = null
      void removeEngineParts(child)
    }
    engineStopping = null
    hurryEngineStop = () => undefined
  })
  engineStopping = stopping
  return stopping
}

// --- Messages to the page that must not be lost: they wait for a page that is there to take them ---

/** True once the page of the window has said it is there. A window that was just made has no page yet. */
let pageListening = false
const waitingForPage: { channel: PageChannel; value: string }[] = []
/** Commands, files picked from File > Open Recent, and files the app was given to open. */
type PageChannel = 'app:command' | 'app:openRecent' | 'app:openLaunched'
const OPENS_SOMETHING: ReadonlySet<string> = new Set<AppCommand>([
  'newQuery',
  'openFile',
  'openDatabase',
  'openDatabaseReadOnly',
  'newDatabase'
])

/**
 * Sends a menu command or a file to open to the page. Without a window, as on
 * macOS once it is closed, one is made first, and the message waits for its page.
 */
function sendToPage(channel: PageChannel, value: string): void {
  if (mainWindow && pageListening) {
    mainWindow.webContents.send(channel, value)
    return
  }
  // Only what opens something is a reason to make a window: Close Query with no window is nothing to do.
  if (!mainWindow && channel === 'app:command' && !OPENS_SOMETHING.has(value)) {
    commandWithoutWindow(value)
    return
  }
  waitingForPage.push({ channel, value })
  if (!mainWindow && app.isReady() && !quitting && !quitDecided) createWindow()
}

function pageIsListening(): void {
  pageListening = true
  for (const { channel, value } of waitingForPage.splice(0)) {
    mainWindow?.webContents.send(channel, value)
    if (channel === 'app:command' && value === 'clearRecent') recentClearedLater(false)
  }
}

/** Where it is noted that the recent list was cleared with no page to clear it, for the next start. */
const recentClearedPath = (): string => join(app.getPath('userData'), 'recent-cleared')

/** Notes, or forgets, that the next page must clear its recent list. A failure only means the list comes back. */
function recentClearedLater(cleared: boolean): void {
  try {
    if (cleared) writeFileSync(recentClearedPath(), '')
    else rmSync(recentClearedPath(), { force: true })
  } catch {
    // The menu still shows the list cleared now.
  }
}

/**
 * A menu command that opens nothing, given with no window, as on macOS once it is
 * closed. Most have nothing to act on then. Clear Recent Files does: the list is the
 * page's own, kept with it, so the menu shows it cleared now and the next page is
 * told to clear it, in a later run of the app too if none comes in this one.
 */
function commandWithoutWindow(command: string): void {
  if (command === 'clearRecent') {
    menuState.recent = []
    if (!waitingForPage.some((waiting) => waiting.channel === 'app:command' && waiting.value === command)) {
      waitingForPage.push({ channel: 'app:command', value: command })
    }
    recentClearedLater(true)
  }
  // A checkbox item, as Include Actual Execution Plan is, ticks itself as it is clicked, and
  // with no page nothing keeps that. The menu is built again to show what is so.
  installMenu(sendToPage, menuState, setDark)
}

/**
 * Opens the script and database files the app was started with, or given later on its command
 * line, through "Open with" or from the Finder. The page takes them as it takes a file from
 * File > Open Recent, which opens either kind by its path, but on a channel of their own: a
 * database given this way is opened read-write, whether or not it was read-only when it was
 * last open. Only Open Recent opens one again as it was.
 */
async function openLaunchFiles(args: readonly string[], workingDirectory: string): Promise<void> {
  for (const path of await launchFiles(args, workingDirectory)) sendToPage('app:openLaunched', path)
}

// --- Closing: the page is asked what would be lost, and the user is asked once if anything would ---

/**
 * How long the page gets to say what is at risk. A page that has not answered by
 * then is not waited for: the user is asked instead, so a page that hangs cannot
 * keep the window open.
 */
const CLOSE_ANSWER_MS = 2000
let nextCloseQuestion = 1
/** True once the window may close without asking: nothing is at risk, or the user said to close anyway. */
let closeAllowed = false
/** The question being asked right now, so that a second attempt to close does not ask it again. */
let closeCheck: Promise<boolean> | null = null

/**
 * What is said when the page did not answer in time. A page that is busy for a
 * moment answers late, and may still be running a query or have a transaction open.
 */
const NO_ANSWER_WARNING =
  'Query Workshop is not responding, so it cannot say what closing would lose. A query that is running will be cancelled, and an open transaction rolled back.'

/**
 * What is said when the page answered but could not count the transactions, as just after a
 * reload, and the engine, which could, did not answer in time.
 */
const NO_ENGINE_ANSWER_WARNING =
  'The database engine is not responding, so it cannot say which query windows have an open transaction. An open transaction will be rolled back.'

/**
 * Asks the engine what closing would lose, for when the page cannot say. The engine
 * keeps the query windows' connections through a crash or a reload of the page,
 * with their transactions and the runs they started, until a new page connects.
 * Resolves to null, not known, if the engine does not answer in time.
 */
async function engineRisks(): Promise<CloseRisks | null> {
  // One that is not running, or is already shutting down, holds nothing that closing could save.
  if (!engine || engineStopping) return NO_RISKS
  const answer = await askCloseRisks(engine, CLOSE_ANSWER_MS)
  return answer === null ? null : readCloseRisks(answer)
}

/**
 * Asks the engine how many database files it is opening or closing. Only it knows, and
 * quitting waits for them, so it is asked every time, also when the page can say the rest.
 * Answered at once, without asking any query window anything; nothing when it does not answer.
 */
async function databasesBusy(): Promise<number> {
  if (!engine || engineStopping) return 0
  return readCloseRisks(await askCloseRisks(engine, CLOSE_ANSWER_MS, true)).databases ?? 0
}

/**
 * Asks the page what closing would lose. Where the page is gone, has not loaded,
 * or cannot answer yet, the engine is asked instead. A page that does not yet know
 * which of its windows are inside a transaction says what else it has, and the
 * engine is asked for those. Resolves to null, not known, if neither answers in time.
 */
function closeRisks(window: BrowserWindow): Promise<CloseRisks | null> {
  const contents = window.webContents
  // Nothing in a page that crashed or is loading would answer, but what it had open may still be.
  if (contents.isCrashed() || contents.isLoadingMainFrame()) return engineRisks()
  return new Promise((resolve) => {
    const id = nextCloseQuestion++
    const done = (risks: CloseRisks | null | Promise<CloseRisks | null>): void => {
      clearTimeout(timer)
      ipcMain.removeListener('app:closeRisks', answered)
      contents.removeListener('render-process-gone', gone)
      contents.removeListener('destroyed', gone)
      resolve(risks)
    }
    const answered = (event: IpcMainEvent, question: unknown, risks: unknown): void => {
      if (event.sender !== contents || question !== id) return
      // A page that is still starting answers null: it has not been told what it has open.
      if (!isCloseAnswer(risks)) return done(engineRisks())
      const page = readCloseRisks(risks)
      // One that has not yet heard from the engine which of its windows are in a transaction, as
      // just after a reload, has its unsaved windows to tell of all the same: the engine adds the rest.
      done(page.transactionsUnknown ? engineRisks().then((kept) => withEngineRisks(page, kept)) : page)
    }
    const gone = (): void => done(engineRisks())
    // Not the same as nothing at risk: the user is asked, and may close anyway.
    const timer = setTimeout(() => done(null), CLOSE_ANSWER_MS)
    ipcMain.on('app:closeRisks', answered)
    contents.once('render-process-gone', gone)
    contents.once('destroyed', gone)
    contents.send('app:closing', id)
  })
}

async function askToClose(window: BrowserWindow): Promise<boolean> {
  try {
    const [risks, databases] = await Promise.all([closeRisks(window), databasesBusy()])
    // Results the page is writing through this process are known here, not there.
    const warnings = closeWarnings({
      ...withDatabases(risks ?? NO_RISKS, databases),
      exporting: (risks?.exporting ?? 0) + exportsOpenCount()
    })
    if (risks === null) warnings.unshift(NO_ANSWER_WARNING)
    else if (risks.transactionsUnknown) warnings.unshift(NO_ENGINE_ANSWER_WARNING)
    if (warnings.length === 0 || window.isDestroyed()) return true
    if (window.isMinimized()) window.restore()
    const { response } = await dialog.showMessageBox(window, {
      type: 'warning',
      message: 'Close Query Workshop?',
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
    // A page that crashed is closed only from the offer to reload it. Kept open, it shows nothing
    // and takes no keys, so the offer is made again: Reload is the way to the transaction that was kept.
    if (!allowed && !window.isDestroyed() && window.webContents.isCrashed()) void recoverPage(window).catch(() => {})
    return allowed
  })
  return closeCheck
}

/**
 * A page that has crashed shows nothing and takes no keys, so the way back is
 * offered here. The page that is loaded again connects to the engine, which
 * then stops what the old page was running.
 */
async function recoverPage(window: BrowserWindow): Promise<void> {
  // Offered once at a time: closing the window while the offer is up asks again, and a Cancel
  // there would otherwise put a second offer beside the first.
  if (quitting || quitDecided || window.isDestroyed() || recovering.has(window)) return
  recovering.add(window)
  let response: number
  try {
    const answer = await dialog.showMessageBox(window, {
      type: 'error',
      message: 'The Query Workshop window stopped working.',
      detail:
        'Reload brings it back with the query text that was kept. Results are lost, and a query that was running is cancelled. Close asks first if a query window has an open transaction.',
      buttons: ['Reload', 'Close'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    })
    response = answer.response
  } finally {
    recovering.delete(window)
  }
  if (quitting || quitDecided || window.isDestroyed()) return
  if (response === 0) window.webContents.reload()
  else window.close()
}

/** Windows whose offer to reload a crashed page is up. */
const recovering = new WeakSet<BrowserWindow>()

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    // Wide enough for the whole toolbar on one line, Dark Mode at its end included.
    minWidth: 720,
    minHeight: 400,
    show: false,
    title: 'Query Workshop',
    backgroundColor: WINDOW_BACKGROUND[menuState.dark ? 'dark' : 'light'],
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
  pageListening = false

  window.once('ready-to-show', () => window.show())
  window.on('close', (event) => {
    if (quitting) return
    // On Windows and Linux the app ends with its window, and it ends as File > Exit ends it: the
    // window is only hidden while the engine closes its databases, so that it is still there to
    // hold back a Windows shutdown (query-session-end) meanwhile. Closed at once, it would be gone
    // first, and Windows could end the engine before what was committed is out of the .wal file.
    // The quit asks what closing would lose, and stays here if the answer is no.
    if (process.platform !== 'darwin') {
      event.preventDefault()
      app.quit()
      return
    }
    if (closeAllowed) return
    // The answer takes a moment, so the window stays for now and is closed again once it is in.
    event.preventDefault()
    void mayClose(window).then((allowed) => {
      if (allowed && !window.isDestroyed()) window.close()
    })
  })
  // When Windows shuts down, restarts or signs the user out, the app gets neither
  // before-quit nor will-quit, and is ended soon after. It is asked first: the quit
  // starts then, as if the user had closed the app, and Windows is held back while
  // it runs, showing the app as one that is still closing until it has ended. If
  // anything is at risk, the user is asked about it as always. One who chooses to
  // shut down anyway gets session-end below.
  window.on('query-session-end', (event) => {
    if (quitting) return
    event.preventDefault()
    app.quit()
  })
  // The session ends now, whatever is under way, and the process may be ended as
  // soon as this returns. What can be done at once is done here; the rest is started,
  // and the list on disk has whatever is left half-written for the next start.
  window.on('session-end', () => endSessionNow())
  window.on('closed', () => {
    if (mainWindow === window) {
      mainWindow = null
      pageListening = false
      // Meant for the window that is gone, not for whichever comes next. Clearing the recent
      // list is not: the list is the app's, and the next page still keeps it.
      const kept = waitingForPage.filter((waiting) => waiting.channel === 'app:command' && waiting.value === 'clearRecent')
      waitingForPage.splice(0, waitingForPage.length, ...kept.slice(0, 1))
    }
    void abandonExports()
    // Nothing is left to use the engine. Where the app goes on without a window, the
    // database files must not stay open behind the user's back.
    void stopEngine()
  })
  // The page that was writing them is gone, so nothing will finish these files.
  window.webContents.on('render-process-gone', (_event, details) => {
    pageGeneration++
    // Nothing is listening any more: what is sent from here waits for the page that comes next.
    if (mainWindow === window) pageListening = false
    void abandonExports()
    if (details.reason !== 'clean-exit') void recoverPage(window).catch(() => {})
  })
  window.webContents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return
    pageGeneration++
    // The page is being loaded again, and the one that was listening is on its way out.
    if (mainWindow === window) pageListening = false
    void abandonExports()
  })

  // The app is a single local page: nothing may navigate it away or open child windows.
  // A web link (Ctrl+click in the editor) goes to the browser instead.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebAddress(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  // A reload of the page itself is fine (the dev server relies on it).
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== window.webContents.getURL()) event.preventDefault()
  })

  // The development server's address. An installed app shows its own page and no other, whatever it is started with.
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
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
    if (result.canceled || !result.filePath) return null
    // The system's dialog may have asked whether to replace a file that is there, but a
    // database is never replaced here, and opening the old one instead would not be what was asked.
    if ((await fileStamp(result.filePath)) !== null) {
      await dialog.showMessageBox(window, {
        type: 'warning',
        message: `${basename(result.filePath)} already exists.`,
        detail: 'New Database does not replace a file, and nothing was changed. Give the new database a name that is not taken, or use Open Database to open this one.',
        buttons: ['OK'],
        noLink: true
      })
      return null
    }
    return result.filePath
  }
  const result = await dialog.showOpenDialog(window, {
    title: 'Open Database',
    properties: ['openFile'],
    filters: DATABASE_FILTERS
  })
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
})

/** What the page has said the menu should show. */
const menuState: MenuState = { recent: [], actualPlan: false, dark: false }

/** Where the theme is kept between starts. */
const themePath = (): string => join(app.getPath('userData'), 'theme.json')

/**
 * Switches the window, its menus and dialogs to a theme, and keeps it for the
 * next start. The page follows by itself: its `prefers-color-scheme` changes.
 */
function applyTheme(theme: Theme, save: boolean): void {
  nativeTheme.themeSource = theme
  menuState.dark = theme === 'dark'
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setBackgroundColor(WINDOW_BACKGROUND[theme])
  if (save) writeTheme(themePath(), theme)
}

function setDark(on: boolean): void {
  applyTheme(on ? 'dark' : 'light', true)
  installMenu(sendToPage, menuState, setDark)
}

ipcMain.on('theme:set', (event, theme: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !isTheme(theme)) return
  setDark(theme === 'dark')
})

// The page keeps the list of recent files; the menu that shows it is built here.
ipcMain.on('recent:set', (event, paths: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !Array.isArray(paths)) return
  menuState.recent = paths.filter((path): path is string => typeof path === 'string').slice(0, MAX_RECENT_FILES)
  installMenu(sendToPage, menuState, setDark)
})

ipcMain.on('menu:actualPlan', (event, on: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return
  menuState.actualPlan = on === true
  installMenu(sendToPage, menuState, setDark)
  // Every page says this as it starts, after it has begun to listen for what the menu sends.
  pageIsListening()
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
/**
 * What the Open dialog shows by default: every file fileKind knows. A dialog filter
 * matches only the last extension, so compressed data files are shown by theirs.
 */
const OPEN_EXTENSIONS = ['sql', 'csv', 'tsv', 'parquet', 'parq', 'json', 'jsonl', 'ndjson', 'gz', 'zst', 'duckdb', 'db', 'ddb']

ipcMain.handle('dialog:open', async (event): Promise<string[]> => {
  const window = mainWindow
  if (!window || event.sender !== window.webContents) return []
  const result = await dialog.showOpenDialog(window, {
    title: 'Open',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'SQL, Data and Database Files', extensions: OPEN_EXTENSIONS },
      SQL_FILTER,
      { name: 'All Files', extensions: ['*'] }
    ]
  })
  // By their real names: the page knows a script open in a window by its path.
  return result.canceled ? [] : result.filePaths.map(realPath)
})

ipcMain.handle('dialog:saveScript', async (event, suggestedName: unknown): Promise<string | null> => {
  const window = mainWindow
  if (!window || event.sender !== window.webContents) return null
  const result = await dialog.showSaveDialog(window, {
    title: 'Save As',
    defaultPath: saveDialogPath(suggestedName, 'query.sql'),
    filters: [SQL_FILTER, { name: 'All Files', extensions: ['*'] }]
  })
  // By its real name, so that the page sees whether another query window has the file open.
  return result.canceled || !result.filePath ? null : realPath(result.filePath)
})

/** Save, Don't Save or Cancel, asked before a query window with changes closes. */
type SaveAnswer = 'save' | 'discard' | 'cancel'

// Told when an earlier save left the file incomplete: not saving then leaves it so.
ipcMain.handle('dialog:confirmSave', async (event, name: unknown, incomplete: unknown): Promise<SaveAnswer> => {
  const window = mainWindow
  if (!window || event.sender !== window.webContents) return 'cancel'
  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    message: `Save changes to ${typeof name === 'string' ? name : 'this file'}?`,
    detail: confirmSaveDetail(incomplete === true),
    buttons: ['Save', "Don't Save", 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true
  })
  return response === 0 ? 'save' : response === 1 ? 'discard' : 'cancel'
})

// Asked as closing the app is asked, for the one query window, with what closing it would lose.
ipcMain.handle('dialog:confirmClose', async (event, name: unknown, warnings: unknown): Promise<boolean> => {
  const window = mainWindow
  if (!window || event.sender !== window.webContents) return false
  const lines = Array.isArray(warnings) ? warnings.filter((line): line is string => typeof line === 'string') : []
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: `Close ${typeof name === 'string' ? name : 'this query window'}?`,
    detail: lines.join('\n'),
    buttons: ['Close', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  })
  return response === 0
})

// Script files are read and written at the path the page gives. The page can
// already reach any file through DuckDB itself (read_text, COPY ... TO), so
// limiting these to paths picked in a dialog would protect nothing.
ipcMain.handle('file:read', async (event, path: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || typeof path !== 'string') throw new Error('Not allowed.')
  const file = await readTextFile(path)
  // With the file's real name, which a dropped file or one kept from an earlier session may not be known by.
  return { ...file, path: realPath(path) }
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
    return saveForPage(event.sender.session, path, text, encoding, isFileStamp(expected) ? expected : undefined)
  }
)

ipcMain.handle('dialog:confirmOverwrite', async (event, name: unknown, unfinished: unknown): Promise<boolean> => {
  const window = mainWindow
  if (!window || event.sender !== window.webContents) return false
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    ...overwriteQuestion(typeof name === 'string' ? name : 'This file', unfinished === true),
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

ipcMain.handle('export:start', async (event, suggestedName: unknown): Promise<{ id: number | null; path: string; part?: string } | null> => {
  const window = mainWindow
  if (!window || event.sender !== window.webContents) return null
  const generation = pageGeneration
  const result = await dialog.showSaveDialog(window, {
    title: 'Save Results As',
    defaultPath: saveDialogPath(suggestedName, 'results.csv'),
    filters: RESULT_FILTERS
  })
  if (result.canceled || !result.filePath) return null
  // Refused before the query is run again or any text is sent, rather than once the work is done.
  await checkReplaceable(result.filePath)
  // The page that asked crashed or was loaded again since, and its exports were ended
  // then. One started now would never be written or ended, and closing would warn of it.
  if (generation !== pageGeneration || mainWindow !== window || event.sender.isDestroyed() || event.sender.isCrashed()) {
    return null
  }
  const path = result.filePath
  // Where the name is a link, the file it leads to is what is written, and is made next to. The page
  // keeps the name that was chosen, which is the one that says the format.
  const target = followLinks(path)
  // The engine writes Parquet; there is nothing to open here. The name it writes under is
  // made here, so the file can be removed if the engine does not live to do it.
  if (formatOf(path) === 'parquet') return { id: null, path, part: expectEnginePart(target, engine) }
  try {
    return { id: await startExport(target), path }
  } catch (error) {
    // The page went away while the file was being made, and the file went with the page's other saves.
    if (error instanceof ExportAbandonedError) return null
    throw error
  }
})

ipcMain.on('export:parquetDone', (event, part: unknown) => {
  if (mainWindow && event.sender === mainWindow.webContents && typeof part === 'string') void enginePartDone(part)
})

ipcMain.handle('export:write', async (event, id: unknown, text: unknown): Promise<void> => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return
  if (typeof id !== 'number' || typeof text !== 'string') throw new Error('This file is no longer open for saving.')
  await writeExport(id, text)
})

ipcMain.handle('export:end', async (event, id: unknown, keep: unknown): Promise<void> => {
  if (!mainWindow || event.sender !== mainWindow.webContents || typeof id !== 'number') return
  await endExport(id, keep === true)
})

/**
 * For a Windows session that is ending: no question can be asked and nothing can be
 * waited for. The engine is asked to close its databases, half-written files are removed
 * at once, and the orderly quit is started for as long as the app is given.
 */
function endSessionNow(): void {
  quitDecided = true
  closeAllowed = true
  void stopEngine()
  // Windows ends the app soon, whatever it is doing: an engine that is still writing a large
  // database out of its .wal file is not waited for, and the .wal is taken in at the next open.
  hurryEngineStop()
  // After the engine has been asked: on a drive that has stopped answering, this does not return.
  removeUnfinishedNow()
  app.quit()
}

/** The steps before quitting, while they are under way. */
let quitPending: Promise<void> | null = null
/** Set once a quit can no longer be called off: from then on the engine is not started again. */
let quitDecided = false

/**
 * Everything that must happen before the app ends, in order. Resolves to false
 * if the user chose not to close after all. Every step ends by itself or is given
 * up on after a while, so quitting cannot hang, whatever a drive does.
 */
async function prepareToQuit(): Promise<boolean> {
  const window = mainWindow
  if (window && !(await mayClose(window))) return false
  quitDecided = true
  // Half-written files are removed while the engine stops. Neither waits for the other: on a network
  // drive that has stopped answering, a file that is being written can neither be closed nor removed.
  const abandoned = exportsAbandoned()
  // A script being saved is written in place, and ended part-way it would hold the start of the
  // new text and the rest of the old. It is waited for while the engine stops, for a while only.
  const saved = savesEnded()
  // From here the page has no engine, and it is not told: it must not be used meanwhile.
  // What the page has kept for the next launch is written now, as the app may have to end itself below.
  session.defaultSession.flushStorageData()
  if (window && !window.isDestroyed()) window.hide()
  await stopEngine()
  await saved
  // For a while only, too: a file that is still there is on the list, and the next start removes it.
  await abandoned
  // A Parquet file the engine was writing is removed once the engine is gone and has let go of it.
  await enginePartsRemoved()
  return true
}

app.on('before-quit', (event) => {
  if (quitting) return
  const nothingToDo = !mainWindow && !engine && !engineStopping && !exportsBusy() && !removingEngineParts() && !savesBusy()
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

// On Linux and macOS a process that ends waits for the threads its file system calls are on, and one
// on a drive that has stopped answering keeps it there, unseen, for as long as the drive does. All
// that is worth waiting for has been waited for by now.
app.on('quit', () => {
  if (process.platform !== 'win32' && process.getActiveResourcesInfo().some((name) => name.startsWith('FSReq'))) process.kill(process.pid, 'SIGKILL')
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

void app.whenReady().then(() => {
  if (!firstInstance) return
  // What a run that was ended without warning left half-written is removed now.
  void keepUnfinishedList(join(app.getPath('userData'), 'unfinished-files.json'))
  // Before the window: its first frame is drawn in the theme.
  applyTheme(readTheme(themePath()), false)
  installMenu(sendToPage, menuState, setDark)
  // The recent list was cleared with no window, and the app ended before a page could clear it.
  // At the front: a file the app was opened with, queued already, goes on the cleared list.
  if (existsSync(recentClearedPath())) waitingForPage.unshift({ channel: 'app:command', value: 'clearRecent' })
  createWindow()
  void openLaunchFiles(process.argv.slice(1), process.cwd())
  app.on('activate', () => {
    // On macOS starting the app again while it runs, from the Finder, the Dock or Spotlight, comes
    // here rather than as a second instance. While it is quitting, its window is only hidden, or
    // one made now could run nothing, so it starts again once it has ended, as a second instance does.
    if (quitting || quitDecided) {
      relaunchLater([])
      return
    }
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})
