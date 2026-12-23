import { fileName, namedInFolder, otherWayToRead, previewScript, whyNotRead } from '../../../shared/files'
import type { PreviewOptions } from '../../../shared/files'
import { NO_EXCEL } from '../../../shared/hints'
import type { FileReading, LostTrigger } from '../../../shared/protocol'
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

/** What is said when text could not be put on the clipboard. */
export const notCopiedNotice = (why: string): Notice => ({
  text: `Nothing was copied: ${why}. The clipboard is as it was. Try again.`,
  error: true,
  notCopied: true
})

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
 * What is said once Save All is done: of `changed` query windows on a file, the `saved` files, and what each of the
 * others had to say for itself, which one that was called off does not. Null when all were called off.
 */
export function savedAllNotice(changed: number, saved: string[], others: Notice[]): Notice | null {
  if (changed === 0) return { text: 'No file has unsaved changes.', error: false }
  if (saved.length === 0 && others.length <= 1) return others[0] ?? null
  if (saved.length === changed) {
    return changed === 1
      ? { text: `Saved ${namedInFolder(saved[0])}.`, error: false }
      : { text: `Saved ${changed} files.`, detail: saved.join('\n'), error: false }
  }
  return {
    text: [`Saved ${saved.length} of ${changed} files.`, ...others.slice(0, 1).map(({ text }) => text)].join(' '),
    detail: [...(saved.length > 0 ? [`Saved:\n${saved.join('\n')}`] : []), ...others.map(({ text, detail }) => detail ?? text)].join('\n\n'),
    error: others.some(({ error }) => error),
    stays: true
  }
}

/**
 * What is said of dropped or chosen files of kinds Query Workshop does not open, with a query to try for those that
 * DuckDB may be able to read.
 */
export function unknownFilesNotice(paths: string[]): Notice {
  const files = paths.map((path) => ({ path, why: whyNotRead(path), query: otherWayToRead(path) }))
  const queries = files.flatMap(({ query }) => query ?? [])
  const opens = 'Query Workshop opens SQL, CSV, TSV, TXT, JSON, Parquet, Excel (.xlsx) and DuckDB database files.'
  const said = files.map(({ path, why, query }) => `${path}\n${query === null ? why : `Try in a query window: ${query}`}`)
  return {
    text: files.length === 1 ? `Cannot open "${fileName(paths[0])}": ${files[0].why ?? opens}` : `Cannot open ${files.length} of the files: ${opens}`,
    detail: said.join('\n\n'),
    ...(queries.length > 0 ? { query: queries.join('\n\n') } : {}),
    error: true
  }
}

/** A data file whose preview does not show it as it is, or that has none, or that there is something to know of. */
export interface Misread {
  path: string
  /**
   * What was made of it: `unsplit`, one column for all that is in a line; `cut`, the rows at its start left out, as many
   * as `skipped` says; `failed`, an error; `noExcel`, an error for want of what DuckDB reads workbooks with; `blank`,
   * nothing, as there is nothing in it; `partly`, all but what `lacks` says. `waiting` is one that was not come to, as a
   * file before it failed. One that is `shown` is as it is: only its window has more to say, or another CREATE TABLE.
   */
  how: 'unsplit' | 'cut' | 'failed' | 'noExcel' | 'blank' | 'partly' | 'waiting' | 'shown'
  skipped?: number
  lacks?: string
  /** How it can be read, where that is known. */
  reading?: FileReading | null
  /** How all of it is kept as a table, where its preview needs nothing. */
  keeping?: FileReading
  /** What there is to know of it as it is read without any options, each a line of a comment. */
  notes?: string[]
}

/** What stands in the way of reading a file, by the options that do away with it, as the end of a sentence. */
function whyFailed(options: string[]): string {
  const has = (...names: string[]): boolean => options.some((option) => names.includes(option.split(' ', 1)[0]))
  const why = [
    ...(has('encoding') ? ['it is not in UTF-8'] : []),
    ...(has('null_padding') ? ['its rows differ in length'] : []),
    ...(has('new_line') ? ['it has line breaks of two kinds'] : []),
    ...(has('sample_size', 'empty_as_varchar', 'all_varchar') ? ['a column has values of more than one type'] : [])
  ]
  return why.join(' and ') || 'it needs an option'
}

/** What was made of files whose rows differ in length, as the start of a sentence. */
function howMisread(files: Misread[]): string {
  const [{ path, how, skipped = 0 }] = files
  const name = `"${fileName(path)}"`
  if (files.length === 1) {
    if (how === 'unsplit') return `${name} was read as one column`
    return skipped === 1 ? `The first row of ${name} was left out` : `The first ${skipped.toLocaleString('en-US')} rows of ${name} were left out`
  }
  const some = `${files.length} of the files`
  if (files.every((file) => file.how === 'unsplit')) return `${some} were read as one column each`
  if (files.every((file) => file.how === 'cut')) return `The first rows of ${some} were left out`
  return `${some} were read as one column or without their first rows`
}

/** What each option does that a file is offered to be read with, for those who read all of what is said. */
const WHAT_OPTIONS_DO: [name: RegExp, does: string][] = [
  [
    /^encoding = 'windows-1252'/,
    "The file is in the encoding of Windows, as many from Excel are: encoding = 'windows-1252' in read_csv reads it. DuckDB downloads an extension for that the first time."
  ],
  [/^encoding = 'utf-16'/, "The file is in UTF-16, as what Windows calls Unicode text is: encoding = 'utf-16' in read_csv reads it."],
  [/^encoding/, 'The file is not in UTF-8, as many from Excel and other Windows programs are not: the encoding in read_csv says what it is in.'],
  [/^new_line/, 'A name of a column has a line break of another kind than those at the ends of the rows, as in files from Excel: new_line in read_csv says how the rows end.'],
  [/^skip/, 'The skip in read_csv leaves out the title above the names of the columns.'],
  [/^delim/, 'The delim in read_csv says what is between the values of a row.'],
  [/^names/, 'The names in read_csv make room for the longest rows, as DuckDB goes by the length of the first ones.'],
  [/^sample_size/, 'With sample_size = -1 in read_csv, DuckDB looks at all rows for the types of the columns, and not only at the first.'],
  [/^types/, 'The types in read_csv are ones that keep the values as they are in the file.'],
  [/^empty_as_varchar/, 'DuckDB takes a column for one of numbers where the first row has nothing in it. With empty_as_varchar = true in read_xlsx, it is one of text.'],
  [/^comment/, "With comment = '' in read_csv, no character begins a comment."],
  [/^range/, 'The range in read_xlsx says which cells are read: without it, DuckDB goes by the first row for how many columns there are.'],
  [/^all_varchar/, 'DuckDB goes by the first row for the types of the columns, and a cell further down does not fit. With all_varchar = true in read_xlsx, every column is text.']
]
const whatTheyDo = (options: string[]): string[] => options.flatMap((option) => WHAT_OPTIONS_DO.find(([name]) => name.test(option))?.[1] ?? [])
/** Whether what fills the short rows is told of for any of these files: where they are read without it, it did not do. */
const areFilled = (files: Misread[]): boolean => files.some(({ reading }) => !reading || reading.options.includes('null_padding = true'))
const FILLED = 'With null_padding = true in read_csv, it does, and fills the short ones with NULL. With ignore_errors = true instead, it leaves out those that do not fit.'

/**
 * What is said of the data files whose preview has not all that is in them, or that has failed, with a query that shows
 * them where one is known. `reserved` is as for `nameInSql`. That a file is `unsplit`, as `oneColumnOnly` tells, or `cut`
 * is no problem, as DuckDB did read it, but it stays: nobody would look for why in what a run that succeeded says. Rows
 * left out can be a title after all, so it is not said that they should be there.
 */
export function misreadNotice(files: Misread[], reserved: ReadonlySet<string> | null = null): Notice {
  const of = (...hows: Misread['how'][]): Misread[] => files.filter(({ how }) => hows.includes(how))
  const listed = (some: Misread[]): string => some.map(({ path }) => path).join('\n')
  const text: string[] = []
  const why: string[] = []
  const missing = of('noExcel')
  if (missing.length > 0) {
    text.push(`"${fileName(missing[0].path)}" was not read: DuckDB's extension for Excel workbooks could not be downloaded or loaded.`)
    why.push(`${listed(missing)}\n\n${NO_EXCEL} Press F5 to try again once there is a connection to the internet, or save the workbook as .csv.`)
  }
  for (const { path, reading } of of('failed')) {
    const options = reading?.options ?? []
    text.push(`"${fileName(path)}" could not be read as it is: ${whyFailed(options)}.`)
    const does = whatTheyDo(options)
    const filled = options.includes('null_padding = true') ? [`Some rows have more or fewer values than others, so DuckDB did not split them. ${FILLED}`] : []
    why.push(`${path}\n\n${[...filled, ...does].join(' ')}`)
  }
  const uneven = of('unsplit', 'cut')
  if (uneven.length > 0) text.push(`${howMisread(uneven)}: ${uneven.length === 1 ? 'its' : 'their'} rows differ in length.`)
  const unsplit = of('unsplit')
  if (unsplit.length > 0) why.push(`${listed(unsplit)}\n\nSome rows have more values than others, so DuckDB did not split them.${areFilled(unsplit) ? ` ${FILLED}` : ''}`)
  const cut = of('cut')
  if (cut.length > 0) {
    why.push(
      `${listed(cut)}\n\nDuckDB begins at the row from which on all have the same number of values, and leaves out those ` +
        'before it, which is right where they are a title.' +
        (areFilled(cut) ? ' With null_padding = true in read_csv, it reads them too, and fills the short ones with NULL.' : '')
    )
  }
  for (const { path, reading } of uneven) {
    const does = whatTheyDo(reading?.options ?? [])
    if (does.length > 0) why.push(`${path}\n\n${does.join(' ')}`)
  }
  for (const { path, lacks, notes = [], reading } of of('partly')) {
    text.push(`"${fileName(path)}": ${lacks}.`)
    why.push(`${path}\n\n${[...notes, ...whatTheyDo(reading?.options ?? []), ...(reading?.notes ?? [])].join(' ')}`)
  }
  // What the query does not do for it is said before it is opened too.
  for (const { path, reading } of of('failed')) if (reading?.notes) why.push(`${path}\n\n${reading.notes.join(' ')}`)
  const blank = of('blank')
  if (blank.length > 0) {
    text.push(blank.length === 1 ? `"${fileName(blank[0].path)}" is empty.` : `${blank.length} of the files are empty.`)
    why.push(`${listed(blank)}\n\nThere is nothing in ${blank.length === 1 ? 'the file, and the column shown is' : 'these files, and the columns shown are'} not from it.`)
  }
  const offered = files.filter(({ how, reading }) => reading || how === 'waiting')
  const queryOf = offered.map(({ path }) => path)
  const query = previewScript(queryOf, reserved, new Map(offered.map((file) => [file.path, optionsOf(file)]))).trimEnd()
  return {
    text: text.join(' '),
    detail: `${why.join('\n\n')}${query === '' ? '' : `\n\nTry in a query window:\n${query}`}`,
    ...(query === '' ? {} : { query, queryOf }),
    error: missing.length > 0 || of('failed').length > 0,
    stays: true
  }
}

/** How the preview is written that shows a file as it is, once it is known how it can be read. */
function optionsOf({ reading, keeping, notes = [] }: Misread): PreviewOptions {
  if (!reading) return keptAs(keeping, notes)
  return { ...keptAs(reading, reading.notes ?? []), shown: reading.options, selected: { shown: reading.select, kept: reading.keptSelect ?? reading.select } }
}

/** Of a file for which no statement is known that keeps all of it. */
export const NOT_KEPT: FileReading = { options: [], whole: false }

/** How the statement is written that keeps a file as a table, which reads it so, or as it is where nothing is given. */
function keptAs(reading: FileReading | undefined, notes: string[]): PreviewOptions {
  return { kept: reading ? (reading.whole ? reading.options : null) : [], selected: { kept: reading?.keptSelect ?? reading?.select }, notes }
}

/**
 * How the preview of a file is written that DuckDB did not split, or left rows out of, for the window that shows it so:
 * the query stays as it was run, and the statement that keeps it as a table keeps all rows. Null where there is nothing better.
 */
export function mendedPreview({ how, skipped = 0, reading, keeping, notes = [] }: Misread): PreviewOptions | null {
  // The table has what the preview lacks, or there is no statement for one.
  if (how === 'partly') return keptAs(reading ?? NOT_KEPT, [...notes, ...(reading?.notes ?? [])])
  if (how === 'shown') return keptAs(keeping, notes)
  if (how !== 'unsplit' && how !== 'cut') return null
  if (!reading && how === 'unsplit') return null
  const kept = reading?.whole ? reading.options : null
  const rows = skipped === 1 ? 'its first row, which differs' : `its first ${skipped.toLocaleString('en-US')} rows, which differ`
  const done = how === 'unsplit' ? 'DuckDB read it as one column, as its rows differ in length.' : `DuckDB left out ${rows} in length from the rest.`
  const filled = kept?.includes('null_padding = true') ? 'null_padding = true, as in' : 'the options of'
  return { kept, notes: kept === null ? [done] : [done, `With ${filled} the line with CREATE TABLE, it ${how === 'cut' ? 'reads them too' : 'splits them'}.`, ...(reading?.notes ?? [])] }
}

/**
 * News of files that were opened together with one that the status bar has a problem or a warning of: both are said, and
 * the news first, as it is the shorter, and what the bar has no room for is cut off at its end.
 */
export function joinedNotice(news: Notice, shown: Notice): Notice {
  const queries = [news, shown].flatMap(({ query }) => query ?? [])
  const queryOf = news.query !== undefined && shown.query !== undefined ? undefined : (news.queryOf ?? shown.queryOf)
  return {
    text: `${news.text} ${shown.text}`,
    detail: [news, shown].map((each) => each.detail ?? each.text).join('\n\n'),
    ...(shown.places ? { places: shown.places } : {}),
    ...(queries.length > 0 ? { query: queries.join('\n\n') } : {}),
    ...(queryOf ? { queryOf } : {}),
    error: news.error || shown.error,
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
