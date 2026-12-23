/** Where in the user's script an error is, worked out from where DuckDB says it is in the text it was given. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { scriptLine, scriptPlace, statementAtLine } from '../shared/batches'
import type { Batch } from '../shared/batches'
import { codeStart } from '../shared/plans'
import { withHint } from '../shared/hints'
import type { StatementPiece } from '../shared/plans'
import type { PieceLine, ScriptPlace } from '../shared/protocol'
import { errorText } from '../shared/text'
import { UNICODE_SPACES } from '../shared/tokens'
import { semicolonHint } from './missingSemicolons'
import { hintOfText, sqlServerHint } from './sqlServerHints'

/** Where DuckDB says an error is, which it puts last: the line, its text, and under it a mark. */
const ERROR_PLACE = /\n\nLINE (\d+): ?([^\n]*)\n([ \t]*\^+)\s*$/

/** How many lines end in a text, by the line ends DuckDB counts. */
export const lineEnds = (text: string): number => text.match(/\r\n|\r|\n/g)?.length ?? 0

/** All that is shown as blanks, or not at all. */
const SHOWN_BLANK = new RegExp(`[\\s\\uFFFD${UNICODE_SPACES}]+`, 'g')
/** A line as an error shows it, and as the script has it, made alike: DuckDB shortens a long one at either end. */
const lineShown = (line: string): string => line.replace(/^\.\.\.|\.\.\.$/g, '').replace(SHOWN_BLANK, ' ').trim()

/** The place of an error, on line `now` where DuckDB said `line`. The mark stays under what it is under when that takes another digit. */
function placeText(now: number, line: string, shown: string, mark: string): string {
  const wider = String(now).length - line.length
  return `\n\nLINE ${now}: ${shown}\n${wider < 0 ? mark.slice(-wider) : ' '.repeat(wider) + mark}`
}

/** An error with a place in a batch, of a text that DuckDB read from character `start` of the batch on. */
class PlacedError extends Error {
  constructor(
    message: string,
    readonly start: number
  ) {
    super(message)
  }
}

/**
 * An error of `text`, which has `linesBefore` lines in front of it in its batch and begins at its character `start`,
 * with the line DuckDB names counted from the start of the batch. An error that shows another line than `text` has there loses its place:
 * it is in a text of DuckDB's own, as it makes of a PIVOT or a PRAGMA. So does every one when `text` is null,
 * for a statement that was read with its whole batch: DuckDB counts from the start of the statement but looks in
 * the batch, and names a line the error is not on. No place is better than a wrong one.
 */
export function placed(error: unknown, text: string | null, linesBefore: number, start: number): unknown {
  if (!(error instanceof Error)) return error
  const message = error.message.replace(ERROR_PLACE, (_, line: string, shown: string, mark: string) => {
    const now = Number(line) + linesBefore
    const found = text?.split(/\r\n|\r|\n/)[Number(line) - 1]
    if (now < 1 || found === undefined || !lineShown(found).includes(lineShown(shown))) return ''
    return placeText(now, line, shown, mark)
  })
  return message === error.message && start === 0 ? error : new PlacedError(message, start)
}

/**
 * What starts with one of these DuckDB counts as two columns wide when it puts its mark under it: East Asian
 * scripts and emoji, but not a flag.
 */
const WIDE = /^(?![\u{1F1E6}-\u{1F1FF}])(?:[\u1100-\u115F\u2E80-\u303E\u3041-\uA4CF\uA960-\uA97C\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]|\p{Emoji_Presentation}|[\u{20000}-\u{3FFFD}])/u
/** What starts with one of these it counts as none: tabs, and marks with no letter before them, but not a soft hyphen. */
const NO_WIDTH = /^(?!\u00AD)[\p{Cc}\p{Cf}\p{Mn}\p{Me}]/u
/** The characters as they are seen, a letter with its marks or an emoji of several as one, which is how DuckDB counts. */
const SEEN = new Intl.Segmenter('en', { granularity: 'grapheme' })

/** How many columns DuckDB counts one of those as. */
const widthOf = (segment: string): number => (NO_WIDTH.test(segment) ? 0 : WIDE.test(segment) ? 2 : 1)

/** The character of `text` that is `width` columns from its start, as an index into it. */
function indexAtWidth(text: string, width: number): number {
  let index = 0
  for (const { segment } of SEEN.segment(text)) {
    const wide = widthOf(segment)
    if (width <= 0 && wide > 0) break
    width -= wide
    index += segment.length
  }
  return index
}

const UNICODE_SPACE = new RegExp(`[${UNICODE_SPACES}]`)

/**
 * How much of a line, from its character `from` on, the text `shown` is, or null where it is not the text there. Before
 * it reads a statement DuckDB puts plain spaces in the place of each Unicode blank outside quotes, as many as it has
 * bytes, and it is that text which its errors show: one no-break space of the script is two spaces there.
 */
function lengthInLine(line: string, from: number, shown: string): number | null {
  let at = from
  for (let index = 0; index < shown.length; at++) {
    if (line[at] === shown[index]) index++
    else if (shown[index] === ' ' && UNICODE_SPACE.test(line[at] ?? '')) {
      // Fewer where the text ends among them, or was cut there.
      for (let bytes = Buffer.byteLength(line[at]); bytes > 0 && shown[index] === ' '; bytes--) index++
    } else return null
  }
  return at - from
}

/** The character of `line` that is under character `index` of `shown`, which is what an error shows of the line, or null. */
function indexInLine(line: string, shown: string, index: number): number | null {
  // Of a long line DuckDB shows only the part around the error.
  const start = shown.startsWith('...') && !line.startsWith('...') ? 3 : 0
  if (start === 0) return lengthInLine(line, 0, shown.slice(0, index)) ?? index
  // It may begin among the spaces of one blank, so it is looked for by its first character that is none.
  const part = shown.slice(start).replace(/(?:\.\.\.)?$/, '')
  const blanks = part.length - part.trimStart().length
  const text = part.trim()
  if (text === '') return null
  for (let from = line.indexOf(text[0]); from !== -1; from = line.indexOf(text[0], from + 1)) {
    if (lengthInLine(line, from, text) === null) continue
    const wanted = index - start - blanks
    return wanted < 0 ? Math.max(0, from + wanted) : from + (lengthInLine(line, from, part.trimStart().slice(0, wanted)) ?? 0)
  }
  return null
}

/** Where line `line` of `text` begins, counted from 1, as an index into it. */
function lineStart(text: string, line: number): number {
  let start = 0
  for (const { 0: end, index } of text.matchAll(/\r\n|\r|\n/g)) {
    if (--line < 1) break
    start = index + end.length
  }
  return start
}

/** How much of a long line is shown on either side of what is marked in it. */
const SHOWN_AROUND = 60

/**
 * `length` characters of a batch from its character `at` on, all in one line, as DuckDB shows the place of an error: to
 * be put behind what is said of them, with the place they have in the script.
 */
export function markedPlace({ sql, startLine }: Batch, at: number, length: number, pieces: PieceLine[] | undefined): { shown: string; place: ScriptPlace } {
  const before = sql.slice(0, at).split(/\r\n|\r|\n/)
  const column = before.at(-1)!.length
  const line = before.at(-1)! + sql.slice(at).split(/[\r\n]/, 1)[0]
  const place = scriptPlace({ line: startLine + before.length - 1, column: column + 1 }, pieces)
  const from = Math.max(0, column - SHOWN_AROUND)
  const to = column + length + SHOWN_AROUND
  const start = (from > 0 ? '...' : '') + line.slice(from, column).replaceAll('\t', ' ')
  const name = `LINE ${place.line}: `
  const width = [...SEEN.segment(start)].reduce((sum, { segment }) => sum + widthOf(segment), name.length)
  const shown = `\n\n${name}${start}${line.slice(column, to)}${to < line.length ? '...' : ''}\n${' '.repeat(width)}${'^'.repeat(length)}`
  return { shown, place }
}

/** What is put in front of an error that names no line, and the place in the script it then has. */
export interface Whereabouts {
  text: string
  place?: ScriptPlace
}

/**
 * Where in a script an error is that names no line of it, as that of a key that is there already: at the statement
 * it is of or, where that is not known, in its batch. Nothing for the only statement of a script. `statement` is
 * where the statement is in its batch, and `alone` and `onlyBatch` say that there is no other.
 */
export function whereabouts(
  { sql, startLine }: Batch,
  statement: StatementPiece | undefined,
  pieces: PieceLine[] | undefined,
  { alone, onlyBatch }: { alone: boolean; onlyBatch: boolean }
): Whereabouts {
  if (alone && onlyBatch) return { text: '' }
  if (statement === undefined) return { text: onlyBatch ? '' : `Batch starting at line ${scriptLine(startLine, pieces)}:\n` }
  const before = sql.slice(0, statement.start + codeStart(statement.text)).split(/\r\n|\r|\n/)
  const place = scriptPlace({ line: startLine + before.length - 1, column: before.at(-1)!.length + 1 }, pieces)
  return { text: `${statementAtLine(place.line)}\n`, place }
}

/**
 * The text of an error of a batch that starts at line `startLine` of what was run, as the user is shown it, and
 * where in the script the error is. DuckDB counts the lines from the start of the batch: they are given as the
 * script's own, also when only a selection was run. `where` says where an error is that names no
 * line of it. An error that a habit from SQL Server makes comes with a hint: see `sqlServerHint`. It is looked for
 * in `statement` alone, where it is known which the error is of: to go through the whole batch for each error of a
 * long script, all of whose plans are estimated, takes many seconds. `connection` is to read a statement with, and
 * runs none.
 */
export async function errorInScript(
  error: unknown,
  { sql, startLine }: { sql: string; startLine: number },
  pieces: PieceLine[] | undefined,
  where: Whereabouts,
  { statement, connection }: { statement?: StatementPiece; connection?: DuckDBConnection } = {}
): Promise<{ text: string; place?: ScriptPlace }> {
  // An error of the parser begins with how the engine came by it, which is nothing to the user.
  const text = errorText(error).replace(/^Failed to extract statements: /, '')
  const found = ERROR_PLACE.exec(text)
  // Of the line it was read from the middle of, DuckDB knows only what it read.
  const before = error instanceof PlacedError ? sql.slice(0, error.start).split(/\r\n|\r|\n/) : ['']
  const missing = Number(found?.[1]) === before.length ? before.at(-1)!.length : 0
  const line = found && sql.split(/\r\n|\r|\n/)[Number(found[1]) - 1]?.slice(missing)
  // A line the batch does not have is one of a text of DuckDB's own: see `placed`.
  if (!found || !line || !lineShown(line).includes(lineShown(found[2]))) return { ...where, text: where.text + withHint(text, hintOfText(text, statement?.text ?? sql)) }
  const [, number, shown, mark] = found
  const column = missing + (indexInLine(line, shown, indexAtWidth(shown, mark.indexOf('^') - `LINE ${number}: `.length)) ?? 0)
  const place = scriptPlace({ line: startLine + Number(number) - 1, column: column + 1 }, pieces)
  const at = lineStart(sql, Number(number)) + column
  const { text: read, start } = statement && at >= statement.start && at <= statement.stop ? statement : { text: sql, start: 0 }
  const hint = hintOfText(text, read) ?? sqlServerHint(text, read, at - start) ?? (connection ? await semicolonHint(connection, text, read, at - start) : null)
  return { text: withHint(text.replace(ERROR_PLACE, () => placeText(place.line, number, shown, mark)), hint), place }
}
