/** The types a result is saved as in a Parquet file, which cannot hold all of DuckDB's as they are. */
import { DuckDBArrayType, DuckDBListType, DuckDBMapType, DuckDBStructType, DuckDBTypeId, DuckDBUnionType } from '@duckdb/node-api'
import type { DuckDBConnection, DuckDBType } from '@duckdb/node-api'
import { quotedName as ident } from '../shared/names'
import type { ExportResult } from '../shared/protocol'
import { columnTypes, typeLabel, typeName } from './columnTypes'
import { literal } from './text'

/** The whole numbers too wide for any type of Parquet's that DuckDB writes them as. */
export const WIDE_INTEGER_TYPES: ReadonlySet<DuckDBTypeId> = new Set([DuckDBTypeId.HUGEINT, DuckDBTypeId.UHUGEINT])

/** The types DuckDB would lose digits of in a Parquet file, which are written there as others: see `parquetType`. */
export const RECAST_TYPES: ReadonlySet<DuckDBTypeId> = new Set([...WIDE_INTEGER_TYPES, DuckDBTypeId.INTERVAL])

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
export function parquetType(type: DuckDBType): string {
  if (WIDE_INTEGER_TYPES.has(type.typeId)) return 'DECIMAL(38,0)'
  if (type.typeId === DuckDBTypeId.INTERVAL) return 'VARCHAR'
  if (type instanceof DuckDBListType) return `${parquetType(type.valueType)}[]`
  if (type instanceof DuckDBArrayType) return `${parquetType(type.valueType)}[${type.length}]`
  if (type instanceof DuckDBStructType) {
    // The fields of a row(...) have no names, and DuckDB takes no empty one.
    if (type.isTuple) return `TUPLE(${type.entryTypes.map(parquetType).join(', ')})`
    return `STRUCT(${type.entryNames.map((name, index) => `${ident(name)} ${parquetType(type.entryTypes[index])}`).join(', ')})`
  }
  if (type instanceof DuckDBMapType) return `MAP(${parquetType(type.keyType)}, ${parquetType(type.valueType)})`
  if (type instanceof DuckDBUnionType) {
    return `UNION(${type.memberTags.map((tag, index) => `${ident(tag)} ${parquetType(type.memberTypes[index])}`).join(', ')})`
  }
  return typeName(type)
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
