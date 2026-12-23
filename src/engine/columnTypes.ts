/** What the engine asks of a DuckDB type: where it has numbers, what it is called, and what is in it. */
import { DuckDBArrayType, DuckDBListType, DuckDBMapType, DuckDBStructType, DuckDBTypeId, DuckDBUnionType } from '@duckdb/node-api'
import type { DuckDBPreparedStatement, DuckDBType } from '@duckdb/node-api'
import { quotedName as ident } from '../shared/names'
import type { NumberShape } from '../shared/protocol'

export const NUMERIC_TYPES = new Set<DuckDBTypeId>([
  DuckDBTypeId.TINYINT,
  DuckDBTypeId.SMALLINT,
  DuckDBTypeId.INTEGER,
  DuckDBTypeId.BIGINT,
  DuckDBTypeId.HUGEINT,
  DuckDBTypeId.UTINYINT,
  DuckDBTypeId.USMALLINT,
  DuckDBTypeId.UINTEGER,
  DuckDBTypeId.UBIGINT,
  DuckDBTypeId.UHUGEINT,
  DuckDBTypeId.FLOAT,
  DuckDBTypeId.DOUBLE,
  DuckDBTypeId.DECIMAL,
  DuckDBTypeId.BIGNUM
])

/** Where a type has numbers in it, and JSON, however deeply nested. */
export function numberShape(type: DuckDBType): NumberShape | undefined {
  // A JSON value nested in a list or struct is known only by this: the type of the whole says VARCHAR of it.
  if (type.alias === 'JSON') return 'json'
  if (NUMERIC_TYPES.has(type.typeId)) return 'number'
  if (type instanceof DuckDBListType || type instanceof DuckDBArrayType) {
    const list = numberShape(type.valueType)
    return list && { list }
  }
  if (type instanceof DuckDBStructType) {
    // The fields of an unnamed struct, as row(...) makes one, are all called ''. Such a struct
    // arrives as a list of its fields, so its numbers are listed by their place in that.
    const fields = type.entryNames.flatMap((name, i): [string, NumberShape][] => {
      const shape = numberShape(type.entryTypes[i])
      return shape ? [[type.isTuple ? String(i) : name, shape]] : []
    })
    return fields.length > 0 ? { struct: Object.fromEntries(fields) } : undefined
  }
  if (type instanceof DuckDBMapType) {
    const key = numberShape(type.keyType)
    const value = numberShape(type.valueType)
    return key || value ? { map: { key, value } } : undefined
  }
  if (type instanceof DuckDBUnionType) {
    const members = type.memberTags.flatMap((tag, i): [string, NumberShape][] => {
      const member = type.memberTypes[i]
      const shape = member && numberShape(member)
      return shape ? [[tag, shape]] : []
    })
    return members.length > 0 ? { union: Object.fromEntries(members) } : undefined
  }
  return undefined
}

/** Whether a type is one of `ids`, or has one of them in it, however deep. */
export function typeHas(type: DuckDBType, ids: ReadonlySet<DuckDBTypeId>): boolean {
  if (ids.has(type.typeId)) return true
  if (type instanceof DuckDBListType || type instanceof DuckDBArrayType) return typeHas(type.valueType, ids)
  if (type instanceof DuckDBStructType) return type.entryTypes.some((entry) => typeHas(entry, ids))
  if (type instanceof DuckDBMapType) return typeHas(type.keyType, ids) || typeHas(type.valueType, ids)
  if (type instanceof DuckDBUnionType) return type.memberTypes.some((member) => typeHas(member, ids))
  return false
}

/**
 * The column types of a prepared statement. Null where DuckDB does not know
 * them until the statement is run: a PIVOT takes its columns from the data,
 * and a parameter without a value has no type. The library throws for those.
 */
export function columnTypes(prepared: DuckDBPreparedStatement): DuckDBType[] | null {
  try {
    return Array.from({ length: prepared.columnCount }, (_, index) => prepared.columnType(index))
  } catch {
    return null
  }
}

/**
 * A type as the library writes it, but with the types in it written out by themselves, however deep: `own` gives the text
 * of one that is to be written otherwise. A named type such as JSON says VARCHAR of itself, and is written by its name.
 */
export function typeText(type: DuckDBType, own: (type: DuckDBType) => string | undefined): string {
  const text = own(type)
  if (text !== undefined) return text
  const part = (inner: DuckDBType): string => typeText(inner, own)
  if (type instanceof DuckDBListType) return `${part(type.valueType)}[]`
  if (type instanceof DuckDBArrayType) return `${part(type.valueType)}[${type.length}]`
  if (type instanceof DuckDBStructType && type.entryNames.length > 0) {
    // The fields of a row(...) have no names, and DuckDB takes no empty one.
    if (type.isTuple) return `TUPLE(${type.entryTypes.map(part).join(', ')})`
    return `STRUCT(${type.entryNames.map((name, index) => `${ident(name)} ${part(type.entryTypes[index])}`).join(', ')})`
  }
  if (type instanceof DuckDBMapType) return `MAP(${part(type.keyType)}, ${part(type.valueType)})`
  if (type instanceof DuckDBUnionType) {
    return `UNION(${type.memberTags.map((tag, index) => `${ident(tag)} ${part(type.memberTypes[index])}`).join(', ')})`
  }
  return type.alias ?? String(type)
}

/**
 * A column's type as the window shows it: a named type by its name, also inside a list, struct, map, array or union,
 * where the library writes VARCHAR of a JSON: JSON[] would read as VARCHAR[].
 */
export function typeLabel(type: DuckDBType): string {
  return typeText(type, ({ alias }) => alias)
}
