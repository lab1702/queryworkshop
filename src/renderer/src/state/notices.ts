import { fileName } from '../../../shared/files'
import type { FormatOutcome } from '../components/Editor'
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

/**
 * What is said once a format request is done: how it went, or the first thing that was in its way, by its line where
 * that is known. The detail goes on from there, and has the other problems whole.
 */
export function formattedNotice({ changed, problems, script, tabId }: FormatOutcome): Notice {
  const [problem] = problems
  if (!problem) return { text: changed ? 'Formatted.' : 'Already formatted.', error: false }
  const { text, place, where = '' } = problem
  const [first] = text.split('\n', 1)
  // The line says better which batch it is in, and that it is an error of the parser goes without saying.
  const said = place ? `line ${place.line}: ${first.replace(/^(?:Failed to extract statements: )?(?:Parser|Syntax) Error: /, '')}` : where + first
  const more = [text.slice(first.length).trim(), ...problems.slice(1).map((other) => (other.where ?? '') + other.text)]
  const detail = more.filter((part) => part !== '').join('\n\n')
  const places = problems.flatMap((each) => each.place ?? [])
  return {
    text: `${changed ? 'Partly formatted' : 'Not formatted'}: ${said}`,
    ...(detail === '' ? {} : { detail }),
    ...(script !== undefined && tabId !== undefined && places.length > 0 ? { places: { tabId, script, at: places } } : {}),
    error: true
  }
}

/**
 * What is said once a database is detached, with `left` query windows in it. They are likely not the one in front, so
 * it is said how many there are, and for longer than a moment.
 */
export function detachedNotice(name: string, left: number): Notice {
  const text = `Detached "${name}". Its file is released.`
  if (left === 0) return { text, error: false }
  const windows = left === 1 ? '1 query window is still in it and runs' : `${left} query windows are still in it and run`
  return { text: `${text} ${windows} nothing until you open it again or pick another database there.`, error: false, stays: true }
}

/**
 * What is said once the in-memory database `name` has been copied to the new file `path`: where the query windows are
 * now, `left` of them still in memory, and what `open`, those with an open transaction, had not committed. It `stays`
 * where it does not cover what the window in front is busy with.
 */
export function savedMemoryNotice({ name, path, left, open }: { name: string; path: string; left: number; open: string[] }, stays: boolean): Notice {
  const others = left === 0 ? '' : `; ${left === 1 ? '1 other is' : `${left} others are`} still in ${name}`
  const missing = open.length === 0 ? '' : ' What an open transaction had not committed is not in it.'
  return {
    text: `Saved ${name} to "${fileName(path)}". The new query window is in the file${others}.${missing}`,
    detail: [path, ...open].join('\n'),
    error: false,
    ...(stays ? { stays } : {})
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
