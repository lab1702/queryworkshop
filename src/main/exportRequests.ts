/** Save Results As: the page sends the text, and it goes only to the file the user picked. */
import { formatOf, resultText } from '../shared/results'
import { endExport, enginePartDone, expectEnginePart, ExportAbandonedError, startExport, writeExport } from './exportFiles'
import { checkReplaceable } from './finishFile'
import type { Dialogs } from './fileRequests'
import type { FromPage } from './fromPage'
import type { ResultNumber } from '../shared/protocol'
import { followLinks, RESULT_FILTERS, saveDialogPath } from './paths'

/** What the dialog says of the result that is saved. Only numbers are taken from the page, and no text. */
function whichResult(which: unknown): string | undefined {
  const { number, count } = (which ?? {}) as Partial<ResultNumber>
  if (!Number.isSafeInteger(number) || !(count === undefined || Number.isSafeInteger(count))) return undefined
  return resultText({ number: number!, count })
}

export interface ExportRequests {
  /** The page crashed or is being loaded again: what it asked for is not started for the next one. */
  pageReplaced(): void
}

/**
 * Answers what the page asks for to save results. `currentWindow` is asked again once the user has
 * picked a file, and `engine` is the process that would write a Parquet file.
 */
export function answerExportRequests(
  page: FromPage,
  dialog: Dialogs,
  currentWindow: () => object | null,
  engine: () => object | null
): ExportRequests {
  /**
   * Counts the pages the window has had: one more each time its page crashes or starts
   * loading again. What a page asked for and is answered only later, once the user has
   * picked a file, is not started for a page that has been replaced meanwhile.
   */
  let pageGeneration = 0

  page.answer<{ id: number | null; path: string; part?: string } | null>(
    'export:start',
    () => null,
    async (window, suggestedName, which) => {
      const result = whichResult(which)
      const contents = window.webContents
      const generation = pageGeneration
      const chosen = await dialog.showSaveDialog(window, {
        title: result ? `Save Results As - ${result}` : 'Save Results As',
        // The dialog has no title on macOS, where it hangs from the window, and shows this in it.
        ...(result ? { message: `Save ${result} as` } : {}),
        defaultPath: saveDialogPath(suggestedName, 'results.csv'),
        filters: RESULT_FILTERS
      })
      if (chosen.canceled || !chosen.filePath) return null
      // Refused before the query is run again or any text is sent, rather than once the work is done.
      await checkReplaceable(chosen.filePath)
      // The page that asked crashed or was loaded again since, and its exports were ended
      // then. One started now would never be written or ended, and closing would warn of it.
      if (generation !== pageGeneration || currentWindow() !== window || contents.isDestroyed() || contents.isCrashed()) {
        return null
      }
      const path = chosen.filePath
      // Where the name is a link, the file it leads to is what is written, and is made next to. The page
      // keeps the name that was chosen, which is the one that says the format.
      const target = followLinks(path)
      // The engine writes Parquet; there is nothing to open here. The name it writes under is
      // made here, so the file can be removed if the engine does not live to do it.
      if (formatOf(path) === 'parquet') return { id: null, path, part: expectEnginePart(target, engine()) }
      try {
        return { id: await startExport(target), path }
      } catch (error) {
        // The page went away while the file was being made, and the file went with the page's other saves.
        if (error instanceof ExportAbandonedError) return null
        throw error
      }
    }
  )

  page.on('export:parquetDone', (_window, part) => {
    if (typeof part === 'string') void enginePartDone(part)
  })

  page.answer<void>(
    'export:write',
    () => undefined,
    async (_window, id, text) => {
      if (typeof id !== 'number' || typeof text !== 'string') throw new Error('This file is no longer open for saving.')
      await writeExport(id, text)
    }
  )

  page.answer<void>(
    'export:end',
    () => undefined,
    async (_window, id, keep) => {
      if (typeof id === 'number') await endExport(id, keep === true)
    }
  )

  return { pageReplaced: () => void pageGeneration++ }
}
