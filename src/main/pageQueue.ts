/** Messages to the page that must not be lost: they wait for a page that is there to take them. */
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import type { AppCommand } from '../shared/protocol'

/** Commands, files picked from File > Open Recent, and files the app was given to open. */
export type PageChannel = 'app:command' | 'app:openRecent' | 'app:openLaunched'

const OPENS_SOMETHING: ReadonlySet<string> = new Set<AppCommand>([
  'newQuery',
  'openFile',
  'openDatabase',
  'openDatabaseReadOnly',
  'newDatabase',
  'showShortcuts'
])

export interface PageQueueParts {
  /** The page of the window, or null when the app has no window. */
  page(): { send(channel: string, value: string): void } | null
  /** Whether a window may be made now: not before the app is ready, nor once it is quitting. */
  mayMakeWindow(): boolean
  makeWindow(): void
  /** Shows the recent list cleared in the menu. */
  clearRecentMenu(): void
  /** Builds the menu again, as it should be. */
  rebuildMenu(): void
  /** Where it is noted that the recent list was cleared with no page to clear it, for the next start. */
  recentClearedPath(): string
}

export interface PageQueue {
  /** Sends the page something: see `send` below. */
  send(channel: PageChannel, value: string): void
  /** The page of the window has said it is there. */
  pageIsListening(): void
  /** The page went away, or is being loaded again: what is sent from here waits for the one that comes next. */
  pageIsGone(): void
  /** The window is closed, and its page with it. */
  windowClosed(): void
  /** The app starts, and its first window is about to be made. */
  starting(): void
}

export function createPageQueue(parts: PageQueueParts): PageQueue {
  /** True once the page of the window has said it is there. A window that was just made has no page yet. */
  let pageListening = false
  const waitingForPage: { channel: PageChannel; value: string }[] = []

  /**
   * Sends a menu command or a file to open to the page. Without a window, as on
   * macOS once it is closed, one is made first, and the message waits for its page.
   */
  function send(channel: PageChannel, value: string): void {
    const page = parts.page()
    if (page && pageListening) {
      page.send(channel, value)
      return
    }
    // Only what opens something is a reason to make a window: Close Query with no window is nothing to do.
    if (!page && channel === 'app:command' && !OPENS_SOMETHING.has(value)) {
      commandWithoutWindow(value)
      return
    }
    waitingForPage.push({ channel, value })
    if (!page && parts.mayMakeWindow()) parts.makeWindow()
  }

  /** Notes, or forgets, that the next page must clear its recent list. A failure only means the list comes back. */
  function recentClearedLater(cleared: boolean): void {
    try {
      if (cleared) writeFileSync(parts.recentClearedPath(), '')
      else rmSync(parts.recentClearedPath(), { force: true })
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
      parts.clearRecentMenu()
      if (!waitingForPage.some((waiting) => waiting.channel === 'app:command' && waiting.value === command)) {
        waitingForPage.push({ channel: 'app:command', value: command })
      }
      recentClearedLater(true)
    }
    // A checkbox item, as Include Actual Execution Plan is, ticks itself as it is clicked, and
    // with no page nothing keeps that. The menu is built again to show what is so.
    parts.rebuildMenu()
  }

  return {
    send,
    pageIsListening() {
      pageListening = true
      for (const { channel, value } of waitingForPage.splice(0)) {
        parts.page()?.send(channel, value)
        if (channel === 'app:command' && value === 'clearRecent') recentClearedLater(false)
      }
    },
    pageIsGone() {
      pageListening = false
    },
    windowClosed() {
      pageListening = false
      // Meant for the window that is gone, not for whichever comes next. Clearing the recent
      // list is not: the list is the app's, and the next page still keeps it.
      const kept = waitingForPage.filter((waiting) => waiting.channel === 'app:command' && waiting.value === 'clearRecent')
      waitingForPage.splice(0, waitingForPage.length, ...kept.slice(0, 1))
    },
    starting() {
      // The recent list was cleared with no window, and the app ended before a page could clear it.
      // At the front: a file the app was opened with, queued already, goes on the cleared list.
      if (existsSync(parts.recentClearedPath())) waitingForPage.unshift({ channel: 'app:command', value: 'clearRecent' })
    }
  }
}
