/** The temporary files of the engine, and the folder it keeps some of them in. */
import { lstatSync, rmSync } from 'node:fs'
import type { Stats } from 'node:fs'

/**
 * Deletes a temporary file, or the folder of profiles when `folder` is set; never a
 * folder otherwise, as some paths come from the page. Never throws: what is done
 * after it, as freeing a query window, must not depend on it.
 */
export function discard(path: string, folder = false): void {
  try {
    rmSync(path, { recursive: folder, force: true })
  } catch {
    // Held open by another program, say. A stray file in the temporary folder is all it costs.
  }
}

/**
 * Whether the folder at `folder.path` is still the one made there: the same folder of this user's, and
 * open to nobody else, rather than a link or another folder made under its name since that one was taken away.
 */
export function isOwnFolder(folder: { path: string; made: Stats }): boolean {
  let now: Stats
  try {
    now = lstatSync(folder.path)
  } catch {
    return false
  }
  if (!now.isDirectory() || now.dev !== folder.made.dev || now.ino !== folder.made.ino) return false
  // Windows has no such owners and modes; its temporary folder is the user's own.
  return process.getuid === undefined || (now.uid === process.getuid() && (now.mode & 0o077) === 0)
}
