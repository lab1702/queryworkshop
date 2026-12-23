/**
 * What may go into the log. The errors of DuckDB and of the file system quote what they are about: the
 * SQL of the statement, the value that would not convert, the name of the table, the file. None of
 * that is for a log that is sent along with a report others can read, so an error is noted by its
 * kind and by where in the app's own code it came from, and what it quotes is left out.
 */

/** What stands for something that was left out. */
const LEFT_OUT = '…'

/** Characters that mean something in a pattern. */
const plain = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * A function that puts ~ for the user's home folder, whose name is usually the user's own, whichever
 * way its slashes lean and also as part of a file: address. Any other user's folder is given the same,
 * as the home folder may go by another name too, such as the short one Windows has for a long name.
 */
export function homeHider(home: string): (text: string) => string {
  const parts = home.split(/[\\/]+/)
  // A home that is the top of a drive says nothing about anyone, and would match everywhere.
  const own = parts.filter(Boolean).length > 1 ? new RegExp(`${parts.map(plain).join('[\\\\/]+')}(?![\\w.-])`, 'gi') : null
  const anyone = /(?:\b[A-Z]:[\\/]+Users|\/Users|\/home)[\\/]+[^\\/:*?"'<>|\r\n]+(?=[\\/])/gi
  return (text) => (own ? text.replace(own, '~') : text).replace(anyone, '~')
}

/** A line of a stack: where in the code an error was made. */
const FRAME = /^\s+at (?:.*:\d+:\d+\)?|.*\((?:<anonymous>|native)\))$/
/** The kind DuckDB gives an error, such as Catalog Error or Out of Memory Error. */
const DUCKDB_ERROR = /\b[A-Z][\w/]*(?: [\w/]+){0,3} Error: /
/** Something in quotes. An apostrophe within a word is not the start of one, and one that is not closed goes to the end. */
const QUOTED = /(?<!\w)(?:'(?:.*?'(?!\w)|.*$)|"(?:.*?"(?!\w)|.*$)|`(?:.*?`|.*$))/g
/** A path that is not in quotes. It may have spaces in it, so nothing says where it ends. */
const PATH = /(?<![\w.:/\\])(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|\/(?=[\w.~]))\S.*$/
/** The name of a file of the kinds people work with here. */
const FILE_NAME = /[^\s\\/:]+\.(?:sql|duckdb|ddb|db|wal|csv|tsv|parquet|parq|json|jsonl|ndjson|xls[xm]?|gz|zst|part)\b/gi

/** The most of a line that is looked at, in characters: a page of text on one line must not keep the app busy. */
const LINE_LENGTH = 2000
/** How long after a line the next one is still taken for part of the same message. */
const SAME_MESSAGE_MS = 1000

/**
 * Goes through what a process printed, or an error's stack, line by line, and gives what of each line
 * the log may have, or null for a line that is left out altogether. A message may be of several lines,
 * as DuckDB's are, with the statement itself among them: only its first line is looked at, and the
 * lines up to the stack below it are left out.
 */
export function lineCleaner(home: string, now = Date.now): (line: string) => string | null {
  const hideHome = homeHider(home)
  let inMessage = false
  let last = -Infinity
  return (whole) => {
    const line = whole.slice(0, LINE_LENGTH)
    const at = now()
    // What one message prints comes at once. What comes later is something new, also after an error without a stack.
    if (at - last > SAME_MESSAGE_MS) inMessage = false
    last = at
    if (FRAME.test(line)) {
      inMessage = false
      return hideHome(line)
    }
    if (inMessage || line.trim() === '') return null
    inMessage = /Error\b[^:]*: /.test(line)
    return cleanedLine(line, hideHome)
  }
}

/** What the log may have of a line that is the first of a message. */
function cleanedLine(line: string, hideHome: (text: string) => string): string {
  const known = DUCKDB_ERROR.exec(line)
  // Its words name tables and columns without quotes too, except those of an error of DuckDB's own making.
  const kept = known && !known[0].startsWith('INTERNAL') ? `${line.slice(0, known.index + known[0].length)}${LEFT_OUT}` : line
  return hideHome(kept.replace(QUOTED, LEFT_OUT).replace(PATH, LEFT_OUT).replace(FILE_NAME, LEFT_OUT))
}

/** How V8 begins the line that says why it ended a process, where Node's own handler says it. What follows is not logged. */
const V8_FATAL = /^FATAL ERROR: /
/**
 * How Electron, which has a handler of its own for V8 running out of memory, says so: after the place in its
 * code, in brackets, as Chromium logs it. What follows is not logged either.
 */
const ELECTRON_OOM = /^(?:\[[^\]]*\] ?)?OOM error in V8: /
const OUT_OF_MEMORY = /JavaScript heap out of memory\s*$/

/**
 * Gives what the log may have of a line the engine's process printed on its stderr, or null for a line
 * that is left out. DuckDB prints there when asked to, as for profiling, with the SQL and the names of
 * tables and columns, and Node prints an error nobody caught with its message and a line of the code:
 * none of that is fit to look through for what may stay. So only the failures the engine writes itself,
 * which begin with `logMark` and have the user's text already taken out, are kept, and cleaned as above
 * all the same. The mark is new for each engine and known to it alone, so no text DuckDB prints has it.
 * A crash of V8 is noted in the log's own words, which no text of the user's can get into.
 */
export function engineLineCleaner(home: string, logMark: string): (line: string) => string | null {
  const hideHome = homeHider(home)
  return (whole) => {
    const line = whole.slice(0, LINE_LENGTH)
    // What DuckDB prints of its progress may come before a failure, with a carriage return to go back to the start of the line.
    const marked = logMark === '' ? undefined : whole.split('\r').find((part) => part.startsWith(logMark))
    if (marked !== undefined) return cleanedLine(marked.slice(logMark.length, logMark.length + LINE_LENGTH), hideHome)
    if (ELECTRON_OOM.test(line)) return 'V8 ran out of memory (OOM error in V8).'
    if (!V8_FATAL.test(line)) return null
    return OUT_OF_MEMORY.test(line) ? 'V8 ran out of memory (FATAL ERROR).' : 'V8 or Node stopped the engine (FATAL ERROR).'
  }
}

/** An error, or whatever else was thrown, as the log may have it. */
export function loggedError(error: unknown, home: string): string {
  const text = error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : `${typeof error} thrown`
  const clean = lineCleaner(home, () => 0)
  return text
    .split(/\r?\n/)
    .map(clean)
    .filter((line) => line !== null)
    .join('\n')
}
