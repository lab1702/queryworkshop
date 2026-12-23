/**
 * Looking, before a database file is opened, whether DuckDB can take in the .wal file beside it. That has what was
 * committed and is not in the database file yet, and DuckDB plays it back as it opens the file. One that is of another
 * copy of the database, as after restoring a backup next to the .wal file that was there, can fail in the middle of
 * that with an error of the kind after which DuckDB refuses all else: every other database would be lost to the user
 * with it, along with what is only in memory. So it is tried first where nothing else is.
 */
import { statSync } from 'node:fs'
import { DuckDBInstance } from '@duckdb/node-api'
import { errorText } from '../shared/text'

/** What DuckDB answers every statement with once an error has made it give up on all its databases. */
const INVALIDATED = /database has been invalidated because of a previous fatal error/i

/** The kinds of errors that DuckDB can give up after. */
const FATAL_KIND = /\b(?:INTERNAL|FATAL) Error:/

/** Whether an error says that DuckDB has given up on all its databases, and runs nothing more until it is started again. */
export const saysInvalidated = (error: string): boolean => INVALIDATED.test(error)

/** Whether an error may have made DuckDB give up. Whether it has is for DuckDB to say: see `EngineSession.isInvalidated`. */
export const mayInvalidate = (error: string): boolean => FATAL_KIND.test(error) || saysInvalidated(error)

/** Whether a file is there and has something in it. */
function hasContent(path: string): boolean {
  try {
    return statSync(path).size > 0
  } catch {
    return false
  }
}

/**
 * Throws where opening the database file `path` would have DuckDB give up for the .wal file beside it. `attach` gives the
 * ATTACH it is to be opened with, for a database that is opened read-only and so changes neither file. That is run in a
 * DuckDB of its own, which is closed again before this resolves: neither file is locked by then.
 *
 * Every other failure, such as a file that another program has locked, is left for the ATTACH itself to come to.
 *
 * A .wal file is read twice for this. DuckDB writes one out once it has 16 MB, so few are large, and which could fail
 * this way depends on the version that wrote them, which only their undocumented first bytes say.
 */
export async function checkWal(path: string, attach: string): Promise<void> {
  const wal = `${path}.wal`
  if (!hasContent(wal)) return
  const instance = await DuckDBInstance.create(':memory:')
  try {
    const connection = await instance.connect()
    try {
      await connection.run(attach)
    } finally {
      connection.closeSync()
    }
  } catch (error) {
    if (mayInvalidate(errorText(error))) throw new Error(refusal(path, wal))
  } finally {
    instance.closeSync()
  }
}

const refusal = (path: string, wal: string): string =>
  `"${path}" was not opened, as the changes in the .wal file beside it do not fit it. ` +
  'That file is most likely of another copy of the database, such as the one that was there before a backup was put back. ' +
  `Neither file was changed. To open the database without those changes, move "${wal}" to another folder, and open the database again.`
