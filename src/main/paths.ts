/** Paths that reach the main process from outside: the command line, and the names the page suggests for a save. */
import { stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import { fileKind } from '../shared/files'

/**
 * The script and database files among the arguments the app was started with,
 * as full paths. Everything else is left out: switches, the folder a
 * development build is started from, and names that are not files. A data
 * file is left out too, because the page opens a path it is sent as a script
 * or a database, and a CSV file is neither.
 *
 * Databases come first, whatever the order they were given in: the page opens
 * these one after the other, and a script's window starts in the database the
 * window before it is in, which is then the last database opened.
 */
export async function launchFiles(args: readonly string[], workingDirectory: string): Promise<string[]> {
  const files: string[] = []
  for (const arg of args) {
    if (arg === '' || arg.startsWith('-')) continue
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

/**
 * What a save dialog starts with. A full path puts the dialog in that file's
 * folder; anything else is only a name, and the system chooses the folder.
 */
export function saveDialogPath(suggested: unknown, fallback: string): string {
  if (typeof suggested !== 'string') return fallback
  return isAbsolute(suggested) ? suggested : basename(suggested)
}
