import { samePath } from './state/paths'
import type { QueryTab, TabFile } from './state/model'

/**
 * A query window that was closed. One that was on a file is opened again from it (`path`), and with
 * the text it had only when the file is gone or has been emptied; any other with its text, which nothing else has once it is closed.
 */
export type ClosedQuery = Pick<QueryTab, 'title' | 'previewOf' | 'database' | 'databaseFile' | 'dirty'> & {
  sql: string
  path?: string
  /** What the window knew of the file at `path`. */
  file?: TabFile
}

export interface ClosedQueries {
  /**
   * Keeps a query window that is being closed. `together` is how many have been closed in one go so far, this one
   * among them, as with Close All: all of those are kept.
   */
  add(query: ClosedQuery, together?: number): void
  /** Takes out the one closed last, or undefined when none is left. */
  take(): ClosedQuery | undefined
}

/**
 * The query windows closed last, for Reopen Closed Query. Kept in memory only: they are for a window closed
 * by mistake, and in the browser's storage they would take the room the open windows' text needs. So
 * that large scripts do not pile up, there are no more than `most`, nor more than `mostCharacters` of
 * text. What has to go is the oldest that has a file, and only then the oldest that has none; the
 * one closed last is always kept. So are all that are closed in one go, however many: for the user they are one
 * thing done, and one that was dropped would be lost without a word. There is room for that many more from there on,
 * or the windows closed next would take their place. A file is on the list once, however often it was closed.
 */
export function closedQueries(most = 20, mostCharacters = 50_000_000): ClosedQueries {
  let kept: ClosedQuery[] = []
  let room = { most, characters: mostCharacters }
  return {
    add(query, together = 1) {
      const { path } = query
      if (path !== undefined) kept = kept.filter((each) => each.path === undefined || !samePath(each.path, path))
      kept.push(query)
      let characters = kept.reduce((sum, each) => sum + each.sql.length, 0)
      if (together > 1) {
        const sizes = kept.slice(-together).reduce((sum, each) => sum + each.sql.length, 0)
        room = { most: Math.max(room.most, most + together), characters: Math.max(room.characters, mostCharacters + sizes) }
      }
      while (kept.length > 1 && (kept.length > room.most || characters > room.characters)) {
        const onFile = kept.findIndex((each, index) => each.path !== undefined && index < kept.length - 1)
        const [gone] = kept.splice(Math.max(onFile, 0), 1)
        characters -= gone.sql.length
      }
    },
    take: () => kept.pop()
  }
}
