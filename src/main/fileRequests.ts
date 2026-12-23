/** The dialogs the page asks for, and the script files it has read and written. */
import { basename, parse } from 'node:path'
import type { BrowserWindow, Dialog, MessageBoxOptions } from 'electron'
import { nameOnLine } from '../shared/closing'
import { DATA_EXTENSIONS, OPENABLE_EXTENSIONS, databaseFileName, isDataFile } from '../shared/files'
import { quotedName, sameName } from '../shared/names'
import { isFileStamp, isTextEncoding } from '../shared/protocol'
import type { CloseAnswer, FileStamp, TextFile, WriteOutcome } from '../shared/protocol'
import { notAllowed } from './fromPage'
import type { FromPage } from './fromPage'
import { realPath, saveDialogPath } from './paths'
import {
  confirmSaveDetail,
  fileIsGone,
  fileIsMissing,
  fileStamp,
  overwriteQuestion,
  readTextFile,
  saveForPage
} from './textFiles'

/** The dialogs of the system, as Electron shows them. */
export type Dialogs = Pick<Dialog, 'showMessageBox' | 'showOpenDialog' | 'showSaveDialog'>

const DATABASE_FILTERS = [
  { name: 'DuckDB Database', extensions: ['duckdb', 'db', 'ddb'] },
  { name: 'All Files', extensions: ['*'] }
]
/** For opening one, where a data file is shown as Open shows it. */
const OPEN_DATABASE_FILTERS = [DATABASE_FILTERS[0], { name: 'Data Files', extensions: [...DATA_EXTENSIONS] }, DATABASE_FILTERS[1]]
const SQL_FILTER = { name: 'SQL Files', extensions: ['sql'] }

/** Save, Don't Save or Cancel, asked before a query window with changes closes. */
type SaveAnswer = 'save' | 'discard' | 'cancel'
/** What to do about a file that has changed since the query window last had it. */
type OverwriteAnswer = 'overwrite' | 'reload' | 'cancel'

export function answerFileRequests(page: FromPage, dialog: Dialogs): void {
  const none = (): null => null

  /**
   * Asks a question with a button for each of `ways`, and gives what goes with the one chosen. The last is the way
   * out: Escape gives it, and so does Enter, unless `enter` says which button that is.
   */
  const choose = async <T>(
    window: BrowserWindow,
    box: Pick<MessageBoxOptions, 'type' | 'message' | 'detail'>,
    ways: [string, T][],
    enter = ways.length - 1
  ): Promise<T> => {
    const { response } = await dialog.showMessageBox(window, {
      ...box,
      buttons: ways.map(([label]) => label),
      defaultId: enter,
      cancelId: ways.length - 1,
      noLink: true
    })
    return (ways[response] ?? ways.at(-1)!)[1]
  }

  // The page asks for a file; only a path the user picked in the dialog goes back.
  page.answer<string | null>('dialog:database', none, async (window, mode) => {
    if (mode === 'create') {
      const result = await dialog.showSaveDialog(window, {
        title: 'New Database',
        buttonLabel: 'Create',
        defaultPath: 'database.duckdb',
        filters: DATABASE_FILTERS
      })
      if (result.canceled || !result.filePath) return null
      // The system's dialog may have asked whether to replace a file that is there, but a
      // database is never replaced here, and opening the old one instead would not be what was asked.
      if ((await fileStamp(result.filePath)) !== null) {
        await dialog.showMessageBox(window, {
          type: 'warning',
          message: `${basename(result.filePath)} already exists.`,
          detail: 'New Database does not replace a file, and nothing was changed. Give the new database a name that is not taken, or use Open Database to open this one.',
          buttons: ['OK'],
          noLink: true
        })
        return null
      }
      return result.filePath
    }
    const result = await dialog.showOpenDialog(window, {
      title: 'Open Database',
      properties: ['openFile'],
      filters: OPEN_DATABASE_FILTERS
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const [path] = result.filePaths
    // A data file is opened as Open opens it, by its real name. A database gets that from DuckDB.
    return isDataFile(path) ? realPath(path) : path
  })

  page.answer<string | null>('dialog:memoryFile', none, async (window, name) => {
    const database = typeof name === 'string' ? name : 'memory'
    const result = await dialog.showSaveDialog(window, {
      title: `Save ${database} to Database File`,
      buttonLabel: 'Save',
      defaultPath: databaseFileName(database),
      filters: DATABASE_FILTERS
    })
    if (result.canceled || !result.filePath) return null
    if ((await fileStamp(result.filePath)) === null) return result.filePath
    // Not replaced, for the reason New Database does not. Whoever saves for a second time is told how to go on.
    const file = basename(result.filePath)
    // The name the file is opened under: with a number where it is that of the database in memory, as the name suggested is.
    const own = parse(file).name
    const opened = sameName(own, database) ? `${own}_2` : own
    // Always in quotes: a plain name can be a reserved word, as order is.
    const table = (of: string): string => `${quotedName(of)}.t`
    await dialog.showMessageBox(window, {
      type: 'warning',
      message: `${file} already exists.`,
      detail:
        'Save to Database File always makes a new file, and nothing was changed. Give it a name that is not taken.\n\n' +
        `To add a table to this file instead, use Open Database to open it, and run CREATE TABLE ${table(opened)} AS FROM ${table(database)} ` +
        'with the name of the table in place of t. ' +
        // Not known here: another database may have that name already, and the file is then given another.
        'If Object Explorer shows the file under another name than that of the file, use the one it shows.',
      buttons: ['OK'],
      noLink: true
    })
    return null
  })

  page.answer<string[]>(
    'dialog:open',
    () => [],
    async (window) => {
      const result = await dialog.showOpenDialog(window, {
        title: 'Open',
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: 'SQL, Data and Database Files', extensions: [...OPENABLE_EXTENSIONS] },
          SQL_FILTER,
          { name: 'All Files', extensions: ['*'] }
        ]
      })
      // By their real names: the page knows a script open in a window by its path.
      return result.canceled ? [] : result.filePaths.map(realPath)
    }
  )

  page.answer<string | null>('dialog:saveScript', none, async (window, suggestedName) => {
    const result = await dialog.showSaveDialog(window, {
      title: 'Save As',
      defaultPath: saveDialogPath(suggestedName, 'query.sql'),
      filters: [SQL_FILTER, { name: 'All Files', extensions: ['*'] }]
    })
    // By its real name, so that the page sees whether another query window has the file open.
    return result.canceled || !result.filePath ? null : realPath(result.filePath)
  })

  // Told when an earlier save left the file incomplete: not saving then leaves it so. Told too when the file is gone or emptied.
  page.answer<SaveAnswer>(
    'dialog:confirmSave',
    () => 'cancel',
    (window, name, incomplete, lost) =>
      choose(
        window,
        {
          type: 'question',
          message: `Save changes to ${typeof name === 'string' ? name : 'this file'}?`,
          detail: confirmSaveDetail(incomplete === true, lost)
        },
        [['Save', 'save'], ["Don't Save", 'discard'], ['Cancel', 'cancel']],
        0
      )
  )

  // Asked as closing the app is asked, for the one query window, with what closing it would lose.
  // Cancel is what Enter and Escape give: neither a commit nor a rollback can be taken back.
  page.answer<CloseAnswer>(
    'dialog:confirmClose',
    () => 'cancel',
    async (window, name, warnings, mayCommit) => {
      const ways: [string, CloseAnswer][] =
        mayCommit === true
          ? [['Commit and Close', 'commit'], ['Roll Back and Close', 'close'], ['Cancel', 'cancel']]
          : [['Close', 'close'], ['Cancel', 'cancel']]
      const lines = Array.isArray(warnings) ? warnings.filter((line): line is string => typeof line === 'string') : []
      const message = `Close ${typeof name === 'string' ? name : 'this query window'}?`
      return choose(window, { type: 'warning', message, detail: lines.join('\n') }, ways)
    }
  )

  // Of a database that is only in memory. Cancel is what Enter and Escape give, as it cannot be taken back.
  page.answer<boolean>(
    'dialog:confirmDetach',
    () => false,
    async (window, name, tables) => {
      const one = tables === 1
      const box = {
        type: 'warning' as const,
        message: `Detach ${typeof name === 'string' ? nameOnLine(name) : 'this database'}?`,
        detail:
          `It is only in memory, and its ${one || typeof tables !== 'number' ? 'table is' : `${tables.toLocaleString('en-US')} tables are`} lost when it is detached. ` +
          `To keep ${one ? 'it' : 'them'}, choose Save to Database File on its right-click menu first.`
      }
      return choose(window, box, [['Detach', true], ['Cancel', false]])
    }
  )

  // For a query that does not stop. Cancel is what Enter and Escape give, as what goes with the engine does not come back.
  page.answer<boolean>(
    'dialog:confirmRestartEngine',
    () => false,
    async (window, warnings) => {
      const lines = Array.isArray(warnings) ? warnings.filter((line): line is string => typeof line === 'string') : []
      return choose(window, { type: 'warning', message: 'Restart the database engine?', detail: lines.join('\n') }, [
        ['Restart', true],
        ['Cancel', false]
      ])
    }
  )

  // Either text may be the one to keep, so neither goes without a click: Cancel is what Enter and Escape give.
  page.answer<OverwriteAnswer>(
    'dialog:confirmOverwrite',
    () => 'cancel',
    (window, name, unfinished) =>
      choose(window, { type: 'warning', ...overwriteQuestion(typeof name === 'string' ? name : 'This file', unfinished === true) }, [
        ['Overwrite', 'overwrite'],
        ['Reload from Disk', 'reload'],
        ['Cancel', 'cancel']
      ])
  )

  page.answer<boolean>(
    'file:gone',
    () => false,
    async (_window, path) => typeof path === 'string' && fileIsGone(path)
  )

  page.answer<boolean>(
    'file:missing',
    () => false,
    async (_window, path) => typeof path === 'string' && fileIsMissing(path)
  )

  // Script files are read and written at the path the page gives. The page can
  // already reach any file through DuckDB itself (read_text, COPY ... TO), so
  // limiting these to paths picked in a dialog would protect nothing.
  page.answer<TextFile & { path: string }>('file:read', notAllowed, async (_window, path) => {
    if (typeof path !== 'string') return notAllowed()
    const file = await readTextFile(path)
    // With the file's real name, which a dropped file or one kept from an earlier session may not be known by.
    return { ...file, path: realPath(path) }
  })

  page.answer<FileStamp | null>('file:stamp', none, async (_window, path) =>
    typeof path === 'string' ? fileStamp(path) : null
  )

  page.answer<WriteOutcome>('file:write', notAllowed, async (window, path, text, encoding, expected) => {
    if (typeof path !== 'string' || typeof text !== 'string' || !isTextEncoding(encoding)) return notAllowed()
    // Without a stamp it is not known how the file should look, and it is written as it always was.
    return saveForPage(window.webContents.session, path, text, encoding, isFileStamp(expected) ? expected : undefined)
  })
}
