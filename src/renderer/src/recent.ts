/** The files File > Open Recent lists: scripts, data files and database files, most recent first. */
import { fileKind, isDataFile, mostRecent, withRecent } from '../../shared/files'
import { samePath } from './state/paths'

export interface RecentFile {
  path: string
  /** What it was opened as. The name alone does not say: a database may be called anything. */
  kind: 'sql' | 'database' | 'data'
  /** Set for a database that was open read-only, so that Open Recent does not open it for writing. */
  readOnly?: boolean
}

const RECENT_KEY = 'queryworkshop.recent'

export function recentFiles(): RecentFile[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    if (!Array.isArray(saved)) return []
    const known = saved
      .filter(
        (entry): entry is RecentFile =>
          typeof entry?.path === 'string' &&
          // A data file is read as its name says, so one whose name does not say it could not be shown.
          (entry.kind === 'sql' || entry.kind === 'database' || (entry.kind === 'data' && isDataFile(entry.path)))
      )
      // One picked in Open Database was once attached and listed as a database, which it is not.
      .map((entry): RecentFile => (entry.kind === 'database' && isDataFile(entry.path) ? { path: entry.path, kind: 'data' } : entry))
      .map(({ path, kind, readOnly }) => (kind === 'database' && readOnly === true ? { path, kind, readOnly } : { path, kind }))
    return mostRecent(known)
  } catch {
    return []
  }
}

function store(list: RecentFile[]): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list))
  } catch {
    // Not kept for the next launch; the menu is still right for this one.
  }
  window.queryWorkshop.setRecentFiles(list.map((entry) => entry.path))
}

/** Shows the saved list in the menu. For when the app starts. */
export function publishRecent(): void {
  window.queryWorkshop.setRecentFiles(recentFiles().map((entry) => entry.path))
}

/** Puts a file that was just opened or saved at the top of the list. `readOnly` is for a database: how it is open. */
export function noteRecent(path: string, kind: RecentFile['kind'], readOnly = false): void {
  const list = recentFiles()
  const file: RecentFile = kind === 'database' && readOnly ? { path, kind, readOnly } : { path, kind }
  if (list[0]?.path === path && list[0].kind === kind && (list[0].readOnly === true) === (file.readOnly === true)) return
  store(withRecent(list, file, samePath))
}

/**
 * Puts a database that was just opened at the top of the list, by `real`, the
 * path DuckDB knows its file by. That is the path it is noted under when it is
 * made read-only or read-write where it is open, so an entry under the path it
 * was `opened` by, a link or a short name of the same file, would keep saying
 * how it was open before. Such an entry is replaced by this one.
 */
export function noteDatabase(opened: string, real: string, readOnly: boolean): void {
  noteUnder(opened, readOnly ? { path: real, kind: 'database', readOnly } : { path: real, kind: 'database' })
}

/**
 * Puts a script that was just opened at the top of the list, by `real`, the
 * path the main process read it by. An entry under the path it was `opened`
 * by, a link, a mapped drive or a short name of the same file, is replaced:
 * one file would otherwise take two places on the list.
 */
export function noteScript(opened: string, real: string): void {
  noteUnder(opened, { path: real, kind: 'sql' })
}

function noteUnder(opened: string, file: RecentFile): void {
  if (samePath(opened, file.path)) return noteRecent(file.path, file.kind, file.readOnly === true)
  store(withRecent(recentFiles().filter((entry) => !samePath(entry.path, opened)), file, samePath))
}

/** What a listed file is. Falls back on its name for a path that is not on the list. */
export function recentKind(path: string): RecentFile['kind'] | null {
  const listed = recentFiles().find((entry) => samePath(entry.path, path))
  if (listed) return listed.kind
  const kind = fileKind(path)
  return kind === null || kind === 'sql' || kind === 'database' ? kind : 'data'
}

/** True for a listed database that was open read-only the last time it was opened. */
export function recentReadOnly(path: string): boolean {
  return recentFiles().some((entry) => samePath(entry.path, path) && entry.readOnly === true)
}

export function forgetRecent(path: string): void {
  store(recentFiles().filter((entry) => !samePath(entry.path, path)))
}

export function clearRecent(): void {
  store([])
}
