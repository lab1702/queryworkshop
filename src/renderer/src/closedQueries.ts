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
  /** The place it had among the query windows, from 0. */
  at?: number
  /** Where the cursor and the view were in its text, as the editor has it; none for one that had never been shown. */
  view?: object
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
 * The query windows closed last, for Reopen Closed Query. `start` are those the last launch left, and `changed` is told
 * of all of them each time, to keep them for the next. So
 * that large scripts do not pile up, there are no more than `most`, nor more than `mostCharacters` of
 * text. What has to go is the oldest that has a file, and only then the oldest that has none; the
 * one closed last is always kept. So are all that are closed in one go, however many: for the user they are one
 * thing done, and one that was dropped would be lost without a word. There is room for that many more from there on,
 * or the windows closed next would take their place. A file is on the list once, however often it was closed.
 */
export function closedQueries({ start = [], changed = () => {}, most = 20, mostCharacters = 50_000_000 }: {
  start?: ClosedQuery[]
  changed?(kept: ClosedQuery[]): void
  most?: number
  mostCharacters?: number
} = {}): ClosedQueries {
  let kept = [...start]
  // Those that were closed together in the last session are more than `most`, and go one by one as others are closed.
  let room = { most: Math.max(most, start.length), characters: mostCharacters }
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
      changed(kept)
    },
    take: () => {
      const last = kept.pop()
      if (last) changed(kept)
      return last
    }
  }
}
