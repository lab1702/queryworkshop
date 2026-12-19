import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { ENGINE_PORT_MESSAGE } from '../shared/protocol'
import type { AppCommand, DuckStudioApi } from '../shared/protocol'

const api: DuckStudioApi = {
  platform: process.platform,
  pathForFile: (file) => webUtils.getPathForFile(file),
  chooseDatabase: (mode) => ipcRenderer.invoke('dialog:database', mode),
  copyText: (text) => ipcRenderer.send('clipboard:write', text),
  startExport: (suggestedName) => ipcRenderer.invoke('export:start', suggestedName),
  writeExport: (id, text) => ipcRenderer.invoke('export:write', id, text),
  endExport: (id, keep) => ipcRenderer.invoke('export:end', id, keep),
  connectEngine: () => ipcRenderer.send('engine:connect'),
  onCommand: (callback) => {
    const listener = (_event: unknown, command: AppCommand): void => callback(command)
    ipcRenderer.on('app:command', listener)
    return () => ipcRenderer.removeListener('app:command', listener)
  },
  onEngineExited: (callback) => {
    ipcRenderer.on('engine:exited', () => callback())
  }
}

contextBridge.exposeInMainWorld('duckstudio', api)

// Message ports cannot cross the context bridge, so the engine port is passed
// on to the page with window.postMessage.
ipcRenderer.on('engine:port', (event) => {
  window.postMessage({ type: ENGINE_PORT_MESSAGE }, '*', event.ports)
})
