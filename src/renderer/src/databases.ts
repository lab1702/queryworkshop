import { flushSync } from 'react-dom'
import { fileName } from '../../shared/files'
import type { AttachResult, EngineEvent } from '../../shared/protocol'
import { errorText } from '../../shared/text'
import {
  attachNotice,
  loadChosenReadOnly,
  movesToOpened,
  readOnlyChoice,
  reopenFailure,
  reopensReadOnly,
  reopensReadWrite,
  runMovedWindow,
  saveChosenReadOnly
} from './databaseOpening'
import type { ModeReopen, OpenMode } from './databaseOpening'
import type { Page } from './page'
import { whyNotClosed } from './openTransactions'
import { notReopenedNotice } from './state/notices'
import { problemNotice } from './problems'
import { noteDatabase } from './recent'
import { databaseFileOf, reservedDatabases } from './state/databaseLists'
import type { Notice, SavedDatabase } from './state/model'
import { samePath } from './state/paths'
import { forgetSavedDatabase, loadDatabases, saveDatabases } from './state/storage'
import type { SwitchResult } from './switches'

/** Database files asked for together, for one query window: see `openFor`. */
export interface OpenRequest {
  tabId: string
  /** The mark of the window's database taken as they were asked for: see `DatabaseSwitches.mark`. */
  mark: number
  /** Set once one of them is open. */
  opened: boolean
}

export type Databases = ReturnType<typeof attachedDatabases>

/**
 * The database files that are open, those that could not be opened again, and which of them each query window
 * is in. `waits` says whether a query window has a run waiting for its switches, and `show` brings a database into view in
 * Object Explorer, which the user has just asked to be open.
 */
export function attachedDatabases(page: Page, waits: (tabId: string) => boolean, show: (name: string) => void = () => undefined) {
  const { state, dispatch, failed, engine, switches } = page

  /** How many times the databases of the last session are being reopened right now. */
  let restoring = 0
  /** Database files the user chose to forget while their reopening was under way. */
  const forgotten = new Set<string>()
  /**
   * The remembered databases whose reopening has not been seen to succeed, until the list of
   * those not available has them. A file opened meanwhile must not be given one of their names:
   * a query window that shows the name means that database, and so does the remembered list.
   */
  const reopening = new Set<SavedDatabase>()

  /**
   * A fresh engine has nothing attached: open again what was open last time.
   * Runs as the connection opens, so these requests reach the engine before
   * any query does, and a query never finds its database missing.
   * While this is under way the catalog is incomplete and must not be saved.
   */
  const restore = (): void => {
    const saved = loadDatabases()
    if (saved.length === 0) return
    restoring++
    dispatch({ type: 'reopening' })
    for (const database of saved) reopening.add(database)
    const attempts = saved.map((database) =>
      engine
        .request({ type: 'attach', path: database.path, readOnly: database.readOnly, create: false, alias: database.name })
        .then(
          () => {
            // It is attached under its name now, and the engine keeps that name from any other file.
            reopening.delete(database)
            return null
          },
          (error: unknown) => ({ ...database, error: errorText(error) })
        )
    )
    void Promise.all(attempts).then((results) => {
      // Not those the user chose to forget while this was under way.
      const failed = results.flatMap((result) => (result && !forgotten.has(result.path) ? [result] : []))
      restoring--
      for (const database of reopening) if (forgotten.has(database.path)) reopening.delete(database)
      // Only for what was under way: a file that is opened again later is no longer forgotten.
      if (restoring === 0) forgotten.clear()
      // Those that failed stay listed, so they can be tried again or forgotten.
      dispatch({ type: 'unavailable', databases: failed })
      if (failed.length > 0) dispatch({ type: 'notice', notice: notReopenedNotice(failed) })
    })
  }

  /** The names a database file that is opened now is not to be given, and the files they belong to. */
  const reserved = () => reservedDatabases(state().unavailable, [...reopening], forgotten)

  /**
   * The name query windows still have the database file `path` by, where it was detached from under them: opened
   * again it is to have that name, which need not be the one of the file, or they would not find it again. None for a
   * file in `known`, which are the names above: the engine takes one name for a file, and the second for another's.
   */
  const detachedNames = (path: string, known: { path: string }[]): { name: string; path: string }[] => {
    if (known.some((entry) => samePath(entry.path, path))) return []
    const { tabs, catalog } = state()
    const tab = tabs.find(({ database, databaseFile }) => databaseFile && samePath(databaseFile, path) && databaseFileOf(catalog, database) === undefined)
    return tab ? [{ name: tab.database, path }] : []
  }

  /**
   * Makes `database` the current database of a tab. Resolves to its name, or to the reason it failed.
   * Every move of a window's database goes through here, the dropdown's and that of a database file
   * just opened, and is pending until the engine has answered: after the window's switches before
   * it, and before whatever is to run in the window then. `opened` is for a file just opened: which
   * it is, where the catalog may not have it yet, and the mark of the request it was opened for.
   */
  const moveTabToDatabase = (
    tabId: string,
    database: string,
    opened?: { file: string; mark: number }
  ): Promise<SwitchResult> => {
    const send = async (): Promise<SwitchResult> => {
      try {
        const name = await engine.request<string>({ type: 'useDatabase', tabId, database })
        const file = opened ? opened.file : databaseFileOf(state().catalog, name)
        // Drawn at once: the switch is over with this, and an F5 pressed before the page had the window in its new
        // database would send the run to the one it has left, which the engine refuses.
        flushSync(() => dispatch({ type: 'setTabDatabase', tabId, database: name, file }))
        return { name }
      } catch (error) {
        return { error: errorText(error) }
      }
    }
    return switches.begin(tabId, database, send, opened?.mark)
  }

  /** Puts a query window in the database chosen in its dropdown, or says why it stays where it is. */
  const switchDatabase = async (tabId: string, database: string): Promise<void> => {
    const result = await moveTabToDatabase(tabId, database)
    if ('error' in result) failed(`Could not switch to "${database}"`, result.error)
  }

  /**
   * The database files the user has opened read-only, or made so, since the page started, by the
   * paths DuckDB knows them by. A file the app is launched with leaves these as they are.
   */
  let chosenReadOnly: string[] = loadChosenReadOnly()
  const chooseReadOnly = (path: string, readOnly: boolean): void => {
    const others = chosenReadOnly.filter((other) => !samePath(other, path))
    chosenReadOnly = readOnly ? [...others, path] : others
    saveChosenReadOnly(chosenReadOnly)
  }

  /**
   * Reopens an attached database read-only or read-write. Resolves to null once it is, or to why
   * it is not. One that could be opened neither way stays listed as not available.
   */
  const reopenDatabase = async (name: string, readOnly: boolean): Promise<string | null> => {
    // As it was open before: the engine closes the file to reopen it, and if it can open it
    // neither way, this is what must stay remembered.
    const before = state().catalog.find((entry) => entry.name === name)
    try {
      await engine.request({ type: 'setReadOnly', name, readOnly })
      return null
    } catch (error) {
      // Not when the engine refused before closing the file, as for a database detached ahead of this.
      const lost = reopenFailure(before, error)
      if (lost) dispatch(lost)
      return whyNotClosed(error, state().tabs, 'reopening', name)
    }
  }

  /**
   * The database file each query window was not put in because another file had been asked for
   * since. That one is to have the window, but if it cannot be opened, this one is.
   */
  const passedOver = new Map<string, { mark: number; name: string; path: string }>()

  /**
   * Notes that database files are to be opened for the query window `tabId`, for all the files that
   * are asked for together. Taken as they are asked for, and not as each has its turn: a large file
   * takes a while to open, and a window the user has gone to meanwhile must not find itself in
   * another database. Counted as a choice of the window's database, so of two requests for it the
   * one made last wins. `endOpenFor` is called once they have all been dealt with.
   */
  const openFor = (tabId: string): OpenRequest => ({ tabId, mark: switches.mark(tabId), opened: false })
  const endOpenFor = async ({ tabId, mark, opened }: OpenRequest): Promise<void> => {
    if (opened) return
    // Nothing was opened, so nothing was chosen: a file asked for before these may have the window.
    switches.withdraw(tabId, mark)
    const last = passedOver.get(tabId)
    if (!last || switches.chosenSince(tabId, last.mark)) return
    passedOver.delete(tabId)
    const tab = state().tabs.find((t) => t.id === tabId)
    const since = { chosenSince: false, waiting: waits(tabId) }
    if (movesToOpened(tab, since)) await moveTabToDatabase(tabId, last.name, { file: last.path, mark: last.mark })
  }

  /**
   * Attaches a database file and puts the query window it was asked for in it. Reports
   * nothing itself: resolves to what to tell the user, and to the database the
   * query window is now in, if it moved. `launched` is for a file the app was
   * launched with, which is opened read-write: see `reopensReadWrite`. One asked for read-only is
   * reopened so where it is open read-write.
   *
   * The window stays where it is if the user has chosen another database for it
   * since the file was asked for: see `movesToOpened`.
   */
  const attach = async (
    path: string,
    mode: OpenMode,
    request: OpenRequest,
    launched = false
  ): Promise<{ notice: Notice; database?: string }> => {
    const { tabId, mark } = request
    try {
      const result = await engine.request<AttachResult>(() => ({
        type: 'attach',
        path,
        readOnly: mode === 'readOnly',
        create: mode === 'create',
        // A database that is not available keeps its name: query windows still refer to it.
        // If this is its file, it comes back under that name, and no other file is given it.
        // The engine tells which it is: it knows a file by its real name, whatever link or
        // mapped folder the path here goes through.
        // Made up as it is sent: if it starts the engine, the databases reopened as the
        // connection opens are sent first, and their names are reserved by then.
        unavailable: [...reserved(), ...detachedNames(path, reserved())]
      }))
      request.opened = true
      show(result.name)
      let opened = result
      let reopen: ModeReopen | null = null
      const toReadOnly = reopensReadOnly(mode, result)
      if (toReadOnly || reopensReadWrite(launched, mode, result, chosenReadOnly)) {
        const why = await reopenDatabase(result.name, toReadOnly)
        reopen = why === null ? { reopened: true } : { error: why }
        if (why === null) opened = { ...result, readOnly: toReadOnly }
        if (why === null && toReadOnly) chooseReadOnly(result.path, true)
      } else {
        const readOnly = readOnlyChoice(mode, result)
        if (readOnly !== null) chooseReadOnly(result.path, readOnly)
      }
      const tab = state().tabs.find((t) => t.id === tabId)
      const since = { chosenSince: switches.chosenSince(tabId, mark), waiting: waits(tabId) }
      // Kept for if the files asked for since cannot be opened. Of those passed over, the last asked for.
      if (since.chosenSince && mark >= (passedOver.get(tabId)?.mark ?? 0)) {
        passedOver.set(tabId, { mark, name: result.name, path: result.path })
      }
      // After the window's switches that are still pending, all of them chosen before the file was asked for.
      const moved = movesToOpened(tab, since) ? await moveTabToDatabase(tab.id, result.name, { file: result.path, mark }) : null
      // As it is open now, which is not what was asked for if it was open already. Noted even when
      // the query window could not be put in it: the file is open all the same, and is reopened next time.
      noteDatabase(path, opened.path, opened.readOnly)
      const database = moved && 'name' in moved ? moved.name : undefined
      return { notice: attachNotice(path, opened, moved, reopen), database }
    } catch (error) {
      return { notice: problemNotice(`Could not open "${fileName(path)}"`, error, path) }
    }
  }

  return {
    restore,
    reserved,
    show,
    switchDatabase,
    chooseReadOnly,
    reopen: reopenDatabase,
    openFor,
    endOpenFor,
    attach,
    /** Stops trying to open a database file on each launch. */
    forget: (path: string): void => {
      if (restoring > 0) forgotten.add(path)
      forgetSavedDatabase(path)
      dispatch({ type: 'forgetDatabase', path })
    },
    /** Forgets what is known of a query window that is being closed. */
    forgetWindow: (tabId: string): void => void passedOver.delete(tabId),
    /** Told of what the engine says, ahead of the page's state. */
    heard: (event: EngineEvent): void => {
      // Told before the window shows it: a file being opened for the window must not then move it.
      if (event.type === 'runEnd' && runMovedWindow(state().tabs.find((t) => t.id === event.tabId), event.database)) {
        switches.mark(event.tabId)
      }
    },
    /** Those that failed are listed as not available once the page is drawn with them, and reserved from there on. */
    unavailableListed: (): void => {
      if (restoring === 0) reopening.clear()
    },
    /** Remembers which database files are open, once the engine's list is complete. */
    remember: (): void => {
      const { engine, catalog, unavailable } = state()
      if (engine.state !== 'ready' || restoring > 0) return
      saveDatabases(catalog, unavailable)
    }
  }
}
