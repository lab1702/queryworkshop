/** Starting the app while it runs, and the files it is given to open, whichever way they come. */
import { gatherPaths, launchFiles, OPEN_FILE_QUIET_MS, requestedPaths } from './paths'

export interface LaunchParts {
  /** True once the app is on its way out: see CloseFlow. */
  leaving(): boolean
  /** Has a new instance started with these files once this one has ended. */
  relaunchLater(paths: readonly string[]): void
  /** The window of the app, if it has one. */
  window(): { isMinimized(): boolean; restore(): void; focus(): void } | null
  isReady(): boolean
  makeWindow(): void
  /** Sends the page a file it is given to open, or keeps it for the page that comes. */
  send(path: string): void
  /** The files of the app itself, which are not to be opened when they are among the arguments. */
  own?: readonly string[]
  /** For the tests: how long files that are opened one at a time are waited for. */
  quietMs?: number
}

export interface Launches {
  /** The app was started again, and that instance has given way to this one. */
  secondInstance(args: readonly string[], workingDirectory: string): void
  /** macOS has a file to open. It may say so before the app is ready. */
  openFile(path: string): void
  /** macOS starts the app again while it runs. */
  activate(): void
  /** Opens the files among the arguments: see `open` below. */
  open(args: readonly string[], workingDirectory: string): Promise<void>
}

export function createLaunches(parts: LaunchParts): Launches {
  const { leaving, relaunchLater } = parts

  /**
   * Opens the files the app was started with, or given later on its command
   * line, through "Open with" or from the Finder. The page takes them as it takes a file from
   * File > Open Recent, which opens any kind by its path, but on a channel of their own: a
   * database given this way is opened read-write, whether or not it was read-only when it was
   * last open. Only Open Recent opens one again as it was.
   */
  async function open(args: readonly string[], workingDirectory: string): Promise<void> {
    for (const path of await launchFiles(args, workingDirectory, parts.own)) parts.send(path)
  }

  // macOS hands over a file to open with an event of its own, and may do so before the app is ready.
  // Files opened together come one event each, so they are gathered and opened as
  // one list, in which the databases come first. Before the app is ready, what is
  // sent waits for the page with everything else.
  const openFileGathered = gatherPaths((paths) => {
    if (leaving()) relaunchLater(paths)
    else void open(paths, process.cwd())
  }, parts.quietMs ?? OPEN_FILE_QUIET_MS)

  return {
    secondInstance(args, workingDirectory) {
      // This instance is on its way out, and the one that was just started has already given
      // way to it. What it was started for is done by a new instance once this one has ended.
      if (leaving()) {
        relaunchLater(requestedPaths(args, workingDirectory))
        return
      }
      const window = parts.window()
      if (window) {
        if (window.isMinimized()) window.restore()
        window.focus()
      } else if (parts.isReady()) {
        // On macOS the app goes on without a window; a second start is a request for one.
        parts.makeWindow()
      }
      void open(args, workingDirectory)
    },
    openFile(path) {
      // Not gathered while quitting: the app could be gone before the moment of waiting is over.
      if (leaving()) relaunchLater([path])
      else openFileGathered(path)
    },
    activate() {
      // On macOS starting the app again while it runs, from the Finder, the Dock or Spotlight, comes
      // here rather than as a second instance. While it is quitting, its window is only hidden, or
      // one made now could run nothing, so it starts again once it has ended, as a second instance does.
      if (leaving()) {
        relaunchLater([])
        return
      }
      if (!parts.window()) parts.makeWindow()
    },
    open
  }
}
