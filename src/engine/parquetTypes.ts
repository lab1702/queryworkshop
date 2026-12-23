/** The types a result is saved as in a Parquet file, which cannot hold all of DuckDB's as they are. */
import { DuckDBTypeId } from '@duckdb/node-api'
import type { DuckDBConnection, DuckDBPreparedStatement, DuckDBType } from '@duckdb/node-api'
import { quotedName as ident } from '../shared/names'
import type { ExportResult } from '../shared/protocol'
import { columnTypes, typeHas, typeLabel, typeText } from './columnTypes'
import { literal } from './text'

/** The whole numbers too wide for any type of Parquet's that DuckDB writes them as. */
const WIDE_INTEGER_TYPES: ReadonlySet<DuckDBTypeId> = new Set([DuckDBTypeId.HUGEINT, DuckDBTypeId.UHUGEINT])

/** The types DuckDB would lose digits of in a Parquet file, which are written there as others: see `parquetType`. */
const RECAST_TYPES: ReadonlySet<DuckDBTypeId> = new Set([...WIDE_INTEGER_TYPES, DuckDBTypeId.INTERVAL])

/** The coordinate system DuckDB's Parquet writer gives a GEOMETRY column that has none. */
const PARQUET_DEFAULT_CRS = 'OGC:CRS84'

/**
 * Whether a column a Parquet file holds as another type than the result had
 * still has the type it had. Parquet has GEOMETRY, and DuckDB writes one with
 * no coordinate system as one in the default system, which reads back named so.
 */
function keptInParquet(type: DuckDBType, saved: DuckDBType): boolean {
  return (
    type.typeId === DuckDBTypeId.GEOMETRY &&
    type.alias === undefined &&
    type.crs === undefined &&
    saved.typeId === DuckDBTypeId.GEOMETRY &&
    saved.alias === undefined &&
    saved.crs === PARQUET_DEFAULT_CRS
  )
}

/**
 * A type as it is asked of DuckDB for a Parquet file. DuckDB writes a HUGEINT
 * or UHUGEINT there as a DOUBLE, which keeps some sixteen of its digits. A
 * DECIMAL(38,0) keeps them all, and Parquet holds that as it is. Parquet's own
 * INTERVAL counts whole milliseconds and takes no negative ones, so an INTERVAL
 * is written as its text, which DuckDB casts back to the same INTERVAL.
 */
function parquetType(type: DuckDBType): string {
  return typeText(type, ({ typeId }) => {
    if (WIDE_INTEGER_TYPES.has(typeId)) return 'DECIMAL(38,0)'
    return typeId === DuckDBTypeId.INTERVAL ? 'VARCHAR' : undefined
  })
}

/**
 * The COPY that writes the result of the query `sql` to the Parquet file `target`, prepared, and the names and types of the
 * result's columns. `widened` is whether it has a whole number in it that is written as a DECIMAL.
 */
export async function prepareCopy(
  connection: DuckDBConnection,
  sql: string,
  target: string
): Promise<{ prepared: DuckDBPreparedStatement; names: string[]; types: DuckDBType[]; widened: boolean }> {
  const unreadable = 'This result cannot be saved as Parquet: its query could not be read as one statement.'
  // The columns of the result, to know which of them Parquet cannot hold as they are.
  const asked = await connection.extractStatements(sql).catch(() => null)
  if (asked?.count !== 1) throw new Error(unreadable)
  const query = await asked.prepare(0)
  let names: string[]
  let types: DuckDBType[]
  try {
    // Where DuckDB cannot say what they are before the query is run, it is saved as it is.
    types = columnTypes(query) ?? []
    names = types.map((_, index) => query.columnName(index))
  } finally {
    query.destroySync()
  }
  // DuckDB writes a HUGEINT to Parquet as a DOUBLE, and so does every sum of BIGINTs lose digits
  // without a word. Such a column is written as a DECIMAL instead, which keeps them all. A number
  // of more than 38 digits does not fit one: DuckDB then refuses the cast, and nothing is saved.
  // An INTERVAL would lose what it has below a millisecond the same way, and is written as text.
  // Columns are taken by their place, since two of a result may have the same name.
  const widened = types.some((type) => typeHas(type, WIDE_INTEGER_TYPES))
  const recast = types.some((type) => typeHas(type, RECAST_TYPES))
  const columns = types.map((type, index) =>
    typeHas(type, RECAST_TYPES)
      ? `CAST(#${index + 1} AS ${parquetType(type)}) AS ${ident(names[index])}`
      : `#${index + 1} AS ${ident(names[index])}`
  )
  // The line break ends a comment the query may close with.
  const select = recast ? `SELECT ${columns.join(', ')} FROM (${sql}\n)` : sql
  const extracted = await connection.extractStatements(`COPY (${select}\n) TO ${literal(target)} (FORMAT parquet, USE_TMP_FILE false)`)
  if (extracted.count !== 1) throw new Error(unreadable)
  return { prepared: await extracted.prepare(0), names, types, widened }
}

/** A column of a saved Parquet file that is of another type there than in the result. */
export type RetypedColumn = NonNullable<ExportResult['retyped']>[number]

/** The columns a Parquet file just written holds as another type than the result had. None when the file cannot be asked. */
export async function retypedColumns(
  connection: DuckDBConnection,
  file: string,
  names: string[],
  types: DuckDBType[]
): Promise<RetypedColumn[]> {
  try {
    // Prepared only, which reads what the file says of itself and none of its rows.
    const prepared = await connection.prepare(`SELECT * FROM system.main.read_parquet(${literal(file)})`)
    try {
      const saved = columnTypes(prepared)
      if (saved?.length !== types.length) return []
      return types.flatMap((type, index): RetypedColumn[] => {
        // By the names the window gives the column: a JSON inside a struct is JSON in the file as well.
        const [from, to] = [typeLabel(type), typeLabel(saved[index])]
        return from === to || keptInParquet(type, saved[index]) ? [] : [{ column: names[index], from, to }]
      })
    } finally {
      prepared.destroySync()
    }
  } catch {
    return []
  }
}
