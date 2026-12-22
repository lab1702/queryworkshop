/** How a failure is told in the status bar: why comes first, as the bar has room for little of a long text. */
import { fileName } from '../../shared/files'
import { databaseReason } from './databaseProblems'
import type { Notice } from './state/model'

/** Stands for the file a problem is about while a line is shortened: a character for private use, so none has it. */
const FILE = '\uE000'
/** The quotes a path is given in, if any. */
const QUOTE = '["\'`]'

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')

/** Finds a path however its folders are set apart: by either slash, or by two where a text has them escaped. */
function pathPattern(path: string): string | null {
  const parts = path.split(/[\\/]+/).filter((part) => part !== '')
  if (parts.length < 2) return null
  const start = /^[\\/]/.test(path) ? '[\\\\/]+' : ''
  // Windows' own name for a path with no limit on its length begins with \\?\.
  return `(?:[\\\\/]{2}\\?[\\\\/]+)?${start}${parts.map(escaped).join('[\\\\/]+')}`
}

/**
 * The words before a path that say it is of a file: what it is, or what was done to it, as in `file "…"` or `read /…`.
 * Looked for only where `start`, the beginning of a path, is found: looked for after each of many spaces, it takes long.
 */
const naming = (start: string): string =>
  `(?=${start})(?<=\\b(?:file|pattern|path|database|directory|folder|extension|read|write|open)\\s+)`
/**
 * A full path in quotes, to the next of the same quote. Its first folder ends at its first slash, which a text that has
 * many slashes and quotes and no full path is soon found not to have.
 */
const QUOTED = `(["'\`])((?:[a-z]:[\\\\/]|[\\\\/])(?:(?![\\\\/]|\\1).)*[\\\\/](?:(?!\\1).)+)\\1`
// Without quotes nothing else says where a path with spaces ends, so only the folders of one without them are found.
const BARE_START = '[a-z]:[\\\\/]|[\\\\/]'
const BARE = '(?:[a-z]:[\\\\/]|\\\\\\\\|\\/)(?:[^\\\\/\\s"\'`:;,()]+[\\\\/])+(?=[^\\\\/\\s"\'`:;,()])'
/** Node ends its messages with the call that failed and the path or paths it was given: ", open 'C:\x.sql'". */
const NODE_CALL = /(,\s+\w+\s+)(["'`])((?:[a-z]:[\\/]|[\\/])(?:(?!\2).)*)\2(?:(\s*->\s*)(["'`])((?:[a-z]:[\\/]|[\\/])(?:(?!\5).)*)\5)?\s*$/i

/**
 * What a failure of DuckDB is about, by the class it names first. One of the data (a value that could not be converted,
 * a key that is there already) or of the names in the query (a table that is not there) says the value or name as it
 * is, which may look like a path, also one that begins with a word such as read: a path there is a file's only in
 * quotes after such a word, as in `Error while reading file "…"`. One of files (IO Error) has paths of files wherever it
 * has paths. Of the others, as of a message that is not DuckDB's, a path is taken for a file's only where a word before
 * it says so.
 */
type About = 'data' | 'files' | 'any'
const CLASS =
  /\b(Conversion|Constraint|Out of Range|Divide by Zero|Decimal|Mismatch Type|Invalid type|Unknown Type|Sequence|Parser|Syntax|Catalog|Binder|IO) Error:/i
function aboutOf(line: string): About | null {
  const named = CLASS.exec(line)?.[1]
  if (!named) return null
  return named.toUpperCase() === 'IO' ? 'files' : 'data'
}

/**
 * Where `text` has values in quotes, as the indexes of each one's opening and closing quotes. A quote within a word, as
 * of can't, neither opens nor closes one, and one that opens none is a quote in the value. `balanced` is set where a
 * value is rather to be taken too long than too short: a quote that leaves an odd number of the same after it is then
 * taken for one in the value, as of `"a" read /srv/a/b"`, whose last quote would otherwise open none.
 */
function quotedValues(text: string, balanced = false): [number, number][] {
  const inWord = (at: number): boolean => /\w/.test(text[at] ?? '')
  const isQuote = (at: number): boolean => '"\'`'.includes(text[at])
  // Found from the end, once for the whole text: for each quote, the nearest after it of the same that can close it.
  // Looked for from each quote in turn, that would take long in a text of many quotes.
  const closer = new Map<string, number>()
  const loose = new Map<string, number>()
  const closes: number[] = []
  for (let at = text.length - 1; at >= 0; at--) {
    if (!isQuote(at)) continue
    const quote = text[at]
    closes[at] = closer.get(quote) ?? -1
    // How many of the same after it are not within a word.
    const after = loose.get(quote) ?? 0
    if (!inWord(at + 1) && !(balanced && after % 2 === 1)) closer.set(quote, at)
    if (!inWord(at - 1) || !inWord(at + 1)) loose.set(quote, after + 1)
  }
  const values: [number, number][] = []
  for (let open = 0; open < text.length; open++) {
    if (!isQuote(open) || inWord(open - 1) || closes[open] === -1) continue
    values.push([open, closes[open]])
    open = closes[open]
  }
  return values
}

/**
 * `text` with each match of `pattern` replaced but one within another value in quotes: a word that names a file there
 * is a part of the value, as of a key `"read /srv/a/b"`, which is said as it is.
 */
function replacedOutsideValues(
  text: string,
  pattern: RegExp,
  replacement: (groups: string[]) => string,
  balanced = false
): string {
  let values: [number, number][] | undefined
  // The values, as the matches, come in order: the one a match may be within is the first that does not end before it.
  let next = 0
  return text.replace(pattern, (match: string, ...rest: unknown[]) => {
    const at = rest.at(-2) as number
    values ??= quotedValues(text, balanced)
    while (next < values.length && values[next][1] < at + match.length) next++
    if (next < values.length && values[next][0] < at) return match
    return replacement(rest.slice(0, -2) as string[])
  })
}

/**
 * `text` with the program that has the file, as in `held in C:/Program Files/x/node.exe (PID 12)`, named without its
 * folders, one of which may have a space in its name. Its path is found back from its name, as only that is soon found.
 */
function programsNamed(text: string): string {
  const wordBefore = (at: number): boolean => /\w/.test(text[at - 1] ?? '')
  let said = 0
  let looked = 0
  let result = ''
  for (const { 0: program, index } of text.matchAll(/(?<=[\\/])[^\\/"'`:]+ \(PID \d+\)/gi)) {
    const slash = index - 1
    // The path is all after a quote or a colon, or after the program said before, which the path of this one is not in.
    let from = slash
    while (from > looked && !'"\'`:'.includes(text[from - 1])) from--
    looked = index + program.length
    // A drive's letter and colon may begin it, followed by a slash that is not the one before the name.
    const drive = text[from - 1] === ':' && /[a-z]/i.test(text[from - 2] ?? '') && /[\\/]/.test(text[from]) && from < slash
    let start = drive && !wordBefore(from - 2) ? from - 2 : -1
    for (let at = from; start === -1 && at < slash; at++) {
      if (text[at] === '/' && !wordBefore(at)) start = at
    }
    if (start === -1) continue
    result += text.slice(said, start) + program
    said = looked
  }
  return result + text.slice(said)
}

/** A line with the paths of `files` taken for `FILE`, and of every other full path where a file is named only its name. */
function shortened(line: string, files: string[], about: About): string {
  let text = line
  for (const file of files) {
    const pattern = pathPattern(file)
    if (pattern === null) continue
    text = text.replace(new RegExp(`(${QUOTE})${pattern}\\1`, 'gi'), FILE)
    // Without quotes, a longer name that begins the same is another file: x.db is not x.db.wal.
    text = text.replace(new RegExp(`(?<![\\w\\\\/])${pattern}(?![\\w\\\\/]|[.-]\\w)`, 'gi'), FILE)
  }
  const names = files.map((file) => fileName(file).toLowerCase())
  /** The same file by another path, as when it is reached through a link or a mapped drive, or another by its name. */
  const named = (quote: string, path: string): string => {
    const name = fileName(path)
    return names.includes(name.toLowerCase()) ? FILE : `${quote}${name}${quote}`
  }
  const anywhere = about === 'files'
  const inQuotes = new RegExp(`${anywhere ? '' : naming(QUOTE)}${QUOTED}`, 'gi')
  text = replacedOutsideValues(text, inQuotes, ([quote, path]) => named(quote, path))
  if (about === 'data') return text
  text = programsNamed(
    text.replace(NODE_CALL, (_whole, call: string, quote: string, path: string, arrow?: string, quoted?: string, other?: string) =>
      arrow === undefined ? `${call}${named(quote, path)}` : `${call}${named(quote, path)}${arrow}${named(quoted!, other!)}`
    )
  )
  // A value taken as too long only leaves a path in it whole; one taken as too short would lose a part of the value.
  const bare = new RegExp(`${anywhere ? '(?<![\\w"\'`:\\\\/.])' : naming(BARE_START)}${BARE}`, 'gi')
  return replacedOutsideValues(text, bare, () => '', true)
}

/**
 * `text` without each `(the file)` and the blanks before it. Cut at the marks rather than matched with a pattern
 * that starts at the blanks: such a pattern tries again from every blank of a long run, and a message with
 * thousands of them would hold the window for seconds.
 */
function withoutBracketedFile(text: string): string {
  const parts = text.split(`(${FILE})`)
  return parts.map((part, index) => (index < parts.length - 1 ? part.trimEnd() : part)).join('')
}

/** One line of a message without a repetition of which file could not be opened or saved: that is said before it. */
function lineReason(line: string, files: string[], about: About): string {
  const text = withoutBracketedFile(shortened(line, files, about).replace(/^IO Error:\s*/i, ''))
  return text
    .replace(new RegExp(`^(?:(?:cannot|can't|could not|couldn't|failed to|unable to)\\s[\\p{L} ]{0,40})?${FILE}\\s*:\\s*`, 'iu'), '')
    // Node ends its messages with the call that failed: ", open 'C:\x.sql'".
    .replace(new RegExp(`,\\s+\\w+\\s+${FILE}(?:\\s*->\\s*(?:${FILE}|(${QUOTE})(?:(?!\\1).)*\\1))?`, 'g'), '')
    .replace(new RegExp(`\\b(file|database|path|pattern|script|folder|directory)\\s+${FILE}`, 'gi'), '$1')
    .replace(new RegExp(`(^|[.!?:]\\s+)${FILE}`, 'g'), '$1The file')
    .replaceAll(FILE, 'the file')
    .trim()
}

/**
 * Why something failed, in one line: the first of `text` that says so, without the full paths in it, which would leave
 * no room for it, and with the program that has the file, where the text names one. `files` are the paths of the
 * file it is about, which has been named before this. Nothing else is left out.
 */
export function reasonOf(text: string, ...files: string[]): string {
  const lines = text.split(/[\r\n]+/).filter((line) => line.trim() !== '')
  if (files.length > 0 && lines.length > 0) {
    const known = databaseReason(shortened(lines[0], files, aboutOf(lines[0]) ?? 'any').replaceAll(FILE, '\0'), files[0])
    if (known !== null) return known
  }
  // A line that names no class goes on with the one before it, as the line of the script a failure shows does.
  let about: About = 'any'
  const reasons = lines.map((line) => {
    about = aboutOf(line) ?? about
    return lineReason(line, files, about)
  })
  // A line that only says which file, or ends with a colon, leaves why to the next one.
  const reason = reasons.find((each) => /\p{L}/u.test(each) && !each.endsWith(':')) ?? reasons[0] ?? ''
  // Its name is looked for no further than the next time this is said, if it is said again before the end of the line.
  const holder = /already open in\s+(?!\s)((?:(?!already open in)[^\r\n])+?) \(PID (\d+)\)/.exec(text)
  if (!holder || reason.includes('PID')) return reason
  return `${reason.replace(/\.$/, '')} (${fileName(holder[1])}, PID ${holder[2]}).`
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * What the status bar says when something failed: `what`, which names the file if there is one, and why. The whole
 * text is in the detail, after the first of `files`, the paths of the file it is about.
 */
export function problemNotice(what: string, error: unknown, ...files: string[]): Notice {
  const text = errorText(error)
  const detail = files.length > 0 ? `${files[0]}\n${text}` : text
  return { text: `${what}: ${reasonOf(text, ...files)}`, detail, error: true }
}
