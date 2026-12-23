/**
 * The main process: the window, the menu and the engine's process, and what ties them together.
 * What each does is in a module of its own, which can be tested without Electron; here they are
 * given each other and Electron's own parts.
 */
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, clipboard, dialog, ipcMain, MessageChannelMain, nativeTheme, screen, session, shell, utilityProcess } from 'electron'
import type { UtilityProcess } from 'electron'
import { MAX_RECENT_DATA_FILES, MAX_RECENT_FILES } from '../shared/files'
import type { Theme } from '../shared/protocol'
import { errorText } from '../shared/text'
import { clipboardWriter } from './clipboard'
import { createCloseFlow, drivesHoldTheEnd } from './closeFlow'
import { dropDebugSwitches } from './debugSwitches'
import { engineForkOptions } from './engineEnv'
import { createEngineHost, exitReason } from './engineHost'
import * as exportFiles from './exportFiles'
import { answerExportRequests } from './exportRequests'
import { answerFileRequests } from './fileRequests'
import { answerFolderRequests } from './folderRequests'
import { fromPage } from './fromPage'
import { createLaunches } from './launches'
import { openLog } from './log'
import { engineLineCleaner, loggedError } from './logText'
import { installMenu, openHelp } from './menu'
import type { MenuState } from './menu'
import { MEMORY_QUESTION_FILE, readAsksAboutMemory, stopAskingAboutMemory } from './memoryQuestion'
import { createPageQueue } from './pageQueue'
import { systemName } from './problemReport'
import { createRelaunch } from './relaunch'
import { storageFlush } from './storageFlush'
import { savesBusy, savesEnded } from './textFiles'
import { isTheme, readTheme, WINDOW_BACKGROUND, writeTheme } from './theme'
import { watchWindow } from './windowEvents'
import { keepWindowPlace, placeOnScreens, readWindowPlace, WINDOW_PLACE_FILE } from './windowPlace'

// First of all, while Electron has not acted on its command line yet.
dropDebugSwitches(app, () => createRequire(__filename)(join(app.getAppPath(), 'package.json')) as unknown)

// Lets tests run against a throwaway profile. Its log is kept in it too, and not with the user's own.
const testProfile = process.env.QUERY_WORKSHOP_USER_DATA
if (testProfile) app.setPath('userData', testProfile)
const log = openLog(logFolder())

/** On macOS the logs of apps have a folder of their own; elsewhere they are with what else the app keeps. */
function logFolder(): string {
  if (!testProfile) {
    try {
      return app.getPath('logs')
    } catch {
      // The system does not say where.
    }
  }
  return join(app.getPath('userData'), 'logs')
}

// One instance to a profile: two would overwrite each other's saved query windows.
const firstInstance = app.requestSingleInstanceLock()
if (!firstInstance) app.quit()

let mainWindow: BrowserWindow | null = null
const currentWindow = (): BrowserWindow | null => mainWindow

// --- The log ---

/** The version of DuckDB the app comes with. Only the engine's process loads DuckDB itself. */
function duckdbVersion(): string {
  try {
    return (createRequire(__filename)('@duckdb/node-api/package.json') as { version: string }).version
  } catch {
    return 'unknown'
  }
}

if (firstInstance) {
  log.write(
    `Query Workshop ${app.getVersion()} started on ${systemName()}, with Electron ${process.versions.electron} and DuckDB ${duckdbVersion()}.`
  )
  // Only looked on: Electron still shows its own message about such an error, and the app goes on.
  process.on('uncaughtExceptionMonitor', (error) => log.writeNow(`Uncaught in the main process: ${loggedError(error, homedir())}`))
  process.on('unhandledRejection', (reason) => {
    log.write(`Unhandled rejection in the main process: ${loggedError(reason, homedir())}`)
    // Listened to, Node no longer says it itself.
    console.error('Unhandled rejection:', reason)
  })
  app.on('child-process-gone', (_event, { type, name, reason, exitCode }) => {
    if (reason !== 'clean-exit') log.write(`A process is gone: ${name ?? type}, ${reason}, ${exitReason(exitCode)}.`)
  })
}

/** Shows the folder of the log, which is not there before something was written. */
async function openLogFolder(): Promise<void> {
  // Where it cannot be made, opening it says so.
  await mkdir(log.folder, { recursive: true }).catch(() => undefined)
  const problem = await shell.openPath(log.folder)
  if (!problem) return
  const options = { type: 'error' as const, message: 'Could not open the log folder.', detail: `${log.folder}\n\n${problem}`, buttons: ['OK'], noLink: true }
  await (mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options))
}

// --- The parts, each given the others it needs ---

// Where the app was started from may be gone, as when a terminal is closed. That is no error of the app's.
if (!app.isPackaged) for (const stream of [process.stdout, process.stderr]) stream.on('error', () => undefined)

const engine = createEngineHost<UtilityProcess>({
  fork: (logMark) =>
    utilityProcess.fork(join(__dirname, 'engine.js'), [], engineForkOptions(app.isPackaged, process.env, app.getPath('home'), logMark)),
  removeParts: exportFiles.removeEngineParts,
  ended: (why, cause) => {
    if (!flow.quitting()) mainWindow?.webContents.send('engine:exited', why, cause)
  },
  log: log.write,
  cleaner: (logMark) => engineLineCleaner(homedir(), logMark),
  // Only in development is there someone to read it.
  ...(app.isPackaged ? {} : { print: (to, chunk) => void process[to].write(chunk) })
})

/** Where it is kept that closing is not to ask about tables in memory. */
const memoryQuestionPath = (): string => join(app.getPath('userData'), MEMORY_QUESTION_FILE)

const flow = createCloseFlow({
  platform: process.platform,
  window: currentWindow,
  showMessageBox: (window, options) => dialog.showMessageBox(window, options),
  memoryQuestion: { asks: () => readAsksAboutMemory(memoryQuestionPath()), stop: () => stopAskingAboutMemory(memoryQuestionPath()) },
  answers: ipcMain,
  engine,
  exports: exportFiles,
  saves: { savesBusy, savesEnded },
  flushStorage: () => session.defaultSession.flushStorageData(),
  log,
  quit: () => app.quit()
})

const queue = createPageQueue({
  page: () => mainWindow?.webContents ?? null,
  mayMakeWindow: () => app.isReady() && !flow.leaving(),
  makeWindow: createWindow,
  clearRecentMenu: () => {
    menuState.recent = []
  },
  rebuildMenu: showMenu,
  recentClearedPath: () => join(app.getPath('userData'), 'recent-cleared')
})

const relaunch = createRelaunch({
  ownArgs: process.argv.slice(1),
  appPath: app.isPackaged ? null : app.getAppPath(),
  appImage: process.platform === 'linux' ? process.env.APPIMAGE : undefined,
  relaunch: (options) => app.relaunch(options)
})

const launches = createLaunches({
  leaving: flow.leaving,
  relaunchLater: relaunch.later,
  window: currentWindow,
  isReady: () => app.isReady(),
  makeWindow: createWindow,
  send: (path) => queue.send('app:openLaunched', path),
  own: [process.execPath, app.getAppPath(), __filename, ...(process.env.APPIMAGE ? [process.env.APPIMAGE] : [])]
})

// --- The menu and the theme ---

/** What the page has said the menu should show. */
const menuState: MenuState = { recent: [], actualPlan: false, dark: false, tabMovesFocus: false, wordWrap: false }

function showMenu(): void {
  installMenu(queue.send, menuState, setDark, () => void openLogFolder())
}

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
  showMenu()
}

/** Ticks View > Tab Moves Focus or not. Each page starts with Tab indenting, whatever the one before it had. */
function setTabMovesFocus(on: boolean): void {
  if (menuState.tabMovesFocus === on) return
  menuState.tabMovesFocus = on
  showMenu()
}

// --- The window ---

/** The parts of the screens that windows can be on, the main screen first. */
function screenAreas(): Electron.Rectangle[] {
  const main = screen.getPrimaryDisplay()
  return [main, ...screen.getAllDisplays().filter(({ id }) => id !== main.id)].map(({ workArea }) => workArea)
}

function createWindow(): void {
  const placePath = join(app.getPath('userData'), WINDOW_PLACE_FILE)
  const { bounds, maximized } = placeOnScreens(readWindowPlace(placePath), screenAreas())
  const window = new BrowserWindow({
    ...bounds,
    // Wide enough for the whole toolbar on one line, Dark Mode at its end included.
    minWidth: 720,
    minHeight: 400,
    show: false,
    // Until the page is drawn, which has the window called after its query window: see windowTitle.ts.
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
  flow.windowMade()
  queue.pageIsGone()
  // Not before it is to be shown, which maximizing it does.
  if (maximized) window.once('ready-to-show', () => window.maximize())
  keepWindowPlace(window, placePath)

  watchWindow(window, {
    flow,
    queue,
    isCurrent: () => mainWindow === window,
    forget: () => {
      mainWindow = null
      setTabMovesFocus(false)
    },
    pageReplaced: () => {
      exportRequests.pageReplaced()
      setTabMovesFocus(false)
    },
    abandonExports: exportFiles.abandonExports,
    stopEngine: engine.stop,
    openExternal: (url) => shell.openExternal(url),
    log: log.write
  })

  // The development server's address. An installed app shows its own page and no other, whatever it is started with.
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// --- What the page says and asks for ---

const page = fromPage(ipcMain, currentWindow)
answerFileRequests(page, dialog)
answerFolderRequests(page, shell)
const exportRequests = answerExportRequests(page, dialog, currentWindow, engine.current)

page.on('engine:connect', (window) => {
  const contents = window.webContents
  // An engine that is shutting down takes no more connections; the page gets the next one.
  engine.whenReady(() => {
    // While the user is still being asked whether to quit, the answer may be no, and
    // the page would then wait for ever for a connection that was refused meanwhile.
    if (flow.leaving() || contents.isDestroyed()) return
    const child = engine.ensure()
    const { port1, port2 } = new MessageChannelMain()
    child.postMessage({ type: 'connect' }, [port1])
    contents.postMessage('engine:port', null, [port2])
  })
})

page.on('engine:restart', () => engine.end('asked'))

// The page has stored query text, or the list of its windows. Sent to disk soon after, it is there also after a crash.
page.on('storage:changed', storageFlush(() => session.defaultSession.flushStorageData()))

page.on('theme:set', (_window, theme) => {
  if (isTheme(theme)) setDark(theme === 'dark')
})

// The page keeps the list of recent files; the menu that shows it is built here.
page.on('recent:set', (_window, paths) => {
  if (!Array.isArray(paths)) return
  menuState.recent = paths
    .filter((path): path is string => typeof path === 'string')
    .slice(0, MAX_RECENT_FILES + MAX_RECENT_DATA_FILES)
  showMenu()
})

page.on('menu:actualPlan', (_window, on) => {
  menuState.actualPlan = on === true
  showMenu()
  // Every page says this as it starts, after it has begun to listen for what the menu sends.
  queue.pageIsListening()
})

page.on('menu:tabMovesFocus', (_window, on) => {
  menuState.tabMovesFocus = on === true
  // Also when nothing changed: the item has ticked itself as it was clicked, whatever the page made of it.
  showMenu()
})

page.on('menu:wordWrap', (_window, on) => {
  menuState.wordWrap = on === true
  showMenu()
})

// By the step of the menu's items, which are Electron's own.
page.on('window:zoom', ({ webContents }, way) => {
  webContents.setZoomLevel(way === 'in' || way === 'out' ? webContents.getZoomLevel() + (way === 'in' ? 0.5 : -0.5) : 0)
})

page.on('help:open', (_window, item) => openHelp(item, () => void openLogFolder()))

// Chromium notices a screen reader by itself, but the page cannot ask it: the editor has to be told before it says its text.
page.on('screenReader:ask', (window) => window.webContents.send('app:screenReader', app.accessibilitySupportEnabled))
app.on('accessibility-support-changed', (_event, on) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:screenReader', on)
})

const writeClipboard = clipboardWriter(clipboard, process.platform)
/** Whether the page was last told that nothing was copied, which it is to take back once something is. */
let copyFailed = false
page.on('clipboard:write', (window, text) => {
  if (typeof text !== 'string') return
  const tell = (why: string | null): void => {
    if ((why === null && !copyFailed) || window.isDestroyed()) return
    copyFailed = why !== null
    window.webContents.send('clipboard:problem', why)
  }
  writeClipboard(text).then(
    () => tell(null),
    (error: unknown) => tell(errorText(error))
  )
})

// --- What happens to the app ---

app.on('second-instance', (_event, argv, workingDirectory) => launches.secondInstance(argv.slice(1), workingDirectory))
app.on('open-file', (event, path) => {
  event.preventDefault()
  launches.openFile(path)
})
app.on('before-quit', (event) => flow.beforeQuit(event))
app.on('will-quit', () => relaunch.ending())

// All that is worth waiting for has been waited for by now.
app.on('quit', () => {
  if (drivesHoldTheEnd(process.platform, process.getActiveResourcesInfo())) process.kill(process.pid, 'SIGKILL')
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

void app.whenReady().then(() => {
  if (!firstInstance) return
  // What a run that was ended without warning left half-written is removed now.
  void exportFiles.keepUnfinishedList(join(app.getPath('userData'), 'unfinished-files.json'))
  // Before the window: its first frame is drawn in the theme.
  applyTheme(readTheme(themePath()), false)
  showMenu()
  queue.starting()
  createWindow()
  void launches.open(process.argv.slice(1), process.cwd())
  app.on('activate', () => launches.activate())
})
