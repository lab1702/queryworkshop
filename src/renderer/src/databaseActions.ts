import { fileName, isDataFile } from '../../shared/files'
import { quotedName, sameName } from '../../shared/names'
import type { AttachResult, LostTrigger, RunStatus } from '../../shared/protocol'
import type { DatabaseActions } from './components/ObjectExplorer'
import type { OpenMode } from './databaseOpening'
import type { Databases } from './databases'
import type { FileOpening } from './fileOpening'
import { uncommittedNames, whyNotClosed } from './openTransactions'
import type { Page } from './page'
import { errorText } from './problems'
import { noteDatabase, noteRecent } from './recent'
import type { QueryRuns } from './runs'
import { STORAGE_FULL, detachedNotice, refreshedNotice, savedMemoryNotice } from './state/notices'
import { samePath } from './state/paths'

/** What the menus of the Object Explorer do, and those of File that open a database. */
export function databaseActions(
  page: Page,
  databases: Databases,
  { openQueryWindow }: Pick<QueryRuns, 'openQueryWindow'>,
  files: Pick<FileOpening, 'openFiles'>
): DatabaseActions {
  const { state, dispatch, failed, api, engine } = page

  /** Asks for a database file and opens it. */
  const openDatabase = async (mode: OpenMode): Promise<void> => {
    const tabId = state().activeId
    const path = await api.chooseDatabase(mode === 'create' ? 'create' : 'open')
    if (path === null) return
    // DuckDB would attach a CSV, JSON or Parquet file as a database in memory with views on it, and what is made there
    // would go with the app. Nobody who picks one asks for that: its rows are shown, as Open shows them.
    if (mode !== 'create' && isDataFile(path)) return files.openFiles([path], tabId)
    const request = databases.openFor(tabId)
    const { notice } = await databases.attach(path, mode, request)
    await databases.endOpenFor(request)
    dispatch({ type: 'notice', notice })
  }

  return {
    open: (mode) => void openDatabase(mode),
    refresh: () => {
      engine.request({ type: 'refreshCatalog' }).then(
        () => {
          // Not over what the query window in front is busy with, which is said for as long as it is.
          const tab = state().tabs.find(({ id }) => id === state().activeId)
          if (tab?.status === 'running' || tab?.exporting) return
          dispatch({ type: 'notice', notice: refreshedNotice(uncommittedNames(state().tabs)) })
        },
        (error: unknown) => failed('Could not refresh Object Explorer', error)
      )
    },
    newQuery: (database) => dispatch({ type: 'newTab', id: crypto.randomUUID(), database }),
    saveToFile: async (name) => {
      const path = await api.chooseMemoryFile(name)
      if (path === null) return
      // What a transaction has not committed no other connection sees, and so neither does the copy.
      // Of one that has failed there is nothing left to commit.
      const open = state().tabs.filter((tab) => tab.transaction && !tab.transactionFailed).map((tab) => tab.title.replace(/[\r\n]/g, ' '))
      try {
        const result = await engine.request<AttachResult>(() => ({
          type: 'attach',
          path,
          readOnly: false,
          create: true,
          unavailable: databases.reserved()
        }))
        databases.show(result.name)
        // Without a copy the file is an empty database, in the way of trying again under the same name.
        const ended = async (status: RunStatus | 'stopped', copied: string): Promise<void> => {
          const problem = (text: string, why?: string): void =>
            dispatch({ type: 'notice', notice: { text, detail: why === undefined ? path : `${path}\n${why}`, error: true } })
          if (status === 'ok' || status === 'stopped') noteDatabase(path, result.path, result.readOnly)
          if (status === 'ok') {
            // Asked for also where the page knows of none: what it knows can be old, and what is lost here is lost for good.
            const lost = await engine
              .request<LostTrigger[]>({ type: 'copyTriggers', from: name, to: result.name })
              .catch((error: unknown) => errorText(error))
            const { tabs, activeId } = state()
            const left = tabs.filter((tab) => sameName(tab.database, name)).length
            const front = tabs.find(({ id }) => id === activeId)
            // The window of the copy is done, though the state still has it running until the page is next drawn.
            const busy = front?.id !== copied && (front?.status === 'running' || (front?.exporting ?? null) !== null)
            dispatch({ type: 'notice', notice: savedMemoryNotice({ name, path, left, open, lost }, !busy) })
            return
          }
          if (status === 'stopped') {
            return problem(`The database engine stopped before the copy to "${fileName(path)}" was done. The new file is still there, and may be empty.`)
          }
          const nothing = `Nothing was saved to "${fileName(path)}": the copy ${status === 'cancelled' ? 'was cancelled' : 'failed, as Messages says'}.`
          try {
            const left = await engine.request<string | null>({ type: 'detach', name: result.name, discard: result.path })
            dispatch({ type: 'databaseDetached', name: result.name, home: state().engine.database || 'memory' })
            problem(`${nothing} The new file ${left === null ? 'was' : 'could not be'} deleted.`, left ?? undefined)
          } catch (error) {
            const attached = state().catalog.some((database) => database.path !== null && samePath(database.path, result.path))
            if (attached) noteDatabase(path, result.path, result.readOnly)
            const why = whyNotClosed(error, state().tabs, 'detaching', result.name)
            problem(`${nothing} The new file is still there${attached ? ', and open' : ''}.`, why)
          }
        }
        // Run in a query window, where it can be seen and cancelled, and says what went wrong.
        const triggers = state().catalog.some((database) => sameName(database.name, name) && database.objects.some((object) => object.triggers))
        const sql =
          '-- Copies the in-memory database to the new database file. What you change in memory after this is not in the file.\n' +
          (triggers ? '-- DuckDB leaves out the triggers: Query Workshop makes them again in the file once this is done.\n' : '') +
          (open.length > 0 ? `-- Not copied: what is not committed yet in the open transaction of ${open.join(', ')}.\n` : '') +
          `COPY FROM DATABASE ${quotedName(name)} TO ${quotedName(result.name)};\n`
        const kept = openQueryWindow(sql, result.name, true, (status, tabId) => void ended(status, tabId))
        if (!kept) dispatch({ type: 'notice', notice: STORAGE_FULL })
        else if (open.length > 0) {
          const text = 'What an open transaction has not committed is not copied. Commit it and save again to have it in a file.'
          dispatch({ type: 'notice', notice: { text, detail: open.join('\n'), error: false, stays: true } })
        }
      } catch (error) {
        failed(`Could not create "${fileName(path)}"`, error, path)
      }
    },
    script: async (action, database, object) => {
      try {
        const sql = await engine.request<string>({
          type: 'script',
          action,
          database,
          schema: object.schema,
          name: object.name
        })
        // Looking at data runs at once, as in SSMS; a script waits to be read first.
        const kept = openQueryWindow(`${sql}\n`, database, action === 'selectTop' || action === 'summarize')
        if (!kept) dispatch({ type: 'notice', notice: STORAGE_FULL })
      } catch (error) {
        failed(`Could not script "${object.schema}.${object.name}"`, error)
      }
    },
    scriptMacro: async (action, database, macro) => {
      try {
        const { schema, name, table } = macro
        const sql = await engine.request<string>({ type: 'scriptMacro', action, database, schema, name, table })
        // Every script of a macro waits to be read: a call has values to fill in first.
        const kept = openQueryWindow(`${sql}\n`, database, false)
        if (!kept) dispatch({ type: 'notice', notice: STORAGE_FULL })
      } catch (error) {
        failed(`Could not script "${macro.schema}.${macro.name}"`, error)
      }
    },
    scriptPart: async (action, database, part) => {
      const shown = part.kind === 'schema' ? part.name : `${part.schema}.${part.name}`
      try {
        const sql = await engine.request<string>({ type: 'scriptPart', action, database, ...part })
        const kept = openQueryWindow(`${sql}\n`, database, false)
        if (!kept) dispatch({ type: 'notice', notice: STORAGE_FULL })
      } catch (error) {
        failed(`Could not script "${shown}"`, error)
      }
    },
    detach: async (name) => {
      const entry = state().catalog.find((database) => database.name === name)
      const inMemory = entry?.path === null
      const tables = entry?.objects.filter(({ kind }) => kind === 'table').length ?? 0
      if (inMemory && tables > 0 && !(await api.confirmDetach(name, tables))) return
      try {
        await engine.request({ type: 'detach', name })
        // The query windows in it stay in it, and run nothing until it is back or they are given another database.
        const left = state().tabs.filter((tab) => sameName(tab.database, name)).length
        dispatch({ type: 'notice', notice: detachedNotice(name, left, inMemory) })
      } catch (error) {
        failed(`Could not detach "${name}"`, whyNotClosed(error, state().tabs, 'detaching', name))
      }
    },
    retry: async (database) => {
      try {
        const { name, path, readOnly } = database
        const result = await engine.request<AttachResult>({ type: 'attach', path, readOnly, create: false, alias: name })
        databases.show(result.name)
        const text = `Opened "${result.name}"${result.readOnly ? ' read-only' : ''}.`
        dispatch({ type: 'notice', notice: { text, error: false } })
      } catch (error) {
        failed(`Could not open "${database.name}"`, error, database.path)
      }
    },
    forget: (database) => databases.forget(database.path),
    showInFolder: (path) =>
      void api.showInFolder(path).catch((error: unknown) => failed(`Could not open the folder of "${fileName(path)}"`, error, path)),
    setReadOnly: async (name, readOnly) => {
      const file = state().catalog.find((entry) => entry.name === name)?.path
      const why = await databases.reopen(name, readOnly)
      if (why !== null) return failed(`Could not reopen "${name}"`, why, ...(file ? [file] : []))
      // Open Recent opens it as it was last open, and this is how it is open now.
      const path = state().catalog.find((entry) => entry.name === name)?.path
      if (path) {
        noteRecent(path, 'database', readOnly)
        databases.chooseReadOnly(path, readOnly)
      }
      const text = `"${name}" is now open ${readOnly ? 'read-only' : 'read-write'}.`
      dispatch({ type: 'notice', notice: { text, error: false } })
    }
  }
}
