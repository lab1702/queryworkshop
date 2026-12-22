/** Requests that are taken from the page of the app's window, and from nobody else. */
import type { BrowserWindow, IpcMain } from 'electron'

/** The parts of ipcMain this needs. */
export type PageIpc = Pick<IpcMain, 'on' | 'handle'>

export interface FromPage {
  /** Listens for something the page says. */
  on(channel: string, listener: (window: BrowserWindow, ...args: unknown[]) => void): void
  /** Answers a request of the page. Anyone else gets what `refused` gives, or the error it throws. */
  answer<T>(channel: string, refused: () => T, answer: (window: BrowserWindow, ...args: unknown[]) => Promise<T>): void
}

export function fromPage(ipc: PageIpc, currentWindow: () => BrowserWindow | null): FromPage {
  /** The app's window, if it is its page that is asking. */
  const asking = (sender: unknown): BrowserWindow | null => {
    const window = currentWindow()
    return window && window.webContents === sender ? window : null
  }
  return {
    on(channel, listener) {
      ipc.on(channel, (event, ...args: unknown[]) => {
        const window = asking(event.sender)
        if (window) listener(window, ...args)
      })
    },
    answer(channel, refused, answer) {
      ipc.handle(channel, async (event, ...args: unknown[]) => {
        const window = asking(event.sender)
        return window ? answer(window, ...args) : refused()
      })
    }
  }
}

export const notAllowed = (): never => {
  throw new Error('Not allowed.')
}
