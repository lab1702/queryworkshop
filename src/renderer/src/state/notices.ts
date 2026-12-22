import { fileName, otherWayToRead, paddedStatement, whyNotRead } from '../../../shared/files'
import type { LostTrigger } from '../../../shared/protocol'
import type { FormatOutcome } from '../components/Editor'
import { reasonOf } from '../problems'
import type { Notice, UnavailableDatabase } from './model'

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
 * it is said how many there are, and for longer than a moment. One that was in memory does not come back.
 */
export function detachedNotice(name: string, left: number, inMemory = false): Notice {
  const text = `Detached "${name}".${inMemory ? '' : ' Its file is released.'}`
  if (left === 0) return { text, error: false }
  const windows = left === 1 ? '1 query window is still in it and runs' : `${left} query windows are still in it and run`
  return { text: `${text} ${windows} nothing until you ${inMemory ? '' : 'open it again or '}pick another database there.`, error: false, stays: true }
}

/** No more names than this are in one line of the status bar. */
const MOST_NAMES = 3

/** Names as a part of a sentence, with how many more there are where they are many. */
function listed(names: string[]): string {
  const shown = names.length > MOST_NAMES ? [...names.slice(0, MOST_NAMES - 1), `${names.length - MOST_NAMES + 1} others`] : names
  return shown.length === 1 ? shown[0] : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`
}

/** What is said as the app starts of the database files of the last session that could not be opened again. */
export function notReopenedNotice(failed: UnavailableDatabase[]): Notice {
  const reasons = failed.map(({ error, path }) => reasonOf(error, path))
  const all = `Could not reopen ${listed(failed.map(({ name }) => `"${name}"`))}`
  // One reason for all is said of all, and else that of the first, as the bar has room for no more.
  const same = reasons.every((reason) => reason === reasons[0])
  return {
    text: same ? `${all}: ${reasons[0]}` : `${all}. "${failed[0].name}": ${reasons[0]}`,
    detail: failed.map((entry) => `${entry.name} (${entry.path})\n${entry.error}`).join('\n\n'),
    error: true
  }
}

/** What Refresh says, with the query windows `open`, whose transactions have changes that nothing else sees yet. */
export function refreshedNotice(open: string[]): Notice {
  const text = 'Object Explorer refreshed.'
  if (open.length === 0) return { text, error: false }
  return { text: `${text} What ${listed(open)} ${open.length === 1 ? 'has' : 'have'} not committed is not shown.`, error: false, stays: true }
}

/**
 * What is said once the in-memory database `name` has been copied to the new file `path`: where the query windows are
 * now, `left` of them still in memory, and what `open`, those with an open transaction, had not committed. It `stays`
 * where it does not cover what the window in front is busy with. `lost` are the triggers that are not in the file, or why
 * none could be made there: memory goes with the app, so that is a problem.
 */
export function savedMemoryNotice(
  { name, path, left, open, lost = [] }: { name: string; path: string; left: number; open: string[]; lost?: LostTrigger[] | string },
  stays: boolean
): Notice {
  const others = left === 0 ? '' : `; ${left === 1 ? '1 other is' : `${left} others are`} still in ${name}`
  const missing = open.length === 0 ? '' : ' What an open transaction had not committed is not in it.'
  if (lost.length > 0) {
    const triggers = typeof lost === 'string' ? [] : lost.map((trigger) => `${trigger.name} on ${trigger.table}`)
    const which = triggers.length === 0 ? 'its triggers' : `the trigger${triggers.length === 1 ? '' : 's'} ${listed(triggers)}`
    const why = typeof lost === 'string' ? [lost] : lost.map((trigger, index) => `Trigger ${triggers[index]}: ${trigger.why}`)
    return {
      text: `Saved ${name} to "${fileName(path)}", but not ${which}. The new query window is in the file${others}.${missing}`,
      detail: [path, ...open, ...why].join('\n'),
      error: true
    }
  }
  return {
    text: `Saved ${name} to "${fileName(path)}". The new query window is in the file${others}.${missing}`,
    detail: [path, ...open].join('\n'),
    error: false,
    ...(stays ? { stays } : {})
  }
}

/**
 * What is said of dropped or chosen files of kinds Query Workshop does not open, with a query to try for those that
 * DuckDB may be able to read.
 */
export function unknownFilesNotice(paths: string[]): Notice {
  const files = paths.map((path) => ({ path, why: whyNotRead(path), query: otherWayToRead(path) }))
  const queries = files.flatMap(({ query }) => query ?? [])
  const opens = 'Query Workshop opens SQL, CSV, TSV, TXT, JSON, Parquet and DuckDB database files.'
  const said = files.map(({ path, why, query }) => `${path}\n${query === null ? why : `Try in a query window: ${query}`}`)
  return {
    text: files.length === 1 ? `Cannot open "${fileName(paths[0])}": ${files[0].why ?? opens}` : `Cannot open ${files.length} of the files: ${opens}`,
    detail: said.join('\n\n'),
    ...(queries.length > 0 ? { query: queries.join('\n\n') } : {}),
    error: true
  }
}

/** A CSV file whose preview does not show it as it is, as its rows do not all have the same number of values. */
export interface Misread {
  path: string
  /** How many rows at its start were left out, or 0 for one that has one column for all that is in a line. */
  skipped: number
}

/** What was made of files that were misread, as the start of a sentence. */
function howMisread(files: Misread[]): string {
  const [{ path, skipped }] = files
  const name = `"${fileName(path)}"`
  if (files.length === 1) {
    if (skipped === 0) return `${name} was read as one column`
    return skipped === 1 ? `The first row of ${name} was left out` : `The first ${skipped.toLocaleString('en-US')} rows of ${name} were left out`
  }
  const some = `${files.length} of the files`
  if (files.every((file) => file.skipped === 0)) return `${some} were read as one column each`
  if (files.every((file) => file.skipped > 0)) return `The first rows of ${some} were left out`
  return `${some} were read as one column or without their first rows`
}

/**
 * What is said of the CSV files whose preview has one column for all that is in a line, as `oneColumnOnly` tells, or has
 * not the rows at their start. No problem, as DuckDB did read them, but it stays: nobody would look for why in what a run
 * that succeeded says. Rows left out can be a title after all, so it is not said that they should be there.
 */
export function misreadNotice(files: Misread[]): Notice {
  const unsplit = files.filter(({ skipped }) => skipped === 0)
  const cut = files.filter(({ skipped }) => skipped > 0)
  const listed = (some: Misread[]): string => some.map(({ path }) => path).join('\n')
  const query = files.map(({ path }) => paddedStatement(path)).join('\n\n')
  const why = [
    ...(unsplit.length === 0
      ? []
      : [
          `${listed(unsplit)}\n\nSome rows have more values than others, so DuckDB did not split them. ` +
            'With null_padding = true in read_csv, it does, and fills the short ones with NULL. ' +
            'With ignore_errors = true instead, it leaves out those that do not fit.'
        ]),
    ...(cut.length === 0
      ? []
      : [
          `${listed(cut)}\n\nDuckDB begins at the row from which on all have the same number of values, and leaves out those ` +
            'before it, which is right where they are a title. With null_padding = true in read_csv, it reads them too, ' +
            'and fills the short ones with NULL.'
        ])
  ]
  return {
    text: `${howMisread(files)}: ${files.length === 1 ? 'its' : 'their'} rows differ in length.`,
    detail: `${why.join('\n\n')}\n\nTry in a query window:\n${query}`,
    query,
    error: false,
    stays: true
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
  const queries = shown.flatMap(({ query }) => query ?? [])
  return {
    text: `${shown[0].text} (and ${shown.length - 1} more)`,
    detail,
    ...(queries.length > 0 ? { query: queries.join('\n\n') } : {}),
    error: true
  }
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
