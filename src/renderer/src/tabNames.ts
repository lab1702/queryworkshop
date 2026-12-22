/** What tells the query windows apart in the tab strip and in the list of all of them. */
import { fileName } from '../../shared/files'
import { isBlank, lineCommentEnd, trimBlanks } from '../../shared/tokens'
import type { QueryTab } from './state/model'

/** The last `count` folders of a path to a folder, as they are written in it. */
function lastFolders(folder: string, count: number): string {
  let at = folder.length
  for (let each = 0; each < count && at > 0; each++) at = Math.max(folder.lastIndexOf('/', at - 1), folder.lastIndexOf('\\', at - 1))
  return folder.slice(at + 1)
}

/**
 * The folder to say after the name of each query window that has the name of another, by its id: the last folder of its
 * file, and as many of those before it as it takes to tell it from the others. A window that shows a data file goes by
 * that file. One that has neither has no folder.
 */
export function tellingFolders(tabs: Pick<QueryTab, 'id' | 'title' | 'file' | 'previewOf'>[]): Map<string, string> {
  const named = new Map<string, (typeof tabs)[number][]>()
  for (const tab of tabs) named.set(tab.title, [...(named.get(tab.title) ?? []), tab])
  const found = new Map<string, string>()
  for (const alike of named.values()) {
    if (alike.length === 1) continue
    const folders = alike.flatMap(({ id, file, previewOf }) => {
      const path = file?.path ?? previewOf
      return path === undefined ? [] : [{ id, folder: path.slice(0, -fileName(path).length).replace(/[\\/]$/, '') }]
    })
    for (const { id, folder } of folders) {
      let count = 1
      const shared = (): boolean =>
        folders.some((other) => other.folder !== folder && lastFolders(other.folder, count) === lastFolders(folder, count))
      while (shared() && lastFolders(folder, count) !== folder) count++
      // At the top of a drive or of everything there is no folder but that.
      found.set(id, lastFolders(folder, count) || '/')
    }
  }
  return found
}

/** The name each query window is shown by, by its id: with that folder where another has the same. */
export function shownNames(tabs: Parameters<typeof tellingFolders>[0]): Map<string, string> {
  const folders = tellingFolders(tabs)
  return new Map(tabs.map(({ id, title }) => [id, title + (folders.has(id) ? ` (${folders.get(id)})` : '')]))
}

/** No more of a line than this is of use in a list, and one can be as long as a whole script. */
const MOST_CHARACTERS = 200

/** The first line of a script that is not blank and no comment, or the first comment when it has nothing else. */
export function firstSqlLine(sql: string): string {
  const lineAt = (from: number): string => trimBlanks(sql.slice(from, Math.min(lineCommentEnd(sql, from), from + MOST_CHARACTERS)))
  let comment: string | undefined
  for (let at = 0; at < sql.length; ) {
    if (isBlank(sql[at])) at++
    else if (sql.startsWith('--', at)) {
      comment ??= lineAt(at)
      at = lineCommentEnd(sql, at)
    } else if (sql.startsWith('/*', at)) {
      comment ??= lineAt(at)
      // One can be inside another.
      let depth = 1
      for (at += 2; at < sql.length && depth > 0; ) {
        const step = sql.startsWith('/*', at) ? 1 : sql.startsWith('*/', at) ? -1 : 0
        depth += step
        at += step === 0 ? 1 : 2
      }
    } else return lineAt(at)
  }
  return comment ?? ''
}
