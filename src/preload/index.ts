import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { ENGINE_PORT_MESSAGE } from '../shared/protocol'
import { errorText } from '../shared/text'
import type { CloseRisks } from '../shared/closing'
import type { AppCommand, EngineEnd, QueryWorkshopApi } from '../shared/protocol'

/**
 * Asks the main process for something. A failure comes back with only what
 * went wrong, without the wrapping Electron puts around it.
 */
async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return (await ipcRenderer.invoke(channel, ...args)) as T
  } catch (error) {
    throw new Error(errorText(error).replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, ''))
  }
}

/**
 * Says what closing would lose. Null until the page has loaded far enough to know. While the
 * page has not yet heard from the engine, its answer says that it cannot count the transactions.
 */
let reportCloseRisks: (() => CloseRisks) | null = null

const api: QueryWorkshopApi = {
  platform: process.platform,
  pathForFile: (file) => webUtils.getPathForFile(file),
  chooseDatabase: (mode) => invoke('dialog:database', mode),
  chooseMemoryFile: (name) => invoke('dialog:memoryFile', name),
  chooseFiles: () => invoke('dialog:open'),
  chooseSavePath: (suggestedName) => invoke('dialog:saveScript', suggestedName),
  readTextFile: (path) => invoke('file:read', path),
  fileStamp: (path) => invoke('file:stamp', path),
  writeTextFile: (path, text, encoding, expected) => invoke('file:write', path, text, encoding, expected),
  confirmOverwrite: (name, unfinished) => invoke('dialog:confirmOverwrite', name, unfinished === true),
  confirmSave: (name, incomplete, lost) => invoke('dialog:confirmSave', name, incomplete === true, lost),
  confirmClose: (name, warnings, mayCommit) => invoke('dialog:confirmClose', name, warnings, mayCommit === true),
  confirmDetach: (name, tables) => invoke('dialog:confirmDetach', name, tables),
  confirmRestartEngine: (warnings) => invoke('dialog:confirmRestartEngine', warnings),
  restartEngine: () => ipcRenderer.send('engine:restart'),
  showInFolder: (path) => invoke('file:showInFolder', path),
  setActualPlan: (on) => ipcRenderer.send('menu:actualPlan', on),
  setTabMovesFocus: (on) => ipcRenderer.send('menu:tabMovesFocus', on),
  setWordWrap: (on) => ipcRenderer.send('menu:wordWrap', on),
  onScreenReader: (callback) => {
    const listener = (_event: unknown, on: boolean): void => callback(on)
    ipcRenderer.on('app:screenReader', listener)
    ipcRenderer.send('screenReader:ask')
    return () => ipcRenderer.removeListener('app:screenReader', listener)
  },
  zoomWindow: (way) => ipcRenderer.send('window:zoom', way),
  openHelp: (page) => ipcRenderer.send('help:open', page),
  setTheme: (theme) => ipcRenderer.send('theme:set', theme),
  setRecentFiles: (paths) => ipcRenderer.send('recent:set', paths),
  onOpenRecent: (callback) => {
    const recent = (_event: unknown, path: string): void => callback(path, false)
    const launched = (_event: unknown, path: string): void => callback(path, true)
    ipcRenderer.on('app:openRecent', recent)
    ipcRenderer.on('app:openLaunched', launched)
    return () => {
      ipcRenderer.removeListener('app:openRecent', recent)
      ipcRenderer.removeListener('app:openLaunched', launched)
    }
  },
  fileIsGone: (path) => invoke('file:gone', path),
  fileIsMissing: (path) => invoke('file:missing', path),
  storageChanged: () => ipcRenderer.send('storage:changed'),
  copyText: (text) => ipcRenderer.send('clipboard:write', text),
  onCopyProblem: (callback) => {
    const listener = (_event: unknown, why: string | null): void => callback(why)
    ipcRenderer.on('clipboard:problem', listener)
    return () => ipcRenderer.removeListener('clipboard:problem', listener)
  },
  startExport: (suggestedName, which) => invoke('export:start', suggestedName, which),
  parquetDone: (part) => ipcRenderer.send('export:parquetDone', part),
  writeExport: (id, text) => invoke('export:write', id, text),
  endExport: (id, keep) => invoke('export:end', id, keep),
  connectEngine: () => ipcRenderer.send('engine:connect'),
  onCommand: (callback) => {
    const listener = (_event: unknown, command: AppCommand): void => callback(command)
    ipcRenderer.on('app:command', listener)
    return () => ipcRenderer.removeListener('app:command', listener)
  },
  onEngineExited: (callback) => {
    ipcRenderer.on('engine:exited', (_event, why: string, cause?: EngineEnd) => callback(why, cause))
  },
  onCloseRequested: (report) => {
    reportCloseRisks = report
  }
}

// Always answered, and at once: the window stays open until the answer is in.
ipcRenderer.on('app:closing', (_event, question: unknown) => {
  let risks: CloseRisks | null = null
  try {
    risks = reportCloseRisks?.() ?? null
  } catch {
    // A page that cannot say is closed as if nothing were at risk.
  }
  ipcRenderer.send('app:closeRisks', question, risks)
})

contextBridge.exposeInMainWorld('queryWorkshop', api)

// Message ports cannot cross the context bridge, so the engine port is passed
// on to the page with window.postMessage.
ipcRenderer.on('engine:port', (event) => {
  window.postMessage({ type: ENGINE_PORT_MESSAGE }, '*', event.ports)
})
