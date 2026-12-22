/** What a result was produced under, compared with what holds as it is saved by running its query again. */
import { foldName } from '../shared/names'
import { literal } from './text'

/**
 * The settings, other than the time zone, under which the same query can give other rows, in
 * another order, under other names, or read another file: a result is saved as Parquet only
 * while they are as they were when it was produced. Named as DuckDB lists them. Some hold for
 * every connection of the database, so another query window can change them.
 */
export const RESULT_SETTINGS = [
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
export type SettingValue = [string, string | null]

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
export function refuseChangedSetting(before: SettingValue[], now: SettingValue[]): void {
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
export function refuseChangedDatabase(before: [string, string][], now: [string, string][]): void {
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
