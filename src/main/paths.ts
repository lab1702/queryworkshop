/**
 * Paths that reach the main process from outside: the command line, the names
 * the page suggests for a save, and the links it asks to have opened.
 */
import { readlinkSync, realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileKind } from '../shared/files'

/**
 * The files among the arguments the app was started with, as full paths:
 * scripts, databases and data files, and also those of kinds it does not open,
 * which the page says so of. "Open with" can be made to open any file with it.
 * So are names of nothing that is there, which may be mistyped, for the page to say.
 * Everything else is left out: switches, the folder a development build is
 * started from, any other folder, and the files in `own`, which are the
 * app's: its program can be among the arguments too, and nobody asks to open that.
 *
 * A file may be given by its address, `file:///home/me/report.sql`: that is
 * how "Open with" passes it on Linux desktops.
 *
 * Databases come first, whatever the order they were given in: the page opens
 * these one after the other, and the window of any other starts in the database the
 * window before it is in, which is then the last database opened.
 */
export async function launchFiles(args: readonly string[], workingDirectory: string, own: readonly string[] = []): Promise<string[]> {
  const ownFiles = own.map(realPath)
  const files: string[] = []
  for (const given of args) {
    if (given === '' || given.startsWith('-')) continue
    const arg = /^file:/i.test(given) ? localPath(given) : given
    if (arg === null) continue
    const path = realPath(resolve(workingDirectory, arg))
    // One that cannot be looked at is not left out either: opening it says why.
    const opens = await stat(path).then(
      (stats) => stats.isFile(),
      () => true
    )
    if (opens && !files.includes(path) && !ownFiles.includes(path)) files.push(path)
  }
  const databases = files.filter((path) => fileKind(path) === 'database')
  return [...databases, ...files.filter((path) => !databases.includes(path))]
}

/**
 * The one name of a file, whatever junction, link, mapped or substituted
 * drive or Windows short name the path went through. The page knows a script
 * by its path, and two spellings of one file would open it in two query
 * windows, each overwriting the other's work, and list it twice in Open
 * Recent. A database is known by its real name already: that is the name
 * DuckDB reports it under.
 *
 * A file that is not there yet, as one a Save As dialog names, gets the real
 * name of its folder with its own name; where the name is a link to such a file,
 * it is the file the link leads to that does. A path that cannot be looked into is
 * left as it was given. So is a link whose file has a name of another kind,
 * such as `report.sql` for `report.txt`: the page goes by the name to tell a
 * script from a database.
 */
export function realPath(path: string): string {
  const full = resolve(path)
  let real: string
  try {
    real = realpathSync.native(full)
  } catch {
    try {
      const target = followLinks(full)
      real = join(realpathSync.native(dirname(target)), basename(target))
    } catch {
      return path
    }
  }
  return fileKind(real) === fileKind(full) ? real : path
}

/**
 * The path with its folder as the system finds it: a '..' after a folder that is a link leads out of the folder
 * the link goes to, not back to the one it is in. Where the folder is not there, as the text has it.
 */
function throughFolders(path: string): string {
  try {
    return join(realpathSync.native(dirname(path)), basename(path))
  } catch {
    return resolve(path)
  }
}

/** How many links are followed from one to the next before they are taken to lead round in a circle. */
const MAX_LINKS = 40

/**
 * Where a file written at the path would be: at the end of the link, if the name is one, also when
 * there is no file there yet. What the system resolves is only what is there. The folders in the
 * path are left as they were given.
 */
export function followLinks(path: string): string {
  let at = path
  for (let links = 0; links < MAX_LINKS; links++) {
    try {
      const link = readlinkSync(at)
      // A relative link starts from the folder it is really in.
      const from = (): string => realpathSync.native(dirname(at))
      // On Windows one that begins with a single slash leads from the top of the drive it is itself on.
      if (process.platform === 'win32' && /^[\\/](?![\\/])/.test(link)) at = resolve(from(), link)
      else at = throughFolders(isAbsolute(link) ? link : `${from()}${sep}${link}`)
    } catch {
      // Not a link, or nothing at all.
      return at
    }
  }
  return path
}

/**
 * How long files that are opened one at a time are waited for before they are
 * taken together. macOS sends one open-file event a file, and they need not all
 * come in the same task, so waiting for the next microtask might not see them all.
 */
export const OPEN_FILE_QUIET_MS = 100

/**
 * Gathers paths that arrive one at a time and hands them on together, once
 * none has come for a moment. Files opened together from the Finder then reach
 * launchFiles as one list, which puts the databases first.
 */
export function gatherPaths(flush: (paths: string[]) => void, quietMs = OPEN_FILE_QUIET_MS): (path: string) => void {
  let gathered: string[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  return (path) => {
    gathered.push(path)
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      const paths = gathered
      gathered = []
      flush(paths)
    }, quietMs)
  }
}

/** The path a `file:` address stands for, or null if it is not the address of a file on this computer. */
function localPath(address: string): string | null {
  try {
    return fileURLToPath(address)
  } catch {
    return null
  }
}

/**
 * The kinds of file Save Results As offers. Every name the results are saved
 * by format for is here, Parquet too for a result that cannot be saved as it:
 * on Windows the dialog adds the first extension of this list to a name whose
 * own is not on it, and `results.parquet` would be saved as CSV under the name
 * `results.parquet.csv`. Asked for by name, Parquet is refused with the reason.
 * So are `.gz` and `.zst`, which are here for the same cause: not on the list,
 * `results.csv.gz` would become `results.csv.gz.csv` and be saved, uncompressed,
 * under a name that does not say what it is. And so are `.xlsx` and `.xls`.
 */
export const RESULT_FILTERS: { name: string; extensions: string[] }[] = [
  { name: 'CSV (comma-separated)', extensions: ['csv'] },
  { name: 'Tab-separated', extensions: ['tsv', 'tab', 'txt'] },
  { name: 'JSON', extensions: ['json'] },
  { name: 'JSON Lines (one row per line)', extensions: ['jsonl', 'ndjson'] },
  { name: 'Parquet', extensions: ['parquet', 'parq'] },
  { name: 'Compressed files (not supported)', extensions: ['gz', 'zst'] },
  { name: 'Excel workbooks (not supported)', extensions: ['xlsx', 'xls'] }
]

/**
 * Whether a link the page asks to open is a web page, for the browser to show.
 * Monaco opens http and https links on Alt+click; any other kind of address,
 * such as `file:` or the name of a program, is not passed on.
 */
export function isWebAddress(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * What a save dialog starts with. A full path puts the dialog in that file's
 * folder; anything else is only a name, and the system chooses the folder.
 */
export function saveDialogPath(suggested: unknown, fallback: string): string {
  if (typeof suggested !== 'string') return fallback
  return isAbsolute(suggested) ? suggested : basename(suggested)
}

/**
 * The files a start of the app asks for, as the instance that is started in
 * its place is to be given them: every argument that is not a switch, with a
 * relative path made full, since that instance starts in another folder.
 * Which of them are files to open is for that instance to decide,
 * as it does for whatever it is started with.
 */
export function requestedPaths(args: readonly string[], workingDirectory: string): string[] {
  return args
    .filter((arg) => arg !== '' && !arg.startsWith('-'))
    .map((arg) => (/^file:/i.test(arg) ? arg : resolve(workingDirectory, arg)))
}

/**
 * The command line for the instance that is started once this one has ended.
 * It keeps this instance's switches and, in a development build, the folder of
 * the app, which Electron must be given first. The files this instance was
 * started with are left out: they were opened already, and the query windows and
 * databases that are open come back on the next launch as they always do.
 */
export function relaunchArgs(ownArgs: readonly string[], appPath: string | null, paths: readonly string[]): string[] {
  const switches = ownArgs.filter((arg) => arg.startsWith('-') && arg !== '--')
  return [...switches, ...(appPath === null ? [] : [appPath]), ...paths]
}
