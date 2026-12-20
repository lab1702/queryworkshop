/** The files File > Open Recent lists: scripts and database files, most recent first. */
import { MAX_RECENT_FILES, fileKind, withRecent } from '../../shared/files'
import { samePath } from './state'

export interface RecentFile {
  path: string
  /** What it was opened as. The name alone does not say: a database may be called anything. */
  kind: 'sql' | 'database'
  /** Set for a database that was open read-only, so that Open Recent does not open it for writing. */
  readOnly?: boolean
}

const RECENT_KEY = 'querywright.recent'

export function recentFiles(): RecentFile[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    if (!Array.isArray(saved)) return []
    return saved
      .filter(
        (entry): entry is RecentFile =>
          typeof entry?.path === 'string' && (entry.kind === 'sql' || entry.kind === 'database')
      )
      .map(({ path, kind, readOnly }) => (kind === 'database' && readOnly === true ? { path, kind, readOnly } : { path, kind }))
      .slice(0, MAX_RECENT_FILES)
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
  window.querywright.setRecentFiles(list.map((entry) => entry.path))
}

/** Shows the saved list in the menu. For when the app starts. */
export function publishRecent(): void {
  window.querywright.setRecentFiles(recentFiles().map((entry) => entry.path))
}

/** Puts a file that was just opened or saved at the top of the list. `readOnly` is for a database: how it is open. */
export function noteRecent(path: string, kind: RecentFile['kind'], readOnly = false): void {
  const list = recentFiles()
  const file: RecentFile = kind === 'database' && readOnly ? { path, kind, readOnly } : { path, kind }
  if (list[0]?.path === path && list[0].kind === kind && (list[0].readOnly === true) === (file.readOnly === true)) return
  store(withRecent(list, file, samePath))
}

/** What a listed file is. Falls back on its name for a path that is not on the list. */
export function recentKind(path: string): RecentFile['kind'] | null {
  const listed = recentFiles().find((entry) => samePath(entry.path, path))
  if (listed) return listed.kind
  const kind = fileKind(path)
  return kind === 'sql' || kind === 'database' ? kind : null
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
