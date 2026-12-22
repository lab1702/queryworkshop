/** What is asked for while the app is quitting: a new instance does it once this one has ended. */
import { relaunchArgs } from './paths'

export interface RelaunchParts {
  /** What this instance was started with, without the program itself. */
  ownArgs: readonly string[]
  /** The folder of the app in a development build, which Electron must be given first; null when installed. */
  appPath: string | null
  /** The AppImage this instance was started from, if it was from one. */
  appImage: string | undefined
  /** Has the app started again once it has ended: app.relaunch. */
  relaunch(options: { args: string[]; execPath?: string }): void
}

export interface Relaunch {
  /** Has a new instance started: see `later` below. */
  later(paths: readonly string[]): void
  /** The app is about to end. */
  ending(): void
}

export function createRelaunch({ ownArgs, appPath, appImage, relaunch }: RelaunchParts): Relaunch {
  /** The files asked for since the quit was decided, in the order they came. */
  const relaunchPaths: string[] = []
  let relaunchWanted = false
  /** True once the app is about to end, when it is too late to wait for anything else to be asked. */
  let relaunchDue = false

  function relaunchNow(): void {
    if (!relaunchWanted) return
    relaunchWanted = false
    const args = relaunchArgs(ownArgs, appPath, relaunchPaths)
    // An AppImage runs from a folder that goes away with this instance, so the new one is started from the AppImage itself.
    relaunch(appImage ? { args, execPath: appImage } : { args })
    relaunchPaths.length = 0
  }

  return {
    /**
     * Has a new instance started, with these files, once this one has ended. The
     * quit is not called off: by then the window may be gone and the engine
     * stopped. All that is asked for meanwhile goes to the one new instance, as
     * one list, so that it opens the databases first as it does at any start.
     */
    later(paths) {
      relaunchWanted = true
      for (const path of paths) if (!relaunchPaths.includes(path)) relaunchPaths.push(path)
      if (relaunchDue) relaunchNow()
    },
    ending() {
      relaunchDue = true
      relaunchNow()
    }
  }
}
