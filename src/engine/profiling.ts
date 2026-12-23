/**
 * The profiling settings of the query windows' connections: Query Workshop's own use of them, for actual
 * plans, and keeping its lookups out of what the user has DuckDB write.
 */
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { DuckDBConnection } from '@duckdb/node-api'
import type { CellValue } from '../shared/protocol'
import { errorText } from '../shared/text'
import { discard, isOwnFolder } from './tempFiles'
import { literal } from './text'

/** Where a connection writes profiles for actual plans, and the settings to put back. */
interface ProfilesTaken {
  path: string
  mode: string | null
  output: string
  coverage: string | null
}

export class ConnectionProfiling {
  /** The connections that are writing profiles for actual plans. */
  private readonly taken = new WeakMap<DuckDBConnection, ProfilesTaken>()
  /**
   * The user's profiling switch on each connection, as last read or set: the enable_profiling setting, null
   * when off. Forgotten when a statement of the user's may change it. Kept because asking for it is a query
   * like any other, and under profiling_coverage = 'all' DuckDB writes a profile even of that one, in the
   * place of the profile of the user's query; turning the switch off and on again writes none.
   */
  private readonly modes = new WeakMap<DuckDBConnection, string | null>()
  /**
   * The folder those files are written in, made when first needed and deleted on close. A profile holds
   * the text of the query, and DuckDB makes its files readable by everyone; on Linux the temporary
   * folder is shared by all users. A folder made by mkdtemp is open to its owner alone (0700).
   * Kept with what it was when made, to tell it from another folder later made under its name.
   */
  private folder?: { path: string; made: Stats }

  /** Whether the connection is writing profiles for actual plans. */
  isOn(connection: DuckDBConnection): boolean {
    return this.taken.has(connection)
  }

  /**
   * Has DuckDB write what each query on the connection really did to a file,
   * and gives the file's path. Throws when the settings cannot be changed, as
   * in a failed transaction.
   */
  async start(connection: DuckDBConnection): Promise<string> {
    // An earlier run may not have been able to put the settings back.
    await this.stop(connection)
    if (this.taken.has(connection)) throw new Error('the settings of this query window cannot be changed right now.')
    // The user's own profiling may be on, and its file is theirs. Their switch is turned off first, which
    // DuckDB writes no profile of: under profiling_coverage = 'all' it would write one even of the VALUES
    // that reads the other settings, in the place of the profile of the user's last query.
    const mode = await this.mode(connection)
    if (mode !== null) await connection.run('RESET enable_profiling')
    this.modes.delete(connection)
    let path: string
    try {
      const reader = await connection.runAndReadAll(
        "VALUES (system.main.current_setting('profiling_output'), system.main.current_setting('profiling_coverage'))"
      )
      const [output, coverage] = reader.getRowsJson()[0] as CellValue[]
      path = this.newPath()
      this.taken.set(connection, {
        path,
        mode,
        output: typeof output === 'string' ? output : '',
        coverage: typeof coverage === 'string' ? coverage : null
      })
    } catch (error) {
      // Nothing else has been changed yet.
      if (mode !== null) await connection.run(`SET enable_profiling = ${literal(mode)}`).catch(() => undefined)
      throw error
    }
    // The user's own file may not go with JSON, which DuckDB refuses; so the file is let go of first.
    await connection.run('RESET profiling_output')
    // Under 'all', the queries Query Workshop asks between the user's statements, and the SETs here and in
    // `move`, would each have a profile written, and that would be shown as a statement's plan.
    await connection.run("SET profiling_coverage = 'select'")
    await connection.run("SET enable_profiling = 'json'")
    await connection.run(`SET profiling_output = ${literal(path.replaceAll('\\', '/'))}`)
    this.modes.set(connection, 'json')
    return path
  }

  /**
   * Has DuckDB write the profiles of the connection to a new file, and
   * gives its path. For when the file it wrote to could not be deleted, which
   * leaves that file behind, or its folder has been taken away. Throws when
   * the file cannot be made or the setting cannot be changed.
   */
  async move(connection: DuckDBConnection): Promise<string> {
    const profiling = this.taken.get(connection)
    if (!profiling) throw new Error('actual plans are not being taken in this query window.')
    // A temporary folder that cannot be written to makes this throw.
    const path = this.newPath()
    await connection.run(`SET profiling_output = ${literal(path.replaceAll('\\', '/'))}`)
    profiling.path = path
    return path
  }

  /**
   * Whether the folder of profiles is gone, or is not the one made, as after something cleaning the
   * temporary folder took it away. DuckDB would then fail a statement it had run, for want of a place
   * to write its profile.
   */
  folderGone(): boolean {
    return !this.folder || !isOwnFolder(this.folder)
  }

  /**
   * Whether DuckDB failed a statement only for want of writing its profile, which it writes once the
   * statement has run: the statement did what it does, and only its plan is missing. The error names
   * the file, whose name is the connection's alone.
   */
  unwritten(connection: DuckDBConnection, error: unknown): boolean {
    const profiling = this.taken.get(connection)
    return profiling !== undefined && errorText(error).includes(basename(profiling.path))
  }

  /**
   * Puts the profiling settings back as they were before `start`.
   * When that fails, as it does in a failed transaction, it is left for the
   * tab's next run: for the ROLLBACK in it, or else for its end.
   */
  async stop(connection: DuckDBConnection): Promise<void> {
    const before = this.taken.get(connection)
    if (!before) return
    // The user's switch: profiling of their own on, or not. Not PRAGMA disable_profiling for off: that
    // leaves JSON as the format, and an EXPLAIN ANALYZE of the user's would answer in it for as long
    // as the query window lives.
    const restoreMode = (): Promise<unknown> =>
      before.mode !== null
        ? connection.run(`SET enable_profiling = ${literal(before.mode)}`)
        : connection.run('RESET enable_profiling')
    // Last: a coverage of 'all' put back any sooner would have DuckDB write a profile of the SETs after it.
    const restoreCoverage = (): Promise<unknown> =>
      before.coverage !== null
        ? connection.run(`SET profiling_coverage = ${literal(before.coverage)}`)
        : connection.run('RESET profiling_coverage')
    this.modes.delete(connection)
    try {
      // First the file: DuckDB refuses a format that does not go with the file's extension, both
      // when the file is set and when the format is. It takes any file while the format is
      // 'no_output', and keeps the file when the format is set after it or reset; so the user's
      // file is set under that format, and their own switch is put back only then.
      await connection.run('RESET profiling_output')
      // Also with profiling off: a file may be named for it before it is turned on.
      if (before.output !== '') {
        await connection.run("SET enable_profiling = 'no_output'")
        await connection.run(`SET profiling_output = ${literal(before.output)}`)
      }
      await restoreMode()
      await restoreCoverage()
    } catch {
      try {
        // In a failed transaction nothing can be set, and this fails as well: it is left for the
        // tab's ROLLBACK or its next run. Anything else that went wrong must not keep the tab from
        // having actual plans ever again; so the switch alone is put back, and the file let go of.
        await connection.run('RESET profiling_output')
        await restoreMode()
        // Not a reason to keep the tab from having actual plans either.
        await restoreCoverage().catch(() => undefined)
      } catch {
        return
      }
    }
    this.modes.set(connection, before.mode)
    this.taken.delete(connection)
    discard(before.path)
  }

  /**
   * Runs a query of Query Workshop's own on a tab's connection with the user's
   * profiling, if they have turned it on, off meanwhile. DuckDB keeps the
   * profile of the last query only: left on, what is asked of the connection
   * after every run would take the place of the profile of the user's query.
   * Where the switch cannot be turned off, as in a failed transaction, the
   * query is run all the same, and fails there as it would have.
   *
   * Under the default profiling_coverage DuckDB writes no profile for a VALUES
   * of functions, which is why what else is asked of a connection between the
   * user's queries is written as one; under 'all' it writes one for anything.
   */
  async unprofiled<T>(connection: DuckDBConnection, task: () => Promise<T>): Promise<T> {
    let mode: string | null
    try {
      mode = await this.mode(connection)
      // The switch alone: the file and the other profiling settings stay as the user made them. DuckDB
      // writes no profile of the RESET, nor of the SET that turns the switch on again, whatever the coverage.
      if (mode !== null) await connection.run('RESET enable_profiling')
    } catch {
      return task()
    }
    if (mode === null) return task()
    const on = mode
    // Off meanwhile: so a lookup made inside this one does not turn the switch on again when it is done.
    this.modes.set(connection, null)
    try {
      return await task()
    } finally {
      // Tried twice: a cancel that interrupts the first must not leave the user's profiling off.
      const restore = (): Promise<unknown> => connection.run(`SET enable_profiling = ${literal(on)}`)
      await restore()
        .catch(restore)
        .then(
          () => this.modes.set(connection, on),
          // Then it is asked again next time.
          () => this.modes.delete(connection)
        )
    }
  }

  /** For a statement that may change the user's switch: it is asked for again when it is next needed. */
  forgetMode(connection: DuckDBConnection): void {
    this.modes.delete(connection)
  }

  /** For a connection that is closed: deletes the file it was writing profiles to. */
  drop(connection: DuckDBConnection): void {
    const taken = this.taken.get(connection)
    if (taken) discard(taken.path)
    this.taken.delete(connection)
  }

  /** Deletes the folder of profiles, which hold the text of queries. */
  close(): void {
    // Not a folder of someone else's that took its name after something cleaning the temporary folder took it away.
    if (this.folder && isOwnFolder(this.folder)) discard(this.folder.path, true)
    this.folder = undefined
  }

  /**
   * The connection's enable_profiling setting, null when profiling is off. Asked of the connection only
   * when not known: a new connection has the default coverage, under which DuckDB writes no profile for a
   * VALUES, and after a statement of the user's that may have changed it this asks once.
   */
  private async mode(connection: DuckDBConnection): Promise<string | null> {
    const known = this.modes.get(connection)
    if (known !== undefined) return known
    const reader = await connection.runAndReadAll(`VALUES (system.main.current_setting('enable_profiling'))`)
    const value = reader.getRows()[0][0]
    const mode = typeof value === 'string' ? value : null
    this.modes.set(connection, mode)
    return mode
  }

  /** A new file for DuckDB to write the profiles of a query window to, in a folder only this user can read. */
  private newPath(): string {
    // Made again if something cleaning the temporary folder took it away meanwhile. That its name is
    // there is not enough: on Linux another user who saw the name may have made a folder of their own
    // under it since, open to them, and would read the profiles written there and could change them.
    if (!this.folder || !isOwnFolder(this.folder)) {
      const path = mkdtempSync(join(tmpdir(), `queryworkshop-profiles-${process.pid}-`))
      this.folder = { path, made: lstatSync(path) }
    }
    return join(this.folder.path, `${randomUUID()}.json`)
  }
}
