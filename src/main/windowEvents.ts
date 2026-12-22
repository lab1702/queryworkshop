/** What the app does as something happens to its window or to the page in it. */
import type { BrowserWindow } from 'electron'
import type { CloseFlow } from './closeFlow'
import { exitReason } from './engineHost'
import type { PageQueue } from './pageQueue'
import { isWebAddress } from './paths'

export interface WindowParts {
  flow: Pick<CloseFlow, 'windowClosing' | 'sessionMayEnd' | 'sessionEnds' | 'recoverPage'>
  queue: Pick<PageQueue, 'pageIsGone' | 'windowClosed'>
  /** True while this is the window of the app, and not one that another has taken the place of. */
  isCurrent(): boolean
  /** The window is closed, and the app has none. */
  forget(): void
  /** The page crashed or is being loaded again: what it was doing, and asked for, is not to go on. */
  pageReplaced(): void
  /** Ends the saves of results the page was writing. */
  abandonExports(): Promise<void>
  stopEngine(): Promise<void>
  openExternal(url: string): Promise<void>
  log(text: string): void
}

export function watchWindow(window: BrowserWindow, parts: WindowParts): void {
  const { flow, queue, isCurrent } = parts
  window.once('ready-to-show', () => window.show())
  window.on('close', (event) => flow.windowClosing(window, event))
  window.on('query-session-end', (event) => flow.sessionMayEnd(event))
  // The session ends now, whatever is under way, and the process may be ended as
  // soon as this returns. What can be done at once is done here; the rest is started,
  // and the list on disk has whatever is left half-written for the next start.
  window.on('session-end', () => flow.sessionEnds())
  window.on('closed', () => {
    if (isCurrent()) {
      parts.forget()
      queue.windowClosed()
    }
    void parts.abandonExports()
    // Nothing is left to use the engine. Where the app goes on without a window, the
    // database files must not stay open behind the user's back.
    void parts.stopEngine()
  })
  window.on('unresponsive', () => parts.log('The window does not respond.'))
  window.on('responsive', () => parts.log('The window responds again.'))

  const page = window.webContents
  // The page that was writing them is gone, so nothing will finish these files.
  page.on('render-process-gone', (_event, details) => {
    parts.log(`The page is gone: ${details.reason}, ${exitReason(details.exitCode)}.`)
    parts.pageReplaced()
    // Nothing is listening any more: what is sent from here waits for the page that comes next.
    if (isCurrent()) queue.pageIsGone()
    void parts.abandonExports()
    if (details.reason !== 'clean-exit') void flow.recoverPage(window).catch(() => {})
  })
  page.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return
    parts.pageReplaced()
    // The page is being loaded again, and the one that was listening is on its way out.
    if (isCurrent()) queue.pageIsGone()
    void parts.abandonExports()
  })

  // The app is a single local page: nothing may navigate it away or open child windows.
  // A web link (Ctrl+click in the editor) goes to the browser instead.
  page.setWindowOpenHandler(({ url }) => {
    if (isWebAddress(url)) void parts.openExternal(url)
    return { action: 'deny' }
  })
  // A reload of the page itself is fine (the dev server relies on it).
  page.on('will-navigate', (event, url) => {
    if (url !== page.getURL()) event.preventDefault()
  })
}
