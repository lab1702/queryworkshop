import type { Notice } from './model'

/** What is said when a query window's text did not fit in the space kept between sessions. */
export const STORAGE_FULL: Notice = {
  text: 'There is too much query text to keep between sessions. Save your queries to files before closing Query Workshop.',
  detail:
    'Query Workshop keeps the text of every query window so that it is there again the next time you start it. ' +
    'The space for that is used up, so a window whose text did not fit will not come back with its unsaved changes.',
  error: true
}

/**
 * What is said in place of an estimated plan where the query window is inside a transaction, which a statement that
 * cannot be planned would make DuckDB abort. `failed` says that it has been aborted already.
 */
export function noPlanNotice(failed = false): Notice {
  const start = `No plan: this query window has ${failed ? 'a failed' : 'an open'} transaction.`
  return failed
    ? { text: `${start} Run ROLLBACK first.`, error: true }
    : {
        text: `${start} Commit it or roll it back first.`,
        detail: 'A statement that cannot be planned would make DuckDB abort the transaction, and its changes would be lost.',
        error: true
      }
}

/** What is said once a format request is done: how it went, or the first thing that was in its way. */
export function formattedNotice({ changed, problems }: { changed: boolean; problems: string[] }): Notice {
  const [problem] = problems
  if (!problem) return { text: changed ? 'Formatted.' : 'Already formatted.', error: false }
  return {
    text: `${changed ? 'Partly formatted' : 'Not formatted'}: ${problem.split('\n')[0]}`,
    detail: problems.join('\n\n'),
    error: true
  }
}

/**
 * What to show of several notices that came of one request: the problems if
 * there are any, and otherwise the last thing said. More than one problem is
 * told as the first, with the rest in the detail.
 */
export function combinedNotice(notices: Notice[]): Notice | null {
  const problems = notices.filter((notice) => notice.error)
  const shown = problems.length > 0 ? problems : notices.slice(-1)
  if (shown.length <= 1) return shown[0] ?? null
  const detail = shown.map((notice) => notice.detail ?? notice.text).join('\n\n')
  return { text: `${shown[0].text} (and ${shown.length - 1} more)`, detail, error: true }
}

/**
 * Notices of files that are opened one after the other, each in its own turn.
 * Opening a query window clears what the status bar says, so what one file had
 * to say would be gone as soon as the next one opened: after every turn all
 * that was said since the first of them is shown again, as one notice. `begin`
 * is called when a file is asked for and `end` when it has been dealt with;
 * once none is waiting, the next file starts afresh.
 */
export function noticesInTurns(show: (notice: Notice) => void): { begin(): void; end(notice: Notice | null): void } {
  let waiting = 0
  let said: Notice[] = []
  return {
    begin: () => void waiting++,
    end: (notice) => {
      if (notice) said.push(notice)
      const shown = combinedNotice(said)
      if (shown) show(shown)
      if (--waiting === 0) said = []
    }
  }
}
