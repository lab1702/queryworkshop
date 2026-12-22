import type { QueryWorkshopApi } from '../../shared/protocol'
import type { EditorHandle } from './components/Editor'
import type { Engine } from './engineClient'
import { problemNotice } from './problems'
import type { AppState } from './state/model'
import type { Action } from './state/reducer'
import type { DatabaseSwitches } from './switches'

/**
 * What the modules that do the page's work have of the page. They are plain functions and not part of the
 * component, so that each can be read and tested by itself: what they need is given to them, and what they
 * remember between two actions is their own.
 */
export interface Page {
  /** The state as it was last drawn. What has been dispatched since is not in it yet. */
  state(): AppState
  dispatch(action: Action): void
  /**
   * Says in the status bar that something failed, and why, with the whole text in the detail. `files` are the paths
   * of the file it is about, if any, which `what` names without its folders: see `problemNotice`.
   */
  failed(what: string, error: unknown, ...files: string[]): void
  /** The editor, or null while it is not there. */
  editor(): EditorHandle | null
  /** What the page asks the main process. */
  api: QueryWorkshopApi
  engine: Engine
  /** Every move of a query window's database goes through here: see `moveTabToDatabase` in databases.ts. */
  switches: DatabaseSwitches
}

/** A page out of its parts, which can say what failed. */
export function pageOf(parts: Omit<Page, 'failed'>): Page {
  return {
    ...parts,
    failed: (what, error, ...files) => parts.dispatch({ type: 'notice', notice: problemNotice(what, error, ...files) })
  }
}
