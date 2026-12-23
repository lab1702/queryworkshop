/** A database file with a .wal file beside it that is of another copy of it, which DuckDB cannot go on after opening. */
import { copyFileSync, readFileSync, rmSync } from 'node:fs'
import { DuckDBInstance } from '@duckdb/node-api'
import { quoted } from './engineSession'

/** Makes a database file with `table` in it. `unwritten` is run after that, and is left in the .wal file. */
async function make(path: string, table: string, unwritten?: string): Promise<void> {
  // A version of the file whose .wal does not say which file it is of. Nothing newer is needed to make one.
  const instance = await DuckDBInstance.create(':memory:')
  const connection = await instance.connect()
  try {
    await connection.run(`ATTACH ${quoted(path)} AS made (STORAGE_VERSION 'v1.0.0')`)
    await connection.run(`CREATE TABLE made.t(${table})`)
    await connection.run('CHECKPOINT made')
    if (unwritten === undefined) return
    await connection.run('PRAGMA disable_checkpoint_on_shutdown')
    await connection.run(unwritten)
  } finally {
    connection.closeSync()
    instance.closeSync()
  }
}

/** Makes such a pair at `path`: the changes in the .wal are of a table with fewer columns than the one in the file. */
export async function makeStaleWal(path: string): Promise<void> {
  const other = `${path}.other`
  await make(path, 'a int, b int')
  await make(other, 'a int', 'INSERT INTO made.t VALUES (2)')
  copyFileSync(`${other}.wal`, `${path}.wal`)
  for (const each of [other, `${other}.wal`]) rmSync(each)
}

/** Makes a database file whose last row is only in its .wal file, which is its own. */
export const makeOwnWal = (path: string): Promise<void> => make(path, 'a int', 'INSERT INTO made.t VALUES (2)')

/** The database file and its .wal file as they are. */
export const bytesOf = (path: string): Buffer[] => [readFileSync(path), readFileSync(`${path}.wal`)]
