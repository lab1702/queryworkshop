/** Showing a file of the page's in the system's file manager. */
import { stat } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import type { Shell } from 'electron'
import { notAllowed } from './fromPage'
import type { FromPage } from './fromPage'

/**
 * The page gives a path, and what is at it is never opened: a program would then be started. Only its folder is, and
 * only once that is seen to be one.
 */
export function answerFolderRequests(page: FromPage, shell: Pick<Shell, 'openPath' | 'showItemInFolder'>): void {
  page.answer<void>('file:showInFolder', notAllowed, async (_window, path) => {
    if (typeof path !== 'string' || !isAbsolute(path)) return notAllowed()
    const there = await stat(path).then(
      () => true,
      () => false
    )
    if (there) return shell.showItemInFolder(path)
    // The file has gone, and its folder is still what was asked for.
    const folder = dirname(path)
    const isFolder = await stat(folder).then(
      (stats) => stats.isDirectory(),
      () => false
    )
    if (!isFolder) throw new Error('The folder is not there.')
    const problem = await shell.openPath(folder)
    if (problem) throw new Error(problem)
  })
}
