import { samePath } from './state/paths'
import type { QueryTab } from './state/model'

/**
 * A query window that was closed. One that was on a file is opened again from it (`path`), and with
 * the text it had only when the file is gone; any other with its text, which nothing else has once it is closed.
 */
export type ClosedQuery = Pick<QueryTab, 'title' | 'database' | 'databaseFile' | 'dirty'> & { sql: string; path?: string }

export interface ClosedQueries {
  /** Keeps a query window that is being closed. */
  add(query: ClosedQuery): void
  /** Takes out the one closed last, or undefined when none is left. */
  take(): ClosedQuery | undefined
}

/**
 * The query windows closed last, for Reopen Closed Query. Kept in memory only: they are for a window closed
 * by mistake, and in the browser's storage they would take the room the open windows' text needs. So
 * that large scripts do not pile up, there are no more than `most`, nor more than `mostCharacters` of
 * text. What has to go is the oldest that has a file, and only then the oldest that has none; the
 * one closed last is always kept. A file is on the list once, however often it was closed.
 */
export function closedQueries(most = 20, mostCharacters = 50_000_000): ClosedQueries {
  let kept: ClosedQuery[] = []
  return {
    add(query) {
      const { path } = query
      if (path !== undefined) kept = kept.filter((each) => each.path === undefined || !samePath(each.path, path))
      kept.push(query)
      let characters = kept.reduce((sum, each) => sum + each.sql.length, 0)
      while (kept.length > 1 && (kept.length > most || characters > mostCharacters)) {
        const onFile = kept.findIndex((each, index) => each.path !== undefined && index < kept.length - 1)
        const [gone] = kept.splice(Math.max(onFile, 0), 1)
        characters -= gone.sql.length
      }
    },
    take: () => kept.pop()
  }
}
