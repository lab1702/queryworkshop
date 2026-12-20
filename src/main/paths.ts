/** Paths that reach the main process from outside: the command line, and the names the page suggests for a save. */
import { stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileKind } from '../shared/files'

/**
 * The script and database files among the arguments the app was started with,
 * as full paths. Everything else is left out: switches, the folder a
 * development build is started from, and names that are not files. A data
 * file is left out too, because the page opens a path it is sent as a script
 * or a database, and a CSV file is neither.
 *
 * A file may be given by its address, `file:///home/me/report.sql`: that is
 * how "Open with" passes it on Linux desktops.
 *
 * Databases come first, whatever the order they were given in: the page opens
 * these one after the other, and a script's window starts in the database the
 * window before it is in, which is then the last database opened.
 */
export async function launchFiles(args: readonly string[], workingDirectory: string): Promise<string[]> {
  const files: string[] = []
  for (const given of args) {
    if (given === '' || given.startsWith('-')) continue
    const arg = /^file:/i.test(given) ? localPath(given) : given
    if (arg === null) continue
    const kind = fileKind(arg)
    if (kind !== 'sql' && kind !== 'database') continue
    const path = resolve(workingDirectory, arg)
    const isFile = await stat(path).then(
      (stats) => stats.isFile(),
      () => false
    )
    if (isFile && !files.includes(path)) files.push(path)
  }
  const databases = files.filter((path) => fileKind(path) === 'database')
  return [...databases, ...files.filter((path) => !databases.includes(path))]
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
 */
export const RESULT_FILTERS: { name: string; extensions: string[] }[] = [
  { name: 'CSV (comma-separated)', extensions: ['csv'] },
  { name: 'Tab-separated', extensions: ['tsv', 'tab', 'txt'] },
  { name: 'JSON', extensions: ['json'] },
  { name: 'JSON Lines (one row per line)', extensions: ['jsonl', 'ndjson'] },
  { name: 'Parquet', extensions: ['parquet'] }
]

/**
 * What a save dialog starts with. A full path puts the dialog in that file's
 * folder; anything else is only a name, and the system chooses the folder.
 */
export function saveDialogPath(suggested: unknown, fallback: string): string {
  if (typeof suggested !== 'string') return fallback
  return isAbsolute(suggested) ? suggested : basename(suggested)
}
