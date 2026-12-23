import { fileName, namedInFolder, resultsFileName } from '../../shared/files'
import { sameName } from '../../shared/names'
import type { ExportResult } from '../../shared/protocol'
import { exportEnd, exportRows, exportStart, formatOf, parquetNotice, resultText, savedNotice } from '../../shared/results'
import type { Page } from './page'
import { resultNumber } from './resultNames'
import { isBusy } from './state/model'
import type { Notice, QueryTab, ResultSet } from './state/model'
import { rowStore } from './state/rows'

/** Rows written to a file per message to the main process. */
const EXPORT_CHUNK_ROWS = 5000

/** Saving results to files. */
export function resultExports(page: Page) {
  const { state, dispatch, failed, api, engine, switches } = page

  /**
   * Parquet is written by DuckDB, which runs the query again for it. That saves
   * all rows, also those past the row limit, and each column with its type; a
   * type Parquet lacks is written as the nearest one, which the notice then says.
   * `which` names the result where there are several.
   */
  const saveParquet = async (result: ResultSet, path: string, part: string, which: string | undefined): Promise<void> => {
    const problem = (text: string): void => dispatch({ type: 'notice', notice: { text, error: true } })
    const found = (): QueryTab | undefined =>
      state().tabs.find((candidate) => candidate.results.some((other) => other.key === result.key))
    let tab = found()
    if (!tab) return problem('These results are no longer there. Run the query again.')
    if (result.source === undefined) {
      return problem('Only the result of a query can be saved as Parquet, because DuckDB runs it again to write the file. Save this one as CSV or JSON.')
    }
    // The query runs again in the window's database, which a switch of it that is under way
    // decides: it is waited for, and the database it left the window in is taken, which the
    // state may not have yet. Meanwhile the window may have been closed or run something else.
    let moved: string | undefined
    if (switches.pending(tab.id)) {
      moved = (await switches.settled(tab.id)).name
      tab = found()
      if (!tab) return problem('These results are no longer there. Run the query again.')
    }
    if (isBusy(tab)) {
      return problem('This query window is busy. Save the results as Parquet when it has finished.')
    }
    const runId = crypto.randomUUID()
    dispatch({ type: 'exporting', tabId: tab.id, runId, now: Date.now() })
    try {
      const saved = await engine.request<ExportResult>({
        type: 'exportParquet',
        tabId: tab.id,
        runId,
        source: result.source,
        path,
        part,
        database: moved ?? tab.database,
        file: moved === undefined || sameName(moved, tab.database) ? tab.databaseFile : undefined
      })
      // One that warns names the file without its path, which is in the tooltip, so that the bar
      // has room for the warning, and stays until the next action so that it is not missed.
      const warns = !saved.cancelled && (saved.retyped?.length ?? 0) > 0
      const notice: Notice = warns
        ? { text: parquetNotice(saved, fileName(path), which), detail: path, error: false, stays: true }
        : { text: parquetNotice(saved, namedInFolder(path), which), error: false }
      dispatch({ type: 'notice', notice })
    } catch (error) {
      failed(`Could not save ${which ?? 'the results'} to "${fileName(path)}"`, error, path, part)
    } finally {
      dispatch({ type: 'exporting', tabId: tab.id, runId: null })
    }
  }

  /** Saves a result to a file the user is asked for, as the kind of file its name says. */
  const save = async (result: ResultSet | undefined): Promise<void> => {
    if (!result) {
      dispatch({ type: 'notice', notice: { text: 'There are no results to save. Run a query first.', error: true } })
      return
    }
    if (!result.done) {
      dispatch({ type: 'notice', notice: { text: 'The query is still running. Save the results when it has finished.', error: true } })
      return
    }
    // Held on to here, so the rows stay the same if the query window runs something else meanwhile.
    const rows = rowStore.get(result.key) ?? []
    const tab = state().tabs.find(({ results }) => results.some(({ key }) => key === result.key))
    const number = tab && resultNumber(tab.results.findIndex(({ key }) => key === result.key), tab.results.length, tab.status === 'running')
    const which = number && resultText(number)
    let target: { id: number | null; path: string; part?: string } | null
    try {
      target = await api.startExport(tab ? resultsFileName(tab, number?.number) : 'results.csv', number)
    } catch (error) {
      failed(`Could not save ${which ?? 'the results'}`, error)
      return
    }
    if (!target) return
    const format = formatOf(target.path)
    const { id } = target
    if (format === 'parquet' || id === null) {
      const part = target.part ?? `${target.path}.part`
      try {
        await saveParquet(result, target.path, part, which)
      } finally {
        api.parquetDone(part)
      }
      return
    }
    try {
      await api.writeExport(id, exportStart(format, result.columns))
      for (let from = 0; from < rows.length; from += EXPORT_CHUNK_ROWS) {
        const to = Math.min(rows.length, from + EXPORT_CHUNK_ROWS)
        await api.writeExport(id, exportRows(format, result.columns, rows, from, to))
      }
      await api.writeExport(id, exportEnd(format))
      await api.endExport(id, true)
    } catch (error) {
      await api.endExport(id, false).catch(() => {})
      failed(`Could not save ${which ?? 'the results'} to "${fileName(target.path)}"`, error, target.path)
      return
    }
    const short = result.truncated ? 'truncated' : result.partial ? 'partial' : undefined
    // One that warns is told as in `saveParquet`.
    const notice: Notice = short
      ? { text: savedNotice(rows.length, fileName(target.path), short, which), detail: target.path, error: false, stays: true }
      : { text: savedNotice(rows.length, namedInFolder(target.path), undefined, which), error: false }
    dispatch({ type: 'notice', notice })
  }

  return { save }
}
