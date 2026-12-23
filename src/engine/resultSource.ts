/** What a result was produced under, compared with what holds as it is saved by running its query again. */
import { createHash } from 'node:crypto'
import { StatementType } from '@duckdb/node-api'
import type { DuckDBConnection, Json } from '@duckdb/node-api'
import { foldName, sameName } from '../shared/names'
import { firstWord } from '../shared/plans'
import type { CellValue, ResultSource } from '../shared/protocol'
import type { ConnectionProfiling } from './profiling'
import { rowsOf } from './rows'
import type { ScriptRun } from './runs'
import { takesFromSequence } from './statements'
import { literal } from './text'

/**
 * The settings, other than the time zone, under which the same query can give other rows, in
 * another order, under other names, or read another file: a result is saved as Parquet only
 * while they are as they were when it was produced. Named as DuckDB lists them. Some hold for
 * every connection of the database, so another query window can change them.
 */
const RESULT_SETTINGS = [
  'Calendar',
  'binary_as_string',
  'default_collation',
  'default_null_order',
  'default_order',
  'disable_timestamptz_casts',
  'enable_geoparquet_conversion',
  'file_search_path',
  'home_directory',
  'ieee_floating_point_ops',
  'integer_division',
  'order_by_non_integer_literal',
  'preserve_identifier_case',
  'preserve_insertion_order',
  'scalar_subquery_error_on_multiple_rows'
]

/** A setting's name and its value, null when it has none, as `sharedState` lists them. */
type SettingValue = [string, string | null]

/**
 * A setting's value as DuckDB takes it, which is not always as it shows it: a name in any case, and
 * ASC for the ASCENDING that default_order is shown as until it is first set. Paths are as written.
 */
function settingValue(name: string, value: string): string {
  if (name === 'file_search_path' || name === 'home_directory') return value
  return value.toUpperCase().replace(/^(ASC|DESC)ENDING$/, '$1')
}

/**
 * Throws, saying which and how to put it back, when one of the settings a result was produced
 * under has another value now. One that is not there now came with an extension and is left be.
 */
function refuseChangedSetting(before: SettingValue[], now: SettingValue[]): void {
  const values = new Map(now)
  const same = (name: string, a: string | null, b: string | null): boolean =>
    a === b || (a !== null && b !== null && settingValue(name, a) === settingValue(name, b))
  const shown = (value: string | null): string => (value === null ? 'nothing' : literal(value))
  for (const [name, value] of before) {
    if (!values.has(name) || same(name, value, values.get(name) ?? null)) continue
    throw new Error(
      `This result was produced with ${name} set to ${shown(value)}, and it is now ${shown(values.get(name) ?? null)}. ` +
        `Run ${value === null ? `RESET ${name}` : `SET ${name} = ${literal(value)}`} in this query window, ` +
        'or run the query again, before saving it as Parquet.'
    )
  }
}

/**
 * Throws when a name that stood for a database as the result was produced stands for another
 * one now: one detached and another attached under its name, which the query would read in its
 * place. One that is not attached now cannot be read, and is left for the query to fail on.
 */
function refuseChangedDatabase(before: [string, string][], now: [string, string][]): void {
  const databases = new Map(now.map(([name, what]) => [foldName(name), what]))
  for (const [name, what] of before) {
    const current = databases.get(foldName(name))
    if (current === undefined || current === what) continue
    throw new Error(
      `Since this result was produced, the database ${name} has been detached and another attached under its name, ` +
        'which the query would read in its place if it reads from it. Run the query again before saving it as Parquet.'
    )
  }
}

/** Under what a connection's queries are run, kept with each result and compared again as it is saved. */
export class ResultConditions {
  /**
   * The temporary macros of each tab's connection, as `temporaryObjects` last found them; forgotten
   * when a statement that may change them runs there. Only that connection sees them, and finding
   * them means listing all of DuckDB's own functions too, which takes a while.
   */
  private readonly temporaryMacros = new WeakMap<DuckDBConnection, string[]>()

  constructor(private readonly profiling: ConnectionProfiling) {}

  /** For a statement about to run that may change the connection's temporary macros. */
  forgetMacros(connection: DuckDBConnection): void {
    this.temporaryMacros.delete(connection)
  }

  /**
   * What a query was run under, by which it can be run again to save its result; undefined for a statement
   * that cannot be. Not so what DuckDB turns into a query itself, as it does a PRAGMA; and anything else
   * might change something. `drop` is as in `send` of session.ts.
   */
  async sourceOf(
    script: ScriptRun,
    type: StatementType,
    text: string | undefined,
    drop: boolean
  ): Promise<ResultSource | undefined> {
    const { connection } = script
    if (text === undefined || type !== StatementType.SELECT || firstWord(text) === 'pragma') {
      // Only another kind of statement can have changed where queries look for their tables.
      script.surroundings = undefined
      return undefined
    }
    script.surroundings ??= {
      context: await this.context(connection),
      temporary: await this.temporaryObjects(connection),
      variables: await this.variables(connection)
    }
    const { context, temporary, variables } = script.surroundings
    if (context === null || temporary === null || variables === null) return undefined
    // Asked for every query, since another query window can change these meanwhile. The time zone too:
    // a SET GLOBAL TimeZone in another window changes it for every connection that has not set its own.
    // Not the zone the grid is written in, which is not asked for a result without a TIMESTAMPTZ;
    // a query that casts one to a DATE depends on the zone all the same.
    const shared = await this.sharedState(connection)
    const timeZone = await this.timeZone(connection)
    if (shared === null) return undefined
    return {
      sql: text,
      ...(!drop || takesFromSequence(text) ? { changes: true } : {}),
      context,
      ...(timeZone !== null ? { timeZone } : {}),
      ...(temporary !== '' ? { temporary } : {}),
      ...(variables !== '' ? { variables } : {}),
      ...shared
    }
  }

  /**
   * Throws, saying what has changed, where the connection is no longer as it was when `source` was produced. The first
   * that differs is the one the user is told of.
   */
  async refuseChanged(connection: DuckDBConnection, source: ResultSource): Promise<void> {
    // Run somewhere else, the query could read another table of the same name. This also
    // refuses a window that a detach under way has moved since the save was asked for.
    const context = await this.context(connection)
    // DuckDB's names are the same whatever their case, and current_database() echoes the spelling USE
    // was given: `USE SALES` and the window's own `USE "sales".main` are the same place.
    if (context === null || !sameName(context, source.context)) {
      throw new Error(
        `This result is from ${source.context}, and the query window is now in ${context ?? 'a failed transaction'}. ` +
          'Go back there, or run the query again, before saving it as Parquet.'
      )
    }
    // Run in another time zone, the same query can give other instants, dates and hours: a TIMESTAMPTZ
    // written without an offset, a cast to one, and the date or hour of one all depend on it.
    const zone = source.timeZone === undefined ? null : await this.timeZone(connection)
    if (source.timeZone !== undefined && zone !== source.timeZone) {
      throw new Error(
        `This result was produced in the time zone ${source.timeZone}, and the query window is now in ${zone ?? 'one it cannot say'}. ` +
          `Run SET TimeZone = '${source.timeZone.replaceAll("'", "''")}' there, or run the query again, before saving it as Parquet.`
      )
    }
    // DuckDB looks for a name among the window's temporary objects first, so one made since under the name
    // of a table, view or macro the query read would be read in its place; and one the query read that is
    // gone now leaves another of its name to be read.
    if ((await this.temporaryObjects(connection)) !== (source.temporary ?? '')) {
      throw new Error(
        'Since this result was produced, temporary tables, views or macros have been made, replaced or dropped in this ' +
          'query window, and the query could now read other ones than it did. Run the query again before saving it as Parquet.'
      )
    }
    // getvariable() reads what the variable holds now, which a later statement of the same script may have set.
    if ((await this.variables(connection)) !== (source.variables ?? '')) {
      throw new Error(
        'Since this result was produced, variables have been set or reset with SET VARIABLE in this query window, ' +
          'and the query could now give other rows than it did. Run the query again before saving it as Parquet.'
      )
    }
    if (source.settings !== undefined || source.databases !== undefined) {
      const now = await this.sharedState(connection)
      if (now === null) throw new Error('The query window cannot say what its settings are now. Run the query again before saving it as Parquet.')
      if (source.settings !== undefined) refuseChangedSetting(JSON.parse(source.settings), JSON.parse(now.settings))
      if (source.databases !== undefined) refuseChangedDatabase(JSON.parse(source.databases), JSON.parse(now.databases))
    }
  }

  /**
   * Where the connection looks for a table named without its schema: its
   * database and schema as `database.schema`, followed by the search path when
   * that names more schemas than the one. Null when the connection cannot say.
   */
  private async context(connection: DuckDBConnection): Promise<string | null> {
    try {
      // Nothing but DuckDB's own functions, named in full, and the names put together here: a function or
      // an operator named otherwise is looked up along the search path, where a macro of the database the
      // connection is in comes before DuckDB's own. As VALUES, which is not profiled.
      const reader = await connection.runAndReadAll(
        "VALUES (system.main.current_database(), system.main.current_schema(), system.main.current_setting('search_path'))"
      )
      const [database, schema, path] = reader.getRows()[0]
      const place = `${String(database)}.${String(schema)}`
      // The path of a connection in one schema is that schema, or nothing at all.
      return typeof path === 'string' && path.includes(',') ? `${place} (search path ${path})` : place
    } catch {
      return null
    }
  }

  /** How far each temporary sequence of the connection has got. */
  async temporarySequences(connection: DuckDBConnection): Promise<string> {
    // DuckDB's own function, named in full: a table macro of that name in the database the connection is in
    // would otherwise answer in its place. Sorted here, since ordering is looked up along the search path too.
    const reader = await connection.runAndReadAll(
      'SELECT schema_name, sequence_name, last_value FROM system.main.duckdb_sequences() WHERE temporary'
    )
    return JSON.stringify((reader.getRowsJson() as CellValue[][]).map((row) => JSON.stringify(row)).sort())
  }

  /**
   * The connection's temporary tables, views and macros, each with DuckDB's number for it, which one
   * replaced under the same name does not keep: '' when it has none, null when it cannot say. Asked
   * as a query is recorded to be run again, and before it is; unprofiled, so that this lookup's profile
   * does not take the place of the user's query's in a file of theirs.
   */
  async temporaryObjects(connection: DuckDBConnection): Promise<string | null> {
    // DuckDB's own functions, named in full, for the reason `context` gives; and sorted here, since
    // ordering is looked up along the search path too.
    const read = async (sql: string): Promise<string[]> => (await rowsOf(connection, sql)).map((row) => JSON.stringify(row))
    try {
      return await this.profiling.unprofiled(connection, async () => {
        const objects = await read(
          `SELECT 'table', schema_name, table_name, table_oid FROM system.main.duckdb_tables() WHERE database_name = 'temp'
           UNION ALL
           SELECT 'view', schema_name, view_name, view_oid FROM system.main.duckdb_views() WHERE database_name = 'temp'`
        )
        let macros = this.temporaryMacros.get(connection)
        if (macros === undefined) {
          macros = await read(
            `SELECT 'macro', schema_name, function_name, function_oid FROM system.main.duckdb_functions() WHERE database_name = 'temp'`
          )
          this.temporaryMacros.set(connection, macros)
        }
        const all = [...objects, ...macros].sort()
        return all.length > 0 ? JSON.stringify(all) : ''
      })
    } catch {
      return null
    }
  }

  /**
   * What the connection's variables, set with SET VARIABLE, hold: '' when it has none, null when it
   * cannot say. A digest, since a variable may hold a long list and this goes with every result.
   * Unprofiled, for the reason `temporaryObjects` gives.
   */
  private async variables(connection: DuckDBConnection): Promise<string | null> {
    try {
      // DuckDB's own function, named in full, and sorted here, for the reasons `temporaryObjects` gives.
      const reader = await this.profiling.unprofiled(connection, () =>
        connection.runAndReadAll('SELECT name, value, type FROM system.main.duckdb_variables()')
      )
      const all = (reader.getRowsJson() as Json[][]).map((row) => JSON.stringify(row)).sort()
      return all.length > 0 ? createHash('sha256').update(JSON.stringify(all)).digest('base64') : ''
    } catch {
      return null
    }
  }

  /**
   * What a query depends on that another query window can change as well as this one: the settings
   * of RESULT_SETTINGS, some of which hold for every connection, and what each attached name stands
   * for, which a window can detach and attach another file under. A database is known by its file,
   * so that one opened again from the same file, as Reopen does, is still the same; and one in
   * memory by DuckDB's number for it. Null when the connection cannot say. Unprofiled, for the
   * reason `temporaryObjects` gives.
   */
  private async sharedState(connection: DuckDBConnection): Promise<{ settings: string; databases: string } | null> {
    try {
      return await this.profiling.unprofiled(connection, async () => {
        // Picked out here, as the queries name nothing but DuckDB's own functions, for the reason `context` gives.
        const settings = (await rowsOf(connection, 'SELECT name, value FROM system.main.duckdb_settings()')).filter(([name]) =>
          RESULT_SETTINGS.includes(String(name))
        ) as SettingValue[]
        // The system and temporary catalogs cannot be detached, and the temporary one is the connection's own.
        const databases = (await rowsOf(connection, 'SELECT database_name, database_oid, path, type FROM system.main.duckdb_databases()'))
          .filter(([name]) => name !== 'system' && name !== 'temp')
          .map(([name, oid, path, type]): [string, string] => [
            String(name),
            typeof path === 'string' && path !== '' ? `${String(type)} ${path}` : `#${String(oid)}`
          ])
        return { settings: JSON.stringify(settings), databases: JSON.stringify(databases) }
      })
    } catch {
      return null
    }
  }

  /** The time zone the connection writes a TIMESTAMPTZ in, which a script may SET. Null when it cannot say. */
  async timeZone(connection: DuckDBConnection): Promise<string | null> {
    try {
      const reader = await connection.runAndReadAll("VALUES (system.main.current_setting('TimeZone'))")
      const zone = reader.getRows()[0][0]
      return typeof zone === 'string' ? zone : null
    } catch {
      return null
    }
  }
}
