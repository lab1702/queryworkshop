/** What the page keeps for the next launch: the query windows, each one's text, and the databases that were open. */
import { sameName } from '../../../shared/names'
import type { CatalogDatabase, FileStamp } from '../../../shared/protocol'
import type { ClosedQuery } from '../closedQueries'
import { notAttached } from './databaseLists'
import { DEFAULT_DATABASE, blankTab, updateTab } from './model'
import type { AppState, QueryTab, SavedDatabase, TabFile, UnavailableDatabase } from './model'
import { isLocalPath, samePath } from './paths'

// --- persistence: tab list in one key, each tab's SQL in its own key ---

const TABS_KEY = 'queryworkshop.tabs'
const SQL_PREFIX = 'queryworkshop.sql.'
const sqlKey = (tabId: string): string => `${SQL_PREFIX}${tabId}`

/**
 * Text of new query windows that the editor has not shown yet. Kept here as
 * well as in storage, so a script too large for storage still opens.
 */
const stagedSql = new Map<string, string>()

/**
 * What happens when a query's text does not fit in storage, to tell the user, and once something has been stored, to
 * have it sent to disk. Set by the app.
 */
export const sqlStorage: { onFull: (() => void) | null; onStored: (() => void) | null } = { onFull: null, onStored: null }

/** What did not fit in storage, which is all that the next launch will not have. Closing asks about it. */
export const unkept = {
  /** Query windows whose text, as it is now, did not fit in storage and will not be there at the next launch. */
  sql: new Set<string>(),
  /**
   * True while the list of query windows, as it is now, is not the one kept for the next launch:
   * it did not fit. The windows opened since the last list that did would not come back.
   */
  tabs: false
}

/**
 * Puts something in storage. Where it does not fit, the queries that were closed make room for it, the oldest first: the
 * windows that are open come before them. Throws where that is not enough.
 */
function store(key: string, value: string): void {
  const closed = localStorage.getItem(CLOSED_KEY)
  for (;;) {
    try {
      localStorage.setItem(key, value)
      sqlStorage.onStored?.()
      return
    } catch (error) {
      if (localStorage.getItem(CLOSED_KEY) === null) {
        // They have made room for nothing, then.
        if (closed !== null) localStorage.setItem(CLOSED_KEY, closed)
        throw error
      }
      storeClosed(loadClosed().slice(1))
    }
  }
}

/**
 * Writes one of the lists kept for the next launch. Storage is limited, and
 * these are written while the page draws, where an error would take the whole
 * window down: when the list does not fit, the user is told and the last one
 * that did stays. False when it was not kept.
 */
function keep(key: string, value: string): boolean {
  try {
    store(key, value)
    return true
  } catch {
    sqlStorage.onFull?.()
    return false
  }
}

export function loadSql(tabId: string): string {
  return stagedSql.get(tabId) ?? localStorage.getItem(sqlKey(tabId)) ?? ''
}

/** True if a query window's text was kept from the last session. */
function hasSavedSql(tabId: string): boolean {
  return localStorage.getItem(sqlKey(tabId)) !== null
}

/**
 * Keeps a query's text for the next launch. Storage is limited; false when the text did not fit,
 * which the user is told of unless `quiet`.
 */
export function saveSql(tabId: string, sql: string, quiet = false): boolean {
  try {
    store(sqlKey(tabId), sql)
    unkept.sql.delete(tabId)
    return true
  } catch {
    unkept.sql.add(tabId)
    // Older text must not come back in place of this: better nothing than the wrong thing.
    localStorage.removeItem(sqlKey(tabId))
    if (!quiet) sqlStorage.onFull?.()
    return false
  }
}

/** Gives a new query window its text. False when the text could not also be kept for the next launch. */
export function stageSql(tabId: string, sql: string): boolean {
  stagedSql.set(tabId, sql)
  return saveSql(tabId, sql)
}

/** The editor has the staged text now. */
export function unstageSql(tabId: string): void {
  stagedSql.delete(tabId)
}

/**
 * Tries again to keep the text of the query windows whose text did not fit, for when there may be
 * room again: another window was closed, say. `textOf` gives a window's text as the editor has it,
 * or undefined for one the editor has not shown. The user was told that the text did not fit, and
 * is not told again.
 */
export function keepUnkeptSql(textOf: (tabId: string) => string | undefined): void {
  for (const tabId of [...unkept.sql]) {
    const sql = textOf(tabId) ?? stagedSql.get(tabId)
    if (sql !== undefined) saveSql(tabId, sql, true)
  }
}

export function forgetSql(tabId: string): void {
  stagedSql.delete(tabId)
  unkept.sql.delete(tabId)
  localStorage.removeItem(sqlKey(tabId))
}

/**
 * Removes the kept text of query windows that are no longer there. A window
 * that is closed takes its text with it, but one that was lost another way (the
 * app was stopped as it opened, or the saved list of windows could not be read)
 * would leave its text behind for good, using up the space the others need.
 * For when the app starts, with the windows it started with.
 */
export function forgetStraySql(tabIds: string[]): void {
  const open = new Set(tabIds)
  const stray: string[] = []
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index)
    if (!key?.startsWith(SQL_PREFIX)) continue
    const tabId = key.slice(SQL_PREFIX.length)
    if (!open.has(tabId) && !stagedSql.has(tabId)) stray.push(key)
  }
  for (const key of stray) localStorage.removeItem(key)
}

const CLOSED_KEY = 'queryworkshop.closed'
/** The most text of closed queries that is kept for the next launch, in characters: a fifth of what storage has room for. */
export const MOST_CLOSED_CHARACTERS = 1_000_000

/** Puts the closed queries in storage, or as many of the last of them as there is room for. */
function storeClosed(closed: ClosedQuery[]): void {
  for (let from = 0; from < closed.length; from++) {
    try {
      localStorage.setItem(CLOSED_KEY, JSON.stringify(closed.slice(from)))
      sqlStorage.onStored?.()
      return
    } catch {
      // Without the oldest of them, then.
    }
  }
  localStorage.removeItem(CLOSED_KEY)
  sqlStorage.onStored?.()
}

/**
 * Keeps the closed queries for Reopen Closed Query at the next launch. Only those without a file: the text of the others
 * is in theirs. Of those the last ones, as far as `MOST_CLOSED_CHARACTERS` goes, and one that is too long by itself is
 * left out.
 */
export function keepClosed(closed: ClosedQuery[]): void {
  let characters = 0
  const kept = closed.toReversed().filter(({ path, sql }) => {
    if (path !== undefined || characters + sql.length > MOST_CLOSED_CHARACTERS) return false
    characters += sql.length
    return true
  })
  storeClosed(kept.toReversed().map((query) => ({ ...query, databaseFile: keptDatabaseFile(query.databaseFile) })))
}

/** The closed queries that the last session left, the one closed last at the end. */
export function loadClosed(): ClosedQuery[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(CLOSED_KEY) ?? '[]')
    if (!Array.isArray(saved)) return []
    return saved.flatMap((entry: Partial<Record<keyof ClosedQuery, unknown>> | null): ClosedQuery[] => {
      const { title, previewOf, database, databaseFile, dirty, sql, at, view } = entry ?? {}
      if (typeof title !== 'string' || typeof sql !== 'string' || typeof database !== 'string') return []
      return [
        {
          title,
          previewOf: typeof previewOf === 'string' ? previewOf : undefined,
          database,
          databaseFile: typeof databaseFile === 'string' || databaseFile === null ? databaseFile : undefined,
          dirty: dirty === true,
          sql,
          ...(Number.isInteger(at) ? { at: at as number } : {}),
          ...(typeof view === 'object' && view !== null ? { view } : {})
        }
      ]
    })
  } catch {
    return []
  }
}

const DATABASES_KEY = 'queryworkshop.databases'

/** The database files that were attached when the app was last used. */
export function loadDatabases(): SavedDatabase[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(DATABASES_KEY) ?? '[]')
    if (!Array.isArray(saved)) return []
    return saved.filter(
      (entry): entry is SavedDatabase =>
        typeof entry?.name === 'string' && typeof entry?.path === 'string' && typeof entry?.readOnly === 'boolean'
    )
  } catch {
    return []
  }
}

/** Takes a database file off the remembered list right away, whatever state the engine is in. */
export function forgetSavedDatabase(path: string): void {
  const kept = loadDatabases().filter((entry) => !samePath(entry.path, path))
  keep(DATABASES_KEY, JSON.stringify(kept))
}

/**
 * Remembers the open database files. One that could not be opened stays on
 * the list, so a drive that was unplugged once does not make the app forget it.
 * A database a script attached by address is not remembered: it cannot be
 * opened again as a file, and would be reported as missing at every launch.
 * Nor is one attached as another kind of database, or with a key or other
 * options: it would fail to open at every launch. That holds for one that was
 * remembered before, too, once it is open and known to be such a database.
 */
export function saveDatabases(catalog: CatalogDatabase[], unavailable: UnavailableDatabase[]): void {
  const files: SavedDatabase[] = catalog.flatMap(({ name, path, readOnly, reopenable }) =>
    path === null || !isLocalPath(path) || reopenable === false ? [] : [{ name, path, readOnly }]
  )
  for (const { name, path, readOnly } of notAttached(unavailable, catalog)) files.push({ name, path, readOnly })
  keep(DATABASES_KEY, JSON.stringify(files))
}

/**
 * What is kept of the file of a query window's database. Only the full path of a file on this
 * computer or its network: what another kind of database reports as its path can be what it was
 * connected with, a password included, which must not be left in the browser's storage.
 */
function keptDatabaseFile(file: string | null | undefined): string | null | undefined {
  return typeof file === 'string' && !/^([a-z]:)?[\\/]/i.test(file) ? undefined : file
}

/**
 * The file of a query window's database as the last session left it. A version that did not keep it
 * remembered the open databases by name, and the one of that name is the window's; where two have
 * the name it is not known which.
 */
function savedDatabaseFile(saved: unknown, database: string, remembered: SavedDatabase[]): string | null | undefined {
  if (saved === null || typeof saved === 'string') return saved
  const named = remembered.filter(({ name }) => sameName(name, database))
  return named.length === 1 ? named[0].path : undefined
}

export function saveTabs(state: AppState): void {
  const saved = {
    tabs: state.tabs.map(({ id, title, previewOf, database, databaseFile, file, dirty }) => ({
      id,
      title,
      previewOf,
      database,
      databaseFile: keptDatabaseFile(databaseFile),
      file: keptFile(id, file),
      dirty
    })),
    activeId: state.activeId,
    nextNumber: state.nextNumber
  }
  unkept.tabs = !keep(TABS_KEY, JSON.stringify(saved))
}

/** The query windows whose file is being written to now, and the path each is being written to. */
const savesUnderWay = new Map<string, string>()

/**
 * The file a query window kept from the last session is on, if the window is to show the file
 * as it is now when another program has changed it: only one without changes of its own, and not
 * one whose file a failed save of this app's left incomplete. That file is not another program's
 * change, and the window has the only whole copy of the text.
 */
export function refreshableFile(tab: QueryTab | undefined): TabFile | null {
  // Nor one whose file is being written to now, which may hold only part of the text until that is over.
  return tab && !tab.dirty && !tab.file?.incomplete && !savesUnderWay.has(tab.id) ? tab.file : null
}

/**
 * Notes that a query window's file is about to be written to, and keeps that for the next launch
 * now, before the write is asked for: the main process sends it to disk before it writes, as the
 * browser would otherwise do so only some time later. The file is written over in place, so if the
 * app is stopped part-way it may hold only part of the text. The next launch then takes the window
 * as one whose file a failed save left incomplete: it keeps its text rather than showing the file,
 * and asks before the next save writes over the file.
 */
export function startSave(state: AppState, tabId: string, path: string): void {
  savesUnderWay.set(tabId, path)
  saveTabs(state)
}

/**
 * Notes that a save is over, and keeps the list of query windows without the note. `file` is the
 * window's file as the save left it, when the state does not have that yet: kept without it, a
 * save that left the file incomplete would not be known as one if the app stopped just then.
 */
export function endSave(state: AppState, tabId: string, file?: TabFile): void {
  if (!savesUnderWay.delete(tabId)) return
  saveTabs(file ? updateTab(state, tabId, (tab) => ({ ...tab, file })) : state)
}

/**
 * The query window that has the file at `path`, or is about to: one whose text is being written to
 * it now, by a first save or a Save As, is not on it until that is over. On a slow drive that takes
 * seconds, in which another window must not be put on the same file.
 */
export function tabOnFile(tabs: QueryTab[], path: string): QueryTab | undefined {
  return tabs.find((tab) => {
    const writing = savesUnderWay.get(tab.id)
    return (tab.file !== null && samePath(tab.file.path, path)) || (writing !== undefined && samePath(writing, path))
  })
}

/** The file record a query window is kept with: noted when a save of it is under way. */
function keptFile(tabId: string, file: TabFile | null): (TabFile & { saving?: true }) | null {
  const path = savesUnderWay.get(tabId)
  // A Save As to another file leaves the window's own file as it was.
  return file && path !== undefined && samePath(file.path, path) ? { ...file, saving: true } : file
}

const ENCODINGS: readonly string[] = ['utf8', 'utf8bom', 'utf16le', 'utf16be']

function savedFile(saved: unknown): TabFile | null {
  const file = saved as (Partial<TabFile> & { saving?: unknown }) | null
  if (typeof file?.path !== 'string' || typeof file.encoding !== 'string' || !ENCODINGS.includes(file.encoding)) return null
  const stamp = file.stamp as Partial<FileStamp> | null | undefined
  const known = typeof stamp?.mtimeMs === 'number' && typeof stamp.size === 'number'
  return {
    path: file.path,
    encoding: file.encoding,
    ...(known ? { stamp: { mtimeMs: stamp.mtimeMs!, size: stamp.size! } } : {}),
    ...(file.cr === true ? { cr: true } : {}),
    // A save the app was stopped in the middle of may have left the file holding part of the text.
    // The stamp kept is the one from before that save, so the next save asks before it writes over
    // the file as the stopped one left it, and says why it may differ.
    ...(file.incomplete === true || file.saving === true ? { incomplete: true } : {}),
    ...((file.incomplete === true && file.unfinished === true) || file.saving === true ? { unfinished: true } : {}),
    ...(file.gone === true ? { gone: true } : {}),
    ...(file.emptied === true ? { emptied: true } : {})
  }
}

export function initialState(): AppState {
  const base: Omit<AppState, 'tabs' | 'activeId' | 'nextNumber'> = {
    notice: null,
    tabMovesFocus: false,
    resultsVisible: true,
    engine: { state: 'connecting', version: '', database: '' },
    catalog: [],
    namedCatalog: [],
    catalogProblem: null,
    vocabulary: { keywords: [], functions: [], types: [], help: [], settings: [], pragmas: [] },
    unavailable: [],
    transactionsKnown: false
  }
  try {
    const saved = JSON.parse(localStorage.getItem(TABS_KEY) ?? 'null') as {
      tabs?: { id: string; title: string; previewOf?: unknown; database?: unknown; databaseFile?: unknown; file?: unknown; dirty?: unknown }[]
      activeId?: string
      nextNumber?: number
    } | null
    const remembered = loadDatabases()
    const tabs = (saved?.tabs ?? [])
      .filter((tab) => typeof tab?.id === 'string' && typeof tab?.title === 'string')
      .map((tab) => {
        const file = savedFile(tab.file)
        const database = typeof tab.database === 'string' ? tab.database : DEFAULT_DATABASE
        return {
          ...blankTab(tab.id, 0, database, savedDatabaseFile(tab.databaseFile, database, remembered)),
          title: tab.title,
          previewOf: typeof tab.previewOf === 'string' ? tab.previewOf : undefined,
          file,
          // A window whose file may be incomplete, or is gone or emptied, has changes until a save succeeds.
          dirty: tab.dirty === true || file?.incomplete === true || file?.gone === true || file?.emptied === true
        }
      })
      // A window on a file whose text was not kept would come back empty, and a save would empty the file.
      .filter((tab) => tab.file === null || hasSavedSql(tab.id))
    if (tabs.length > 0) {
      const activeId = tabs.some((tab) => tab.id === saved?.activeId) ? saved!.activeId! : tabs[0].id
      const nextNumber = Number.isInteger(saved?.nextNumber) ? saved!.nextNumber! : tabs.length + 1
      return { ...base, tabs, activeId, nextNumber }
    }
  } catch {
    // Unreadable saved state: start fresh.
  }
  const first = blankTab(crypto.randomUUID(), 1)
  return { ...base, tabs: [first], activeId: first.id, nextNumber: 2 }
}
