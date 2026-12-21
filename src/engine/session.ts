import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import {
  DuckDBArrayType,
  DuckDBArrayValue,
  DuckDBBlobValue,
  DuckDBConnection,
  DuckDBDateValue,
  DuckDBDecimalValue,
  DuckDBGeometryValue,
  DuckDBInstance,
  DuckDBIntervalValue,
  DuckDBListType,
  DuckDBListValue,
  DuckDBMapType,
  DuckDBMapValue,
  DuckDBResult,
  DuckDBStructType,
  DuckDBStructValue,
  DuckDBStructVector,
  DuckDBTimestampMillisecondsValue,
  DuckDBTimestampSecondsValue,
  DuckDBTimestampTZNanosecondsValue,
  DuckDBTimestampTZValue,
  DuckDBTupleValue,
  DuckDBTypeId,
  DuckDBUnionType,
  DuckDBUnionValue,
  DuckDBVariantValue,
  JsonDuckDBValueConverter,
  LIST,
  ResultReturnType,
  StatementType,
  TIMESTAMPTZ,
  TIMESTAMPTZ_NS,
  VARIANT,
  listValue,
  version
} from '@duckdb/node-api'
import type { DuckDBDataChunk, DuckDBExtractedStatements, DuckDBPreparedStatement, DuckDBType, DuckDBValue, DuckDBValueConverter, Json } from '@duckdb/node-api'
import { checkReplaceable, finishFile } from '../main/finishFile'
import type { Batch } from '../shared/batches'
import { joinScript, scriptLine, scriptPlace, splitBatches, splitScript } from '../shared/batches'
import { PREVIEW_ROWS } from '../shared/files'
import { foldName, quotedName as ident, sameName } from '../shared/names'
import { estimateOf, firstWord, leadingWords, planFromExplain, planFromProfile, splitStatements, statementPieces } from '../shared/plans'
import type { StatementPiece } from '../shared/plans'
import { CONTINUED, sameTokens, scanSql, trimBlanks, withoutBlanks } from '../shared/tokens'
import type {
  AttachResult,
  CatalogDatabase,
  CatalogMacro,
  CatalogObject,
  CellValue,
  ColumnInfo,
  ExportResult,
  FormatResult,
  ResultSource,
  NumberShape,
  RunEvent,
  RunRequest,
  RunStatus,
  MacroParameter,
  MacroScriptAction,
  PieceLine,
  ScriptAction,
  ScriptPlace,
  Vocabulary
} from '../shared/protocol'

/** Rows kept per result set. Paging past this is future work; hitting it is reported. */
export const DEFAULT_ROW_LIMIT = 200_000

/** How often a cancelled run's query is interrupted again until it has ended: see `stoppable`. */
const INTERRUPT_AGAIN_MS = 10

const NUMERIC_TYPES = new Set<DuckDBTypeId>([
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
function numberShape(type: DuckDBType): NumberShape | undefined {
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

/** Below this a FLOAT has fewer bits, and numbers of far fewer than six digits can be the same FLOAT. */
const SMALLEST_NORMAL_FLOAT = 2 ** -126

/** A FLOAT and its bits, to tell a power of two by: the low 23 bits are then all zero. */
const floatBits = new Float32Array(1)
const floatBitsAsInteger = new Uint32Array(floatBits.buffer)

/**
 * A FLOAT as the number that reads the way the FLOAT does. DuckDB hands a FLOAT
 * over widened to a double, whose own digits are longer than the data's:
 * 0.1 comes as 0.10000000149011612. The number sent instead is the one with the
 * fewest digits that is still that same FLOAT.
 */
function floatAsShown(value: number): number {
  // Whole numbers this small are written out in full either way; zero keeps its sign.
  if (!Number.isFinite(value) || (Number.isInteger(value) && Math.abs(value) < 2 ** 24)) return value
  const size = Math.abs(value)
  const signed = (shown: number): number => (value < 0 ? -shown : shown)
  // This runs for every FLOAT of a result, lists of them included, so it tries as little
  // as it can: about 0.2 microseconds for a FLOAT that needs all its digits, measured
  // over two million random ones, where trying every length with its neighbours took 1.9.
  let digits = 1
  if (size >= SMALLEST_NORMAL_FLOAT) {
    // Numbers of six digits lie further apart than FLOATs do, so at most one of them is
    // this FLOAT, and it is the nearest: one try settles every shorter form. Number()
    // drops the zeros that pad it.
    const short = Number(size.toPrecision(6))
    if (Math.fround(short) === size) return signed(short)
    digits = 7
  }
  // Nine digits tell any two FLOATs apart, so this ends by then.
  for (; digits <= 9; digits++) {
    const nearest = Number(size.toPrecision(digits))
    if (Math.fround(nearest) === size) return signed(nearest)
    // Then the numbers next to the nearest, which only a power of two needs: its
    // neighbours are not equally far off, so the nearest may be another FLOAT where
    // the one on the other side is not.
    floatBits[0] = size
    if ((floatBitsAsInteger[0] & 0x7fffff) !== 0) continue
    const [mantissa, exponent] = size.toExponential(digits - 1).split('e')
    const whole = Number(mantissa.replace('.', ''))
    const scale = Number(exponent) - (digits - 1)
    const others = [Number(`${whole - 1}e${scale}`), Number(`${whole + 1}e${scale}`)]
    if (Math.abs(others[1] - size) < Math.abs(others[0] - size)) others.reverse()
    for (const shown of others) {
      if (Math.fround(shown) === size) return signed(shown)
    }
  }
  return value
}

/**
 * The library reads a struct out of a result by assigning each field to a
 * plain object. Assigned that way, a field called `__proto__` is no field: a
 * number or text is dropped, and a nested value becomes the object's prototype.
 * So a struct that has such a field is read here instead, with every field a
 * property of its own. Lists, maps, arrays and unions read the structs inside
 * them through this same method, which is why it is replaced and not gone around.
 * A VARIANT is not covered: the library decodes the objects inside one in code of
 * its own, and such a field in one is still lost.
 */
const libraryStructItem = DuckDBStructVector.prototype.getItem
DuckDBStructVector.prototype.getItem = function (this: DuckDBStructVector, itemIndex: number): DuckDBStructValue | null {
  const names = this.type.entryNames
  if (!names.includes('__proto__')) return libraryStructItem.call(this, itemIndex)
  if (!this.isItemValid(itemIndex)) return null
  return new DuckDBStructValue(Object.fromEntries(names.map((name, index) => [name, this.getItemValue(itemIndex, index)])))
}

/** The kinds of geometry DuckDB has, by the number each has in WKB, and what marks one that has Z, M or both. */
const GEOMETRY_KINDS = ['', 'POINT', 'LINESTRING', 'POLYGON', 'MULTIPOINT', 'MULTILINESTRING', 'MULTIPOLYGON', 'GEOMETRYCOLLECTION']
const GEOMETRY_DIMENSIONS = ['', ' Z', ' M', ' ZM']

/** A coordinate as DuckDB writes one: the fewest digits that are still that number, with an exponent below 1e-4 and from 1e16. */
function coordinateText(value: number): string {
  if (Number.isNaN(value)) return 'nan'
  if (!Number.isFinite(value)) return value < 0 ? '-inf' : 'inf'
  if (value === 0) return Object.is(value, -0) ? '-0' : '0'
  const [digits, exponent] = value.toExponential().split('e')
  const power = Number(exponent)
  // In this range JavaScript writes a number out in full too, with the same digits.
  if (power >= -4 && power < 16) return String(value)
  return `${digits}e${power < 0 ? '-' : '+'}${String(Math.abs(power)).padStart(2, '0')}`
}

/** A GEOMETRY, which comes as WKB, in the text DuckDB writes for it. Throws on bytes that are no geometry it knows. */
function geometryText(bytes: Uint8Array): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let at = 0
  // What a multi-geometry holds is written bare, without its kind: `within` is the code it must then have.
  const geometry = (within?: number): string => {
    const little = view.getUint8(at) === 1
    const code = view.getUint32(at + 1, little)
    at += 5
    const kind = code % 1000
    const dimensions = Math.floor(code / 1000)
    if (kind < 1 || kind > 7 || dimensions > 3 || (within !== undefined && code !== within)) throw new Error('Not a geometry.')
    const width = 2 + (dimensions === 0 ? 0 : dimensions === 3 ? 2 : 1)
    const point = (): string => {
      const coordinates: number[] = []
      for (let i = 0; i < width; i++, at += 8) coordinates.push(view.getFloat64(at, little))
      return coordinates.map(coordinateText).join(' ')
    }
    const list = (item: () => string): string => {
      const count = view.getUint32(at, little)
      at += 4
      // Every item takes bytes, so a count beyond what is left is no count.
      if (count > view.byteLength - at) throw new Error('Not a geometry.')
      if (count === 0) return 'EMPTY'
      const items: string[] = []
      for (let i = 0; i < count; i++) items.push(item())
      return `(${items.join(', ')})`
    }
    let body: string
    if (kind === 1) {
      const start = at
      const text = point()
      // A point of no coordinates is the empty one.
      let empty = true
      for (let i = 0; i < width; i++) empty &&= Number.isNaN(view.getFloat64(start + i * 8, little))
      body = empty ? 'EMPTY' : within === undefined ? `(${text})` : text
    } else if (kind === 2) body = list(point)
    else if (kind === 3) body = list(() => list(point))
    else if (kind === 7) body = list(() => geometry())
    else body = list(() => geometry(code - 3))
    return within === undefined ? `${GEOMETRY_KINDS[kind]}${GEOMETRY_DIMENSIONS[dimensions]} ${body}` : body
  }
  const text = geometry()
  if (at !== view.byteLength) throw new Error('Not a geometry.')
  return text
}

/**
 * A value inside a VARIANT. The library reads only the outermost with the type
 * it has there, and guesses at the rest from the values: a FLOAT in a list
 * would be taken for a DOUBLE and shown with the digits of one. Here each is
 * read by the type DuckDB recorded for it. The values of one VARIANT column are
 * not of one type, so the column cannot say where it has numbers; a whole
 * number or decimal is sent as a number where a number holds it exactly, and
 * as its digits in text only where one does not. A decimal loses the zeros it
 * ends in that way: kept as text for those, it would be saved to JSON as a
 * string beside the numbers of its own column.
 */
function variantCell(value: DuckDBValue, type: DuckDBType | undefined, converter: DuckDBValueConverter<Json>): Json {
  if (value === null) return null
  if (value instanceof DuckDBVariantValue) return variantCell(value.value, value.type ?? type, converter)
  if (value instanceof DuckDBListValue || value instanceof DuckDBArrayValue) {
    const of = type instanceof DuckDBListType || type instanceof DuckDBArrayType ? type.valueType : undefined
    return value.items.map((item) => variantCell(item, of, converter))
  }
  if (value instanceof DuckDBTupleValue) {
    const fields = type instanceof DuckDBStructType ? type.entryTypes : []
    return value.items.map((item, place) => variantCell(item, fields[place], converter))
  }
  if (value instanceof DuckDBStructValue) {
    const fields = type instanceof DuckDBStructType ? type : undefined
    return Object.fromEntries(
      Object.entries(value.entries).map(([name, field]): [string, Json] => [
        name,
        variantCell(field, fields?.entryTypes[fields.entryNames.indexOf(name)], converter)
      ])
    )
  }
  if (value instanceof DuckDBMapValue) {
    const [keys, values] = type instanceof DuckDBMapType ? [type.keyType, type.valueType] : []
    return value.entries.map((entry) => ({ key: variantCell(entry.key, keys, converter), value: variantCell(entry.value, values, converter) }))
  }
  if (value instanceof DuckDBUnionValue) {
    const member = type instanceof DuckDBUnionType ? type.memberTypes[type.memberTags.indexOf(value.tag)] : undefined
    return { tag: value.tag, value: variantCell(value.value, member, converter) }
  }
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : String(value)
  if (value instanceof DuckDBDecimalValue) {
    const text = value.toString()
    const number = Number(text)
    // Compared without the zeros a number does not write. One it writes with an exponent stays text.
    const plain = text.includes('.') ? text.replace(/\.?0+$/, '') : text
    return String(number) === plain ? number : text
  }
  // Without a type recorded for it, the library's guess is what there is.
  if (type === undefined) return JsonDuckDBValueConverter(new DuckDBVariantValue(value), VARIANT, converter)
  return converter(value, type, converter)
}

/**
 * Values as they cross to the window: what JSON can hold, with a FLOAT as it
 * reads. It is handed on as the converter for nested values, so a FLOAT inside
 * a list, struct, map, array, union or VARIANT is treated the same.
 */
const cellConverter: DuckDBValueConverter<Json> = (value, type, converter) => {
  if (type.typeId === DuckDBTypeId.FLOAT && typeof value === 'number') {
    return JsonDuckDBValueConverter(floatAsShown(value), type, converter)
  }
  if (value instanceof DuckDBVariantValue) return variantCell(value, undefined, converter)
  // The library gives the bytes of one, written as it writes a BLOB. DuckDB writes it as WKT.
  if (value instanceof DuckDBGeometryValue) {
    try {
      return geometryText(value.bytes)
    } catch {
      // Bytes that could not be read are at least given as hex, which `unhex(...)::geometry` takes back.
      return Buffer.from(value.bytes).toString('hex').toUpperCase()
    }
  }
  // Left to the library, the values that stand for no end and no beginning come as dates of a far-off year.
  // It gets them right for the other kinds of timestamp.
  if (value instanceof DuckDBDateValue) {
    if (value.days === DuckDBDateValue.PosInf.days) return 'infinity'
    if (value.days === DuckDBDateValue.NegInf.days) return '-infinity'
  }
  if (value instanceof DuckDBTimestampSecondsValue) {
    if (value.seconds === DuckDBTimestampSecondsValue.PosInf.seconds) return 'infinity'
    if (value.seconds === DuckDBTimestampSecondsValue.NegInf.seconds) return '-infinity'
  }
  if (value instanceof DuckDBTimestampMillisecondsValue) {
    if (value.millis === DuckDBTimestampMillisecondsValue.PosInf.millis) return 'infinity'
    if (value.millis === DuckDBTimestampMillisecondsValue.NegInf.millis) return '-infinity'
  }
  // Built from its fields as pairs, where the library assigns them: a field called `__proto__` stays a field.
  // An object lists names that are whole numbers first, so those fields do not keep the order of the type.
  if (value instanceof DuckDBStructValue && type instanceof DuckDBStructType) {
    return Object.fromEntries(
      type.entryNames.map((name, index): [string, Json] => [
        name,
        converter(Object.hasOwn(value.entries, name) ? value.entries[name] : null, type.entryTypes[index], converter)
      ])
    )
  }
  // As DuckDB writes one, where the library gives its months, days and microseconds as an object.
  if (value instanceof DuckDBIntervalValue) return value.toString()
  // The library leaves a backslash byte as it is, so its text can stand for other bytes when cast back.
  if (value instanceof DuckDBBlobValue) return blobText(value.bytes)
  return JsonDuckDBValueConverter(value, type, converter)
}

/**
 * The bytes of a BLOB as DuckDB writes them when it casts one to VARCHAR, which
 * its cast back to BLOB reads as the same bytes: a byte that is not a printable
 * character, a quote or a backslash is written as `\xNN`, and the rest as they are.
 */
function blobText(bytes: Uint8Array): string {
  const parts: string[] = []
  for (const byte of bytes) {
    parts.push(
      byte <= 0x1f || byte === 0x22 || byte === 0x27 || byte === 0x5c || byte >= 0x7f
        ? `\\x${byte.toString(16).toUpperCase().padStart(2, '0')}`
        : String.fromCharCode(byte)
    )
  }
  return parts.join('')
}

/**
 * The library writes a TIMESTAMPTZ with one offset from UTC for every date, which
 * it takes from the clock of this process when it starts. That is neither the time
 * zone of the query window, which a script may SET, nor the offset that held on the
 * value's own date. Such values are written by DuckDB instead: see `zonedTexts`.
 * Where one is not, as inside a VARIANT, it is at least written in UTC and says so.
 */
DuckDBTimestampTZValue.timezoneOffsetInMinutes = 0

/** Whether a type is one of `ids`, or has one of them in it, however deep. */
function typeHas(type: DuckDBType, ids: ReadonlySet<DuckDBTypeId>): boolean {
  if (ids.has(type.typeId)) return true
  if (type instanceof DuckDBListType || type instanceof DuckDBArrayType) return typeHas(type.valueType, ids)
  if (type instanceof DuckDBStructType) return type.entryTypes.some((entry) => typeHas(entry, ids))
  if (type instanceof DuckDBMapType) return typeHas(type.keyType, ids) || typeHas(type.valueType, ids)
  if (type instanceof DuckDBUnionType) return type.memberTypes.some((member) => typeHas(member, ids))
  return false
}

/** TIMESTAMPTZ in both its precisions. */
const INSTANT_TYPES: ReadonlySet<DuckDBTypeId> = new Set([DuckDBTypeId.TIMESTAMP_TZ, DuckDBTypeId.TIMESTAMP_TZ_NS])
const hasInstant = (type: DuckDBType): boolean => typeHas(type, INSTANT_TYPES)

/** The whole numbers too wide for any type of Parquet's that DuckDB writes them as. */
const WIDE_INTEGER_TYPES: ReadonlySet<DuckDBTypeId> = new Set([DuckDBTypeId.HUGEINT, DuckDBTypeId.UHUGEINT])

/** The types DuckDB would lose digits of in a Parquet file, which are written there as others: see `parquetType`. */
const RECAST_TYPES: ReadonlySet<DuckDBTypeId> = new Set([...WIDE_INTEGER_TYPES, DuckDBTypeId.INTERVAL])

/** The TIMESTAMPTZ values of a result, by the number each is, with what DuckDB writes for it once that is known. */
interface Instants {
  micros: Map<bigint, string | null>
  nanos: Map<bigint, string | null>
}

/** Notes every TIMESTAMPTZ in a value, however deep. */
function collectInstants(value: DuckDBValue, into: Instants): void {
  if (value instanceof DuckDBTimestampTZValue) into.micros.set(value.micros, null)
  else if (value instanceof DuckDBTimestampTZNanosecondsValue) into.nanos.set(value.nanos, null)
  else if (value instanceof DuckDBListValue || value instanceof DuckDBArrayValue) {
    for (const item of value.items) collectInstants(item, into)
  } else if (value instanceof DuckDBStructValue) {
    for (const field of Object.values(value.entries)) collectInstants(field, into)
  } else if (value instanceof DuckDBTupleValue) {
    // An unnamed struct, as row(...) makes, is read as a tuple and not as a struct.
    for (const item of value.items) collectInstants(item, into)
  } else if (value instanceof DuckDBMapValue) {
    for (const entry of value.entries) {
      collectInstants(entry.key, into)
      collectInstants(entry.value, into)
    }
  } else if (value instanceof DuckDBUnionValue) collectInstants(value.value, into)
}

/** `cellConverter`, with every TIMESTAMPTZ as the text found for it. */
function zonedConverter(instants: Instants): DuckDBValueConverter<Json> {
  return (value, type, converter) => {
    if (value instanceof DuckDBTimestampTZValue) return instants.micros.get(value.micros) ?? value.toString()
    if (value instanceof DuckDBTimestampTZNanosecondsValue) return instants.nanos.get(value.nanos) ?? value.toString()
    return cellConverter(value, type, converter)
  }
}

/**
 * The statements that change data and can hand rows back of it, with RETURNING.
 * An EXECUTE is among them because it may be of one: DuckDB does not say of which.
 */
const CHANGING = new Set<StatementType>([
  StatementType.INSERT,
  StatementType.UPDATE,
  StatementType.DELETE,
  StatementType.MERGE_INTO,
  StatementType.EXECUTE
])

/** The words a query that changes data has in it, as `WITH added AS (INSERT INTO t ... RETURNING *) SELECT * FROM added` does. */
const CHANGING_WORDS = new Set(['insert', 'update', 'delete', 'merge', 'truncate'])

/**
 * Whether what is left of a statement's result can be thrown away unread. Not so where the statement may
 * change data: DuckDB takes back what a query changes when its result is closed before its last row is read.
 * Where the text is not known, or the statement is of another kind than a query, it may. A query does so only in
 * a WITH, where the word comes first in its brackets or after a WITH of its own; elsewhere it is a name.
 */
function droppable(type: StatementType, text: string | undefined): boolean {
  // MULTI is a statement with a PIVOT in it that has no IN list.
  if (type !== StatementType.SELECT && type !== StatementType.MULTI) return false
  if (text === undefined) return false
  const { tokens } = scanSql(text)
  return !tokens.some((token, index) => CHANGING_WORDS.has(token) && (tokens[index - 1] === '(' || tokens[index - 1] === ')'))
}

/** Whether a query takes the next number of a sequence, as far as its own text says. */
function takesFromSequence(text: string): boolean {
  if (!/nextval/i.test(text)) return false
  const { tokens } = scanSql(text)
  return tokens.some((token, index) => token === 'nextval' && tokens[index + 1] === '(')
}

/**
 * Whether a result that DuckDB says is of changed rows has a query's own rows. It says so of a query whose
 * first changing WITH has no RETURNING, as `WITH gone AS (DELETE FROM t) SELECT x FROM sales`, and of an EXECUTE
 * of one. What it changed is not counted then: the rows are the query's, all of them there, and the change is made.
 * An EXECUTE is told by its columns, as DuckDB does not say of what it is: a count is one BIGINT called Count.
 */
function queryThatChanged(type: StatementType, result: DuckDBResult): boolean {
  if (result.returnType !== ResultReturnType.CHANGED_ROWS) return false
  if (type === StatementType.SELECT) return true
  if (type !== StatementType.EXECUTE) return false
  return !(result.columnCount === 1 && result.columnName(0) === 'Count' && result.columnTypeId(0) === DuckDBTypeId.BIGINT)
}

/**
 * Whether a statement of a query window's own may put another database under `database`, the name of the one
 * the window is in, and leave the window in it. Only an ATTACH OR REPLACE of that name can: an ATTACH of a name
 * that is taken fails, or does nothing IF NOT EXISTS, and DuckDB will not DETACH a connection's own database.
 * A USE or a SET of the schema or search path to another name is taken for the window's choice whatever is
 * said here, and to the same name changes nothing. Where the statement's text, or the name it attaches under,
 * is not known, it may.
 */
function mayReplace(type: StatementType, text: string | undefined, database: string): boolean {
  if (type !== StatementType.ATTACH) return false
  if (text === undefined) return true
  const found = attachOptions(text)
  if (!found?.replace) return false
  const name = found.alias ?? (found.path === undefined ? undefined : attachedName(found.path))
  return name === undefined || sameName(name, database)
}

/**
 * The name DuckDB attaches a file under when it is given none: its file name up to the first dot, as for
 * sales.2024.duckdb, sales. Undefined for a path with a prefix, as md:, s3:// or sqlite: have, or :memory:,
 * which an extension or DuckDB may name otherwise.
 */
function attachedName(path: string): string | undefined {
  if (path.replace(/^[a-z]:/i, '').includes(':')) return undefined
  // Up to the first dot, as DuckDB takes it, passing over empty pieces: .hidden.duckdb is "hidden".
  const name = path
    .split(process.platform === 'win32' ? /[\\/]/ : /\//)
    .at(-1)!
    .split('.')
    .find((piece) => piece !== '')
  if (name === undefined) return undefined
  // DuckDB will not take the name of one of its own databases for a file, and adds _db to it.
  return /^(main|temp|system)$/i.test(name) ? `${name}_db` : name
}

/**
 * The statements that cannot make, replace or drop a temporary macro. Any other may, an EXECUTE
 * or an EXPLAIN ANALYZE of one say, and a ROLLBACK takes back one made in its transaction.
 */
const KEEPS_TEMPORARY_MACROS = new Set<StatementType>([
  StatementType.SELECT,
  StatementType.INSERT,
  StatementType.UPDATE,
  StatementType.DELETE,
  StatementType.MERGE_INTO,
  StatementType.COPY,
  StatementType.SET,
  StatementType.VARIABLE_SET,
  StatementType.ANALYZE,
  StatementType.VACUUM,
  StatementType.PREPARE,
  StatementType.ATTACH,
  StatementType.DETACH
])

/** The words that may come between CREATE, DROP or ALTER and the kind of object it is of. */
const BEFORE_KIND = new Set(['create', 'drop', 'alter', 'or', 'replace', 'temp', 'temporary', 'unique', 'persistent'])

/**
 * The kinds of object a CREATE, DROP or ALTER of which cannot make, replace or drop a macro. A CREATE
 * SCHEMA makes an empty one. Not a DROP SCHEMA ... CASCADE, which drops the macros in it: DuckDB makes
 * no schema in the temporary catalog but its main, which cannot be dropped, but that may change.
 */
const NOT_MACROS: Partial<Record<StatementType, Set<string>>> = {
  [StatementType.CREATE]: new Set(['table', 'view', 'sequence', 'index', 'type', 'secret', 'schema']),
  [StatementType.DROP]: new Set(['table', 'view', 'sequence', 'index', 'type', 'secret']),
  [StatementType.ALTER]: new Set(['table', 'view', 'sequence'])
}

/**
 * Whether a statement may make, replace or drop a temporary macro, or take one back. A CREATE TABLE
 * has the same type as a CREATE MACRO, so for a CREATE, a DROP or an ALTER its text says which kind
 * of object it is of; a BEGIN only starts a transaction, and an EXPLAIN runs nothing unless it is an
 * EXPLAIN ANALYZE. Where the text is not known, or does not read as one of those, it may.
 */
function mayChangeTemporaryMacros(type: StatementType, text: string | undefined): boolean {
  if (KEEPS_TEMPORARY_MACROS.has(type)) return false
  if (text === undefined) return true
  const words = leadingWords(text, 6)
  const kinds = NOT_MACROS[type]
  if (kinds !== undefined) {
    const kind = words.find((word) => !BEFORE_KIND.has(word))
    return kind === undefined || !kinds.has(kind)
  }
  if (type === StatementType.TRANSACTION) return words[0] !== 'begin' && words[0] !== 'start'
  if (type === StatementType.EXPLAIN) return /analy[sz]e/i.test(text)
  return true
}

/**
 * Whether a statement may change the profiling settings of its connection: a SET or RESET of one, a
 * PRAGMA such as enable_profiling, which DuckDB calls a SET, or the same called with CALL. DuckDB will
 * not prepare any of those, so an EXECUTE cannot be one; and none of them can be set for every connection.
 */
function mayChangeProfiling(type: StatementType, text: string | undefined): boolean {
  const kind = type === StatementType.SET || type === StatementType.PRAGMA || type === StatementType.CALL
  return kind && (text === undefined || /profil/i.test(text))
}

/**
 * The column types of a prepared statement. Null where DuckDB does not know
 * them until the statement is run: a PIVOT takes its columns from the data,
 * and a parameter without a value has no type. The library throws for those.
 */
function columnTypes(prepared: DuckDBPreparedStatement): DuckDBType[] | null {
  try {
    return Array.from({ length: prepared.columnCount }, (_, index) => prepared.columnType(index))
  } catch {
    return null
  }
}

/** A type as the user wrote it: a named type such as JSON says VARCHAR of itself. */
function typeName(type: DuckDBType): string {
  return type.alias ?? String(type)
}

/**
 * A column's type as the window shows it: as `typeName`, and with a named type inside a list, struct,
 * map, array or union by its name too, where the library writes VARCHAR of a JSON as well: JSON[] would
 * read as VARCHAR[]. Written out as the library writes a type, with each part by its own name.
 */
function typeLabel(type: DuckDBType): string {
  if (type.alias !== undefined) return type.alias
  if (type instanceof DuckDBListType) return `${typeLabel(type.valueType)}[]`
  if (type instanceof DuckDBArrayType) return `${typeLabel(type.valueType)}[${type.length}]`
  if (type instanceof DuckDBStructType && type.entryNames.length > 0) {
    if (type.isTuple) return `TUPLE(${type.entryTypes.map(typeLabel).join(', ')})`
    return `STRUCT(${type.entryNames.map((name, index) => `${ident(name)} ${typeLabel(type.entryTypes[index])}`).join(', ')})`
  }
  if (type instanceof DuckDBMapType) return `MAP(${typeLabel(type.keyType)}, ${typeLabel(type.valueType)})`
  if (type instanceof DuckDBUnionType) {
    return `UNION(${type.memberTags.map((tag, index) => `${ident(tag)} ${typeLabel(type.memberTypes[index])}`).join(', ')})`
  }
  return String(type)
}

/** The column types SUMMARIZE averages and takes the standard deviation of, as duckdb_columns() names them. */
const SUMMARIZED_NUMBERS = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|DECIMAL\(\d+,\d+\))$/

/** And those it averages but takes no standard deviation of. Not TIME_NS, an INTERVAL or a BIGNUM. */
const SUMMARIZED_TIMES = /^(DATE|TIME|TIME WITH TIME ZONE|TIMESTAMP|TIMESTAMP_S|TIMESTAMP_MS|TIMESTAMP_NS|TIMESTAMP WITH TIME ZONE)$/

/**
 * The query DuckDB 2.0 runs for `SUMMARIZE target`, written out: the same rows, in the same
 * columns of the same types. SUMMARIZE calls min, avg, count and the rest by their bare names,
 * and a query window of a database looks for those in that database before DuckDB's own: a
 * macro of the file, or a temporary one, named avg would answer for avg. Here every function
 * and operator is named in full, which only DuckDB's own answers to. A comparison, a CASE and a
 * cast are not looked up by name.
 */
function summarizeQuery(target: string, columns: { name: string; type: string }[], quote: (name: string) => string): string {
  const call = (name: string, ...args: string[]): string => `system.main.${name}(${args.join(', ')})`
  const text = (expression: string): string => `CAST(${expression} AS VARCHAR)`
  const none = 'CAST(NULL AS VARCHAR)'
  const summaries = columns.map(({ name, type }) => {
    const column = quote(name)
    const number = SUMMARIZED_NUMBERS.test(type)
    const averaged = number || SUMMARIZED_TIMES.test(type)
    const quantile = (fraction: string): string =>
      averaged ? text(call('approx_quantile', column, `CAST(${fraction} AS FLOAT)`)) : none
    // As SUMMARIZE works it out: the share of the rows that are NULL, as 100 * (1 - count / count(*)).
    const counted = `CAST(${text(call('count', column))} AS DOUBLE)`
    const share = call('"/"', counted, `CAST(${call('count_star')} AS DOUBLE)`)
    const percentage = call('"*"', call('"-"', 'CAST(1 AS DOUBLE)', share), 'CAST(100 AS DOUBLE)')
    const fields: [string, string][] = [
      ['column_name', literal(name)],
      ['column_type', literal(type)],
      ['min', text(call('min', column))],
      ['max', text(call('max', column))],
      ['approx_unique', `CAST(${text(call('approx_count_distinct', column))} AS BIGINT)`],
      ['avg', averaged ? text(call('avg', column)) : none],
      ['std', number ? text(call('stddev', column)) : none],
      ['q25', quantile('0.25')],
      ['q50', quantile('0.5')],
      ['q75', quantile('0.75')],
      ['count', call('count_star')],
      ['null_percentage', `CAST(CASE WHEN ${call('count_star')} > 0 THEN ${percentage} ELSE CAST(NULL AS DOUBLE) END AS DECIMAL(9,2))`]
    ]
    return `        system.main.struct_pack(\n${fields.map(([field, value]) => `            ${field} := ${value}`).join(',\n')}\n        )`
  })
  return (
    // Not naming the object: a name with a line break in it would end the comment.
    "-- What SUMMARIZE gives, written out with DuckDB's own functions named in full, so that\n" +
    '-- no macro of the same name as one of them answers in its place.\n' +
    'SELECT summary.*\nFROM (\n    SELECT system.main.unnest(system.main.list_value(\n' +
    `${summaries.join(',\n')}\n    )) AS summary\n    FROM ${target}\n);`
  )
}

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
type RetypedColumn = NonNullable<ExportResult['retyped']>[number]

interface ActiveRun {
  runId: string
  cancelled: boolean
  /** Set where a cancel made a script leave something undone. One that came too late for that is not reported. */
  stopped: boolean
  /** Set when the tab was closed mid-run; the connection is dropped once the run ends. */
  closeWhenDone: boolean
  connection?: DuckDBConnection
  /** Set while the query a cancel must stop is under way: interrupts it until it has ended. See `stoppable`. */
  stop?: () => void
  /** Resolves when the run has ended and its tab is free again. */
  finished: Promise<void>
  finish: () => void
  /**
   * Set when this is no run but the tab being asked whether it is inside a transaction.
   * That takes a moment only, so what would be refused while a query runs waits for it instead.
   */
  probe?: true
  /** Counts the runs and exports in the order they were asked for, from 1. Absent for a probe. */
  order?: number
}

/** How the sending of one result ended: whole, cut off at the row limit, or left where a cancel found it. */
type ResultOutcome = 'whole' | 'cutOff' | 'left'

export type Emit = (event: RunEvent) => void

export interface SessionOptions {
  rowLimit?: number
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Text as a SQL string literal. */
function literal(text: string): string {
  return `'${text.replaceAll("'", "''")}'`
}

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

/**
 * The entry of `list` that has the name `name`: the one spelled exactly so if
 * there is one, else one DuckDB takes for the same name.
 */
function byName<T>(list: T[], nameOf: (entry: T) => string, name: string): T | undefined {
  return list.find((entry) => nameOf(entry) === name) ?? list.find((entry) => sameName(nameOf(entry), name))
}

/**
 * The one real name of a file, whatever links or short names the path went
 * through. For a file that is not there yet, the real name of its folder with
 * the file's name.
 */
function realPath(path: string): string {
  const full = resolve(path)
  try {
    return realpathSync.native(full)
  } catch {
    try {
      return join(realpathSync.native(dirname(full)), basename(full))
    } catch {
      return full
    }
  }
}

/** Whether two paths name the same file. DuckDB reports a database under its real name, not the one it was given. */
function samePath(a: string, b: string): boolean {
  const left = realPath(a)
  const right = realPath(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/**
 * The error a statement of the script failed with, as the user's own statement would give it.
 * Each is run as a prepared statement, and DuckDB names the EXECUTE of it, and not the statement,
 * when it refuses to write to a database attached read-only. Any other error is left as it is.
 */
function asStatementError(error: unknown, type: StatementType): unknown {
  if (type === StatementType.EXECUTE || !(error instanceof Error)) return error
  const wording = /^([A-Za-z ]*Error: Cannot execute statement of type )"EXECUTE"(?= on database ")/
  if (!wording.test(error.message)) return error
  return new Error(error.message.replace(wording, `$1"${StatementType[type]}"`))
}

/** Where DuckDB says an error is, which it puts last: the line, its text, and under it a mark. */
const ERROR_PLACE = /\n\nLINE (\d+): ?([^\n]*)\n([ \t]*\^+)\s*$/

/** How many lines end in a text, by the line ends DuckDB counts. */
const lineEnds = (text: string): number => text.match(/\r\n|\r|\n/g)?.length ?? 0

/** A line as an error shows it, and as the script has it, made alike: DuckDB shortens a long one at either end. */
const lineShown = (line: string): string => line.replace(/^\.\.\.|\.\.\.$/g, '').replace(/[\s\uFFFD]+/g, ' ').trim()

/** The place of an error, on line `now` where DuckDB said `line`. The mark stays under what it is under when that takes another digit. */
function placeText(now: number, line: string, shown: string, mark: string): string {
  const wider = String(now).length - line.length
  return `\n\nLINE ${now}: ${shown}\n${wider < 0 ? mark.slice(-wider) : ' '.repeat(wider) + mark}`
}

/** An error with a place in a batch, of a text that DuckDB read from character `start` of the batch on. */
class PlacedError extends Error {
  constructor(
    message: string,
    readonly start: number
  ) {
    super(message)
  }
}

/**
 * An error of `text`, which has `linesBefore` lines in front of it in its batch and begins at its character `start`,
 * with the line DuckDB names counted from the start of the batch. An error that shows another line than `text` has there loses its place:
 * it is in a text of DuckDB's own, as it makes of a PIVOT or a PRAGMA. So does every one when `text` is null,
 * for a statement that was read with its whole batch: DuckDB counts from the start of the statement but looks in
 * the batch, and names a line the error is not on. No place is better than a wrong one.
 */
function placed(error: unknown, text: string | null, linesBefore: number, start: number): unknown {
  if (!(error instanceof Error)) return error
  const message = error.message.replace(ERROR_PLACE, (_, line: string, shown: string, mark: string) => {
    const now = Number(line) + linesBefore
    const found = text?.split(/\r\n|\r|\n/)[Number(line) - 1]
    if (now < 1 || found === undefined || !lineShown(found).includes(lineShown(shown))) return ''
    return placeText(now, line, shown, mark)
  })
  return message === error.message && start === 0 ? error : new PlacedError(message, start)
}

/**
 * What starts with one of these DuckDB counts as two columns wide when it puts its mark under it: East Asian
 * scripts and emoji, but not a flag.
 */
const WIDE = /^(?![\u{1F1E6}-\u{1F1FF}])(?:[\u1100-\u115F\u2E80-\u303E\u3041-\uA4CF\uA960-\uA97C\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]|\p{Emoji_Presentation}|[\u{20000}-\u{3FFFD}])/u
/** What starts with one of these it counts as none: tabs, and marks with no letter before them, but not a soft hyphen. */
const NO_WIDTH = /^(?!\u00AD)[\p{Cc}\p{Cf}\p{Mn}\p{Me}]/u
/** The characters as they are seen, a letter with its marks or an emoji of several as one, which is how DuckDB counts. */
const SEEN = new Intl.Segmenter('en', { granularity: 'grapheme' })

/** The character of `text` that is `width` columns from its start, as an index into it. */
function indexAtWidth(text: string, width: number): number {
  let index = 0
  for (const { segment } of SEEN.segment(text)) {
    const none = NO_WIDTH.test(segment)
    if (width <= 0 && !none) break
    width -= none ? 0 : WIDE.test(segment) ? 2 : 1
    index += segment.length
  }
  return index
}

/**
 * The text of an error of a batch that starts at line `startLine` of what was run, as the user is shown it, and
 * where in the script the error is. DuckDB counts the lines from the start of the batch: they are given as the
 * script's own, also when only a selection was run. `where` says which batch it is, and is only
 * put in front of an error that names no line of it.
 */
function errorInScript(
  error: unknown,
  { sql, startLine }: { sql: string; startLine: number },
  pieces: PieceLine[] | undefined,
  where: string
): { text: string; place?: ScriptPlace } {
  const text = errorText(error)
  const found = ERROR_PLACE.exec(text)
  // Of the line it was read from the middle of, DuckDB knows only what it read.
  const before = error instanceof PlacedError ? sql.slice(0, error.start).split(/\r\n|\r|\n/) : ['']
  const missing = Number(found?.[1]) === before.length ? before.at(-1)!.length : 0
  const line = found && sql.split(/\r\n|\r|\n/)[Number(found[1]) - 1]?.slice(missing)
  // A line the batch does not have is one of a text of DuckDB's own: see `placed`.
  if (!found || !line || !lineShown(line).includes(lineShown(found[2]))) return { text: where + text }
  const [, number, shown, mark] = found
  // Of a long line DuckDB shows only the part around the error.
  const cut = shown.startsWith('...') && !line.startsWith('...') ? line.indexOf(shown.replace(/^\.\.\.|\.\.\.$/g, '')) - 3 : 0
  const index = cut < -3 ? 0 : cut + indexAtWidth(shown, mark.indexOf('^') - `LINE ${number}: `.length)
  const place = scriptPlace({ line: startLine + Number(number) - 1, column: missing + Math.max(index, 0) + 1 }, pieces)
  return { text: text.replace(ERROR_PLACE, () => placeText(place.line, number, shown, mark)), place }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Words that start a statement that ends a transaction, and does nothing else. */
const TRANSACTION_ENDS = new Set(['commit', 'rollback', 'abort', 'end'])

/** Words that start a statement that commits a transaction. */
const TRANSACTION_COMMITS = new Set(['commit', 'end'])

/** Whether a script has statements, and each of them ends a transaction. */
function endsTransactionOnly(batches: { sql: string }[]): boolean {
  const statements = batches.flatMap((batch) => splitStatements(batch.sql))
  return statements.length > 0 && statements.every((statement) => TRANSACTION_ENDS.has(firstWord(statement)))
}

/**
 * The entries of a search path as DuckDB writes it, each with the database it
 * names: `memory.main,"my db".main`. Names in double quotes may hold commas
 * and dots, and a doubled quote stands for one. An entry of one name, as in
 * `main,sales`, is a schema of the current database, whatever database has
 * that name too: DuckDB keeps one written so only where there is such a
 * schema, and writes one that names a database out in full, as `sales.main`.
 * Such an entry names no database.
 */
function searchPathEntries(path: string): { text: string; database?: string }[] {
  const entries: { text: string; database?: string }[] = []
  let start = 0
  let database: string | undefined
  let name = ''
  let quoted = false
  for (let index = 0; index <= path.length; index++) {
    const char = path[index]
    if (quoted) {
      if (char === '"' && path[index + 1] === '"') {
        name += '"'
        index++
      } else if (char === '"') quoted = false
      else name += char ?? ''
    } else if (char === '"') quoted = true
    else if (char === '.' && database === undefined) {
      database = name
      name = ''
    } else if (char === ',' || char === undefined) {
      const text = path.slice(start, index).trim()
      if (text !== '') entries.push({ text, ...(database === undefined ? {} : { database: database.trim() }) })
      start = index + 1
      database = undefined
      name = ''
    } else name += char
  }
  return entries
}

function notAttached(database: string): Error {
  return new Error(
    `Database "${database}" is not attached, so nothing was run. ` +
      'Open it again, or pick another database for this query window.'
  )
}

/**
 * For a query window whose database was detached, by a script say, and another attached under its name
 * since: a file of the same name opened from another folder, or ATTACH OR REPLACE. DuckDB keeps a
 * connection's database by its name alone, and would run the window's next script in that other one.
 * A dropdown only answers to a change, so the database is picked again by way of another. A result is
 * saved by running its query again, and is refused the same way: `saving` says so in words that fit it,
 * as the window must be put in that other database before its query can be run again there and saved.
 */
function replacedMeanwhile(database: string, saving = false): Error {
  const since = `The database "${database}" this query window was in has been detached, and another database attached under its name since`
  if (saving) {
    return new Error(
      `${since}, so nothing was saved. To save a result from that one, pick another database for this query window and then ` +
        `"${database}" again, and run the query there before saving it as Parquet.`
    )
  }
  return new Error(
    `${since}, so nothing was run. To run in that one, pick another database for this query window and then "${database}" again.`
  )
}

/** Marks an error as said of a request that was turned down before it changed anything. See `wasUntouched`. */
function untouched(message: string): Error {
  return Object.assign(new Error(message), { untouched: true as const })
}

/** Whether an error says the request it failed was turned down before it changed anything. */
export function wasUntouched(error: unknown): boolean {
  return error instanceof Error && (error as { untouched?: unknown }).untouched === true
}

/** For a script sent for one database to a query window that has since been put in another. */
function movedMeanwhile(asked: string, now: string): Error {
  return new Error(
    `This query window was in "${asked}" when the script was sent, and has been moved to "${now}" since, so nothing was run. ` +
      'Run it again to run it there, or pick another database for this query window.'
  )
}

/**
 * A column's name for a placeholder of Script as INSERT: as it is when it is
 * made of letters, digits, underscores and spaces, which is to say nearly
 * always, and in double quotes otherwise.
 */
function placeholderName(name: string): string {
  return /^[\p{L}\p{N}_ ]+$/u.test(name) ? name : ident(name)
}

/**
 * A column's type as DuckDB writes it, for a placeholder of Script as INSERT.
 * Kept as it is when it holds no more than words, numbers, brackets and commas
 * and strings or quoted names that end on the line they start on: then it can
 * neither end the placeholder nor leave a string or a comment open. Anything
 * else, as the name of a type of the user's own, is put in double quotes.
 */
function placeholderType(type: string): string {
  // A string's closing quote may not be followed by another: a doubled quote is always one inside the
  // string. That is how SQL reads it, and it leaves the pattern one way to match. With two, a crafted
  // name of many doubled quotes would keep the test busy for as long as anyone cared to wait.
  return /^(?:[A-Za-z0-9_ .,()[\]]|'(?:[^'\\\r\n]|'')*'(?!')|"(?:[^"\\\r\n]|"")*"(?!"))*$/.test(type) ? type : ident(type)
}

/** A macro's parameters as `duckdb_functions` lists them: names in one list, types in another. */
function macroParameters(names: CellValue, types: CellValue): MacroParameter[] {
  const typeList = Array.isArray(types) ? types : []
  return (Array.isArray(names) ? names : []).map((name, index) => {
    const type = typeList[index]
    return { name: String(name), type: typeof type === 'string' ? type : null }
  })
}

/** One overload of a macro, with each parameter's default as DuckDB writes it, or null when it has none. */
export interface MacroSignature {
  /** Which of the overloads the catalog listed it is. */
  overload: number
  parameters: (MacroParameter & { default: string | null })[]
}

/**
 * Reads the overloads of a macro out of DuckDB's error for a call that none of them can take, which
 * lists them as `\tname(a, b INTEGER := 1)`, one to a line. Names are written there as they are,
 * without quotes, so each overload is read against the parameters the catalog lists for one, and a
 * default runs to the comma or bracket that ends it. Null unless every overload the catalog lists is
 * found there, each once, and nothing else is.
 */
export function macroSignatures(message: string, name: string, overloads: MacroParameter[][]): MacroSignature[] | null {
  const marker = 'Candidate macros:\n'
  const start = message.indexOf(marker)
  if (start === -1) return null
  let at = start + marker.length
  const left = overloads.map((_, index) => index)
  const found: MacroSignature[] = []
  while (left.length > 0) {
    if (message[at] !== '\t') return null
    at++
    const head = [name, ident(name)].map((spelling) => `${spelling}(`).find((spelling) => message.startsWith(spelling, at))
    if (head === undefined) return null
    at += head.length
    let read: { parameters: MacroSignature['parameters']; end: number } | null = null
    for (const [place, overload] of left.entries()) {
      read = readSignature(message, at, overloads[overload])
      if (read) {
        found.push({ overload, parameters: read.parameters })
        left.splice(place, 1)
        break
      }
    }
    if (!read) return null
    at = read.end
    if (message[at] === '\n') at++
    else if (at !== message.length) return null
  }
  return message[at] === '\t' ? null : found
}

/** One overload's parameters from `at`, up to and with its closing bracket, if they are these. */
function readSignature(
  message: string,
  at: number,
  parameters: MacroParameter[]
): { parameters: MacroSignature['parameters']; end: number } | null {
  const read: MacroSignature['parameters'] = []
  for (const [index, parameter] of parameters.entries()) {
    if (index > 0) {
      if (!message.startsWith(', ', at)) return null
      at += 2
    }
    const lead = parameter.type === null ? parameter.name : `${parameter.name} ${parameter.type}`
    if (!message.startsWith(lead, at)) return null
    at += lead.length
    let value: string | null = null
    if (message.startsWith(' := ', at)) {
      at += 4
      const end = expressionEnd(message, at)
      if (end === null || end === at) return null
      value = message.slice(at, end)
      at = end
    }
    read.push({ ...parameter, default: value })
  }
  return message[at] === ')' ? { parameters: read, end: at + 1 } : null
}

/** Where an expression that starts at `at` ends: at the first comma or closing bracket outside brackets and quotes. */
function expressionEnd(text: string, at: number): number | null {
  let depth = 0
  for (let i = at; i < text.length; i++) {
    const ch = text[i]
    if (ch === "'" || ch === '"') {
      // A doubled quote is one inside the string or name.
      let j = i + 1
      while (j < text.length && !(text[j] === ch && text[j + 1] !== ch)) j += text[j] === ch ? 2 : 1
      if (j >= text.length) return null
      i = j
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth++
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return ch === ')' ? i : null
      depth--
    } else if (ch === ',' && depth === 0) {
      return i
    }
  }
  return null
}

/** Whether a database has the name of a schema, so that "schema.name" could mean either. */
async function schemaIsDatabase(connection: DuckDBConnection, schema: string): Promise<boolean> {
  const rows = (
    await connection.runAndReadAll(
      'SELECT 1 FROM system.main.duckdb_databases() WHERE system.main.lower(database_name) = system.main.lower($1) LIMIT 1',
      [schema]
    )
  ).getRowsJson()
  return rows.length > 0
}

/**
 * A statement laid out by DuckDB's own formatter, `duckdb_format_sql`, or as it was. The formatter
 * upper-cases a name that is also a keyword (a column called "first"), which would rename it in a
 * new table: its layout is used only when layout is all it changed.
 */
async function formatted(connection: DuckDBConnection, sql: string): Promise<string> {
  const result = ((await connection.runAndReadAll('SELECT system.main.duckdb_format_sql($1)', [sql])).getRowsJson() as CellValue[][])[0]?.[0]
  if (typeof result !== 'string') return sql
  return sameTokens(sql, result) && withoutBlanks(sql) === withoutBlanks(result) ? trimBlanks(result) : sql
}

/**
 * Puts a name "go" that stands alone on a line in double quotes, where it
 * would otherwise read as a batch separator. Its spelling is kept, and a
 * quoted name is the same name to DuckDB.
 */
function separatorsQuoted(sql: string): string {
  const parts = splitScript(sql)
  if (!parts.some((part) => part.kind === 'separator')) return sql
  return joinScript(
    parts.map((part) =>
      part.kind === 'separator' ? { ...part, text: part.text.replace(/go/i, (word) => `"${word}"`) } : part
    )
  )
}

/**
 * Deletes a temporary file, or the folder of profiles when `folder` is set; never a
 * folder otherwise, as some paths come from the page. Never throws: what is done
 * after it, as freeing a query window, must not depend on it.
 */
function discard(path: string, folder = false): void {
  try {
    rmSync(path, { recursive: folder, force: true })
  } catch {
    // Held open by another program, say. A stray file in the temporary folder is all it costs.
  }
}

/**
 * Whether the folder at `folder.path` is still the one made there: the same folder of this user's, and
 * open to nobody else, rather than a link or another folder made under its name since that one was taken away.
 */
function isOwnFolder(folder: { path: string; made: Stats }): boolean {
  let now: Stats
  try {
    now = lstatSync(folder.path)
  } catch {
    return false
  }
  if (!now.isDirectory() || now.dev !== folder.made.dev || now.ino !== folder.made.ino) return false
  // Windows has no such owners and modes; its temporary folder is the user's own.
  return process.getuid === undefined || (now.uid === process.getuid() && (now.mode & 0o077) === 0)
}

function plural(count: number, noun: string): string {
  return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`
}

/**
 * A tab moved off its database for a while, and the search path it had there; null when there is none to
 * put back. With which database it was, which it is again when it is put back: Reopen opens the same file.
 */
interface MovedTab {
  tabId: string
  searchPath: string | null
  identity?: DatabaseIdentity
}

interface AttachedDatabase {
  name: string
  /** DuckDB's number for this attach of it, which a later attach under the same name does not reuse. */
  oid: string
  path: string | null
  readOnly: boolean
  /** The kind of database: `duckdb` for DuckDB's own files. */
  type: string
  /** Whether it was attached with a key. DuckDB does not give the key back. */
  encrypted: boolean
  /** The names of the options it was attached with, beyond its kind, its key and whether it is read-only. */
  options: string[]
}

/**
 * Which database a name stood for when a query window went into it. A file is known by its real path,
 * so that the same file opened again, as Reopen and Open do, is still the same database; one with no
 * file, as one in memory, by DuckDB's number for that attach of it.
 */
interface DatabaseIdentity {
  oid: string
  path: string | null
  type: string
}

/** The identity of a database as DuckDB lists it: a path it reports as empty is no file. */
function identityOf(oid: Json, path: Json, type: Json): DatabaseIdentity {
  return { oid: String(oid), path: typeof path === 'string' && path !== '' ? path : null, type: String(type).toLowerCase() }
}

/**
 * Whether two identities are of the same database. Both paths are as DuckDB listed them, so the same
 * file is nearly always the same text, and is taken so without asking the file system: this is asked
 * before every run, and a file on a network share that has gone away could hold the engine up for as
 * long as the share takes to time out. Only two texts that differ are each resolved to the real file.
 */
function sameDatabase(a: DatabaseIdentity, b: DatabaseIdentity): boolean {
  if (a.path !== null && b.path !== null) return a.type === b.type && (a.path === b.path || samePath(a.path, b.path))
  return a.path === null && b.path === null && a.oid === b.oid
}

/** How long putting a saved file in place may go without any of it getting there before it is taken to be stuck. */
const PLACING_STALL_MS = 30_000

/**
 * Options of ATTACH that DuckDB 2.0 leaves out of the options duckdb_databases() lists. A database
 * attached with one of them and opened again without it is not the same: a DEFAULT_TABLE no longer
 * answers to the database's name, and a RECOVERY_MODE no longer holds.
 */
const UNLISTED_OPTIONS = new Set(['default_table', 'recovery_mode'])

/** What `attachOptions` reads out of an ATTACH. The alias and the path are there where it is sure of them. */
interface AttachOptions {
  /** The options of UNLISTED_OPTIONS it is attached with, in lower case. */
  unlisted: string[]
  /** Whether it is an ATTACH OR REPLACE. */
  replace?: boolean
  alias?: string
  path?: string
}

/**
 * The options of UNLISTED_OPTIONS an ATTACH statement names in its list of options, whether it replaces a
 * database, and the database's alias and path: null for any other statement. Read from its tokens, so that
 * the words in its path, its alias or a comment are not taken for options: a file called recovery_mode.db
 * is attached with none. The list is the one in brackets after the path and the alias. Where the path is
 * not plain text, as when it is worked out by a function, where it ends is not sure: then the brackets the
 * statement ends with are taken for the list, which they are if it has one.
 */
function attachOptions(text: string): AttachOptions | null {
  const tokens = scanSql(text).tokens.filter((token) => token !== CONTINUED)
  while (tokens.at(-1) === ';') tokens.pop()
  if (tokens[0] !== 'attach') return null
  // A name as DuckDB takes it: in double quotes as it is, else in any case.
  const unquoted = (token: string): string => (token.startsWith('"') ? token.slice(1, -1).replaceAll('""', '"') : token)
  const found: AttachOptions = { unlisted: [], replace: tokens[1] === 'or' && tokens[2] === 'replace' }
  let at = 1
  for (const word of ['or', 'replace', 'database', 'if', 'not', 'exists']) {
    if (tokens[at] === word) at++
  }
  let list: number
  if (tokens[at]?.startsWith("'")) {
    // A string split over lines is one string; its pieces stand in a row here.
    let path = ''
    while (tokens[at]?.startsWith("'")) path += tokens[at++].slice(1, -1).replaceAll("''", "'")
    found.path = path
    if (tokens[at] === 'as' && tokens[at + 1] !== undefined) {
      found.alias = unquoted(tokens[at + 1])
      at += 2
    }
    list = tokens[at] === '(' ? at : -1
  } else {
    list = -1
    if (tokens.at(-1) === ')') {
      for (let index = tokens.length - 1, depth = 0; index > 0; index--) {
        if (tokens[index] === ')') depth++
        else if (tokens[index] === '(' && --depth === 0) {
          list = index
          break
        }
      }
    }
  }
  if (list === -1) return found
  // An option's name comes first in the list, and after each comma in it.
  for (let index = list + 1, depth = 1, key = true; index < tokens.length && depth > 0; index++) {
    const token = tokens[index]
    if (depth === 1 && key) {
      const name = unquoted(token).toLowerCase()
      if (UNLISTED_OPTIONS.has(name) && !found.unlisted.includes(name)) found.unlisted.push(name)
    }
    key = false
    if (token === '(') depth++
    else if (token === ')') depth--
    else if (token === ',' && depth === 1) key = true
  }
  return found
}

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

/** The kinds of database file that attaching by path alone opens as they are: DuckDB tells them by their header. */
const REOPENABLE_TYPES = new Set(['duckdb', 'sqlite'])

/**
 * What a database was attached with that Query Workshop cannot repeat when it attaches the file
 * again, as a phrase for a message, or null when there is nothing. DuckDB does not give a key back,
 * and the options are known only by name.
 */
function unrepeatable(database: AttachedDatabase): string | null {
  if (database.encrypted) return 'an encryption key'
  return database.options.length > 0 ? `options (${database.options.join(', ')})` : null
}

/**
 * One DuckDB instance: its home database (in memory, unless a file was given)
 * plus any database files attached to it. Every query tab gets its own
 * connection, so the current database, temporary tables and settings stay
 * private to a tab as they do in SSMS.
 */
export class EngineSession {
  readonly duckdbVersion = version()
  private readonly connections = new Map<string, DuckDBConnection>()
  private readonly runs = new Map<string, ActiveRun>()
  /** Runs waiting for a cancelled run of their tab to unwind, with their tab. Not in `runs` yet, but a cancel must reach them. */
  private readonly waiting = new Map<ActiveRun, string>()
  private probes = 0
  /** How many runs and exports have been asked for. */
  private asked = 0
  /** What `openTransaction` is asking each tab, while it waits for its turn and while it asks. */
  private readonly probing = new Map<string, Promise<boolean>>()
  /** For work that is not a tab's own: reading the catalog, formatting. */
  private utilityConnection?: DuckDBConnection
  private utilityQueue: Promise<unknown> = Promise.resolve()
  /** For having DuckDB write a TIMESTAMPTZ in a query window's time zone, and the zone it is set to; null when not known. */
  private clock?: { connection: DuckDBConnection; zone: string | null }
  private clockQueue: Promise<unknown> = Promise.resolve()
  /** Each tab connection's current database, as last seen. */
  private readonly tabDatabases = new Map<string, string>()
  /**
   * Which database that name stood for when the tab went into it: from the dropdown, by a USE of its own,
   * or as its connection was made. DuckDB knows a connection's database by its name only, and another
   * window's script can detach it and attach another under that name. Not noted again where the name is
   * the same, unless the tab chose it again, or an ATTACH OR REPLACE of its own may have put another under the
   * name: see `syncDatabase`.
   */
  private readonly tabIdentities = new Map<string, DatabaseIdentity>()
  /**
   * Tabs whose database a script detached, and whose connection then had to be
   * sent home to be asked about its transaction. Their window still shows the
   * database that is gone, and so does `tabDatabases`: nothing runs in them
   * until that database is back or the window picks another.
   */
  private readonly stranded = new Set<string>()
  /** Attach, detach and USE run one at a time, and a run waits for them before it starts. */
  private adminQueue: Promise<unknown> = Promise.resolve()
  /** How many of those are waiting or under way. They go through the tabs' connections, so none is closed meanwhile. */
  private adminTasks = 0
  /**
   * Set while the one under way goes through the tabs' connections, which a detach or a USE does and an
   * attach does not; settled when it is over. `openTransaction` waits for this, and not for the whole queue.
   */
  private tabsHeld?: { released: Promise<void>; release: () => void }
  /** Tabs closed while one was. Their connections are dropped when the one under way is over. */
  private readonly closing = new Set<string>()
  /**
   * USEs asked for and not yet begun, with their tab. One may wait behind another admin task, which
   * drops a tab closed meanwhile as it ends: the USE must then not give that closed tab a connection.
   */
  private readonly uses = new Map<{ closed: boolean }, string>()
  /** Lower-case words that need quotes to be used as a name; read from DuckDB when first needed. */
  private keywords?: Set<string>
  /**
   * The temporary macros of each tab's connection, as `temporaryObjects` last found them; forgotten
   * when a statement that may change them runs there. Only that connection sees them, and finding
   * them means listing all of DuckDB's own functions too, which takes a while.
   */
  private readonly temporaryMacros = new WeakMap<DuckDBConnection, string[]>()

  /** Tabs whose connection is writing profiles for actual plans: the file, and the settings to put back. */
  private readonly profiling = new Map<string, { path: string; mode: string | null; output: string; coverage: string | null }>()
  /**
   * The user's profiling switch on each connection, as last read or set: the enable_profiling setting, null
   * when off. Forgotten when a statement of the user's may change it. Kept because asking for it is a query
   * like any other, and under profiling_coverage = 'all' DuckDB writes a profile even of that one, in the
   * place of the profile of the user's query; turning the switch off and on again writes none.
   */
  private readonly profilingModes = new WeakMap<DuckDBConnection, string | null>()
  /**
   * The folder those files are written in, made when first needed and deleted on close. A profile holds
   * the text of the query, and DuckDB makes its files readable by everyone; on Linux the temporary
   * folder is shared by all users. A folder made by mkdtemp is open to its owner alone (0700).
   * Kept with what it was when made, to tell it from another folder later made under its name.
   */
  private profileFolder?: { path: string; made: Stats }
  /**
   * The options a script attached a database with that DuckDB does not list for it, by the database's
   * number, as seen in the text of the ATTACH that attached it. Without them that database is not
   * reopened, nor remembered for the next launch.
   */
  private readonly unlistedOptions = new Map<string, string[]>()

  private constructor(
    private readonly instance: DuckDBInstance,
    /** Name of the database the instance was opened on: `memory` for an in-memory one. */
    readonly database: string,
    private readonly rowLimit: number
  ) {}

  static async open(database = ':memory:', options: SessionOptions = {}): Promise<EngineSession> {
    const instance = await DuckDBInstance.create(database)
    const connection = await instance.connect()
    const reader = await connection.runAndReadAll('VALUES (system.main.current_database())')
    const session = new EngineSession(instance, String(reader.getRows()[0][0]), options.rowLimit ?? DEFAULT_ROW_LIMIT)
    session.utilityConnection = connection
    return session
  }

  /** Runs a script and reports progress through `emit`. Never rejects; always ends with `runEnd`. */
  async run(request: RunRequest, emit: Emit): Promise<void> {
    const { tabId, runId, sql } = request
    const scope = { tabId, runId }

    let finish = (): void => undefined
    const finished = new Promise<void>((resolve) => (finish = resolve))
    const run: ActiveRun = { runId, cancelled: false, stopped: false, closeWhenDone: false, finished, finish, order: ++this.asked }

    // A cancelled run may still be unwinding, or the tab is being asked whether it is in a transaction;
    // wait for it. A live one blocks the tab.
    this.waiting.set(run, tabId)
    try {
      for (let previous = this.runs.get(tabId); previous; previous = this.runs.get(tabId)) {
        if (!previous.cancelled && !previous.probe) {
          emit({ ...scope, type: 'message', severity: 'error', text: 'A query is already running in this tab.' })
          emit({ ...scope, type: 'runEnd', status: 'error', elapsedMs: 0, database: this.databaseOf(tabId), ...this.fileOf(tabId) })
          return
        }
        await previous.finished
      }
    } finally {
      this.waiting.delete(run)
    }
    if (run.cancelled) {
      // Cancelled, or its tab closed, while it waited. Nothing of it has run, and it is given no connection.
      emit({ ...scope, type: 'message', severity: 'info', text: 'Query was cancelled by user.' })
      emit({
        ...scope,
        type: 'runEnd',
        status: 'cancelled',
        elapsedMs: 0,
        ...this.placeOf(request)
      })
      return
    }
    this.runs.set(tabId, run)
    // The tab is now marked busy, so a detach will not touch it; let one already under way finish.
    await this.adminQueue
    const started = performance.now()
    // A tab without a connection yet is in the database it asks for, or in none if that fails.
    let place = this.placeOf(request)

    let status: RunStatus = 'ok'
    let messageCount = 0
    let nextResultId = 0
    const info = (text: string): void => {
      messageCount++
      emit({ ...scope, type: 'message', severity: 'info', text })
    }

    const batches = splitBatches(sql)
    let current: Batch = { sql: '', startLine: 1 }
    let nextPlanId = 0
    // The database and schema the script is in: undefined when to be found out, null when it cannot be.
    let context: string | null | undefined
    // And its temporary objects and its variables, found out with it: they are the connection's own, and
    // only another kind of statement can change any of them. Not its time zone: see `source` below.
    let temporary: string | null = null
    let variables: string | null = null
    // Where DuckDB writes what a query really did, when actual plans are asked for.
    let profile: string | null = null
    try {
      const connection = await this.connectionFor(tabId, request.database, request.file)
      run.connection = connection
      // Another tab's script may have detached this tab's database. Running the
      // script somewhere else instead could change the wrong data, so stop.
      this.requireStillIn(tabId, request.database)
      // DuckDB lets a database be detached while a transaction is open on it. A script that does no more
      // than end that transaction touches no database, and must be able to run, or the window could never
      // end it; and while it is open no database file can be closed.
      if (endsTransactionOnly(batches)) {
        await this.rejoin(tabId, connection).catch(() => undefined)
      } else {
        await this.rejoin(tabId, connection)
        await this.requireSameDatabase(tabId, connection)
      }

      // A cancel that interrupted the question is left to the loop below, which stops at once.
      if (request.plan === 'estimated' && (await this.inTransaction(connection)) && !run.cancelled) {
        // A statement that cannot be planned fails, and inside an open transaction that makes DuckDB abort
        // it: a COMMIT after that throws its changes away. Planning on another connection would not see what
        // the transaction has made or dropped, nor the window's temporary objects, and the plan could be of
        // other tables than the script's. So nothing is planned while one is open.
        status = 'error'
        const text = (await this.failedTransaction(connection))
          ? 'The transaction open in this query window has failed, so nothing was planned. Roll it back, and then estimate the plan.'
          : 'This query window has an open transaction, so nothing was planned: a statement that could not be planned ' +
            'would make DuckDB abort the transaction, and its changes would be lost. Commit it or roll it back, ' +
            'and then estimate the plan.'
        emit({ ...scope, type: 'message', severity: 'error', text })
      } else if (request.plan === 'estimated') {
        // No statement is executed. One that cannot be planned is reported, and the rest still are.
        let planned = 0
        estimate: for (const batch of batches) {
          for (const { text: statement, start } of statementPieces(batch.sql)) {
            if (run.cancelled) {
              run.stopped = true
              break estimate
            }
            const shown = statement.length > 80 ? `${statement.slice(0, 80)}…` : statement
            const estimate = estimateOf(statement)
            if (estimate.kind === 'use') {
              // Without running it, what follows would be planned in the wrong database.
              info(
                `Stopped at: ${shown}\nThe statements after a USE, or a SET of the schema or the search path, ` +
                  'cannot be estimated without running it.'
              )
              break estimate
            }
            if (estimate.kind === 'skip') {
              info(`No plan for: ${shown}\n${estimate.word} statements have no plan to estimate.`)
              continue
            }
            try {
              const row = await this.explain(connection, estimate.sql)
              if (row === null) {
                info(
                  `No plan for: ${shown}\nIt has a PIVOT that does not list its values in IN (...). To plan one, DuckDB first runs a query for the ` +
                    'values it pivots on, and an estimated plan runs nothing.'
                )
                continue
              }
              emit({ ...scope, type: 'plan', planId: nextPlanId++, plan: planFromExplain(row, statement) })
              planned++
            } catch (error) {
              if (run.cancelled) {
                run.stopped = true
                break estimate
              }
              status = 'error'
              // Counted from the start of the batch, as when the script is run. What is planned ends where the
              // statement does, and is planned with a line of its own in front of it: see `explain`.
              const from = start + statement.length - estimate.sql.length
              const problem = placed(error, `\n${estimate.sql}`, lineEnds(batch.sql.slice(0, from)) - 1, from)
              const where = batches.length > 1 ? `Batch starting at line ${scriptLine(batch.startLine, request.pieces)}:\n` : ''
              const { text, place } = errorInScript(problem, batch, request.pieces, where)
              emit({ ...scope, type: 'message', severity: 'error', text: `No plan for: ${shown}\n${text}`, place })
            }
          }
        }
        // Not "nothing was run": to plan a statement DuckDB opens the files and addresses it names.
        info(`(${plural(planned, 'estimated plan')}; no statement was executed)`)
      } else {
        // Actual plans that could not be had as the run started: profiling is started after the
        // statement that ends the transaction.
        let awaited = false
        if (request.plan === 'actual') {
          try {
            profile = await this.startProfiling(tabId, connection)
          } catch (error) {
            // For one, a failed transaction takes no settings. The script must still be able to end it,
            // and from its ROLLBACK on it gets its plans. A cancel that interrupted the settings is no
            // such failure: the run stops before its first statement, and saying so is enough.
            if (!run.cancelled) info(`Actual plans are not available as this run starts: ${errorText(error).split('\n')[0]}`)
            awaited = true
          }
        }
        // Set once DuckDB could not write a statement's profile, or no new file could be made for one:
        // the rest of the run goes without actual plans, as it says.
        let plansLost = false
      batchLoop: for (const batch of batches) {
        current = batch
        if (run.cancelled) {
          run.stopped = true
          break
        }
        // Parses the whole batch up front: a syntax error anywhere in a batch
        // stops it before any of its statements run, as in SSMS.
        const pieces = statementPieces(batch.sql)
        const alone = await this.readAlone(connection, batch.sql, pieces, run)
        const extracted = alone ? null : await connection.extractStatements(batch.sql)
        const count = alone?.length ?? extracted!.count
        // The text of each statement, when it is certain which text is which statement's.
        const sources = pieces.length === count ? pieces : null
        for (let index = 0; index < count; index++) {
          // A cancel counts only while a statement is still to be run: after the last one it stopped nothing.
          if (run.cancelled) {
            run.stopped = true
            break batchLoop
          }
          const wellPlaced = (error: unknown): unknown => {
            const { text, start } = pieces[index] ?? { text: '', start: 0 }
            if (alone) return placed(error, text, lineEnds(batch.sql.slice(0, start)), start)
            // The first statement of a batch starts where the batch does, but for what is in front of it.
            return index === 0 ? error : placed(error, null, 0, 0)
          }
          let prepared: DuckDBPreparedStatement
          try {
            prepared = alone ? await alone[index].prepare(0) : await extracted!.prepare(index)
          } catch (error) {
            throw wellPlaced(error)
          }
          try {
            // A cancel that arrived while preparing interrupted nothing; honour it here.
            if (run.cancelled) {
              run.stopped = true
              break batchLoop
            }
            // With profiling on, EXPLAIN ANALYZE answers with the profile as JSON where its plan
            // should be. The user wrote it to read that plan, so it runs as it would without
            // the option. How it answers is settled when it is prepared, so it is prepared again;
            // and DuckDB prepares a statement of a batch once only, so from the text read anew.
            // Asked of the tab and not of this run: an earlier run may have had to leave profiling on.
            const explained = this.profiling.has(tabId) && prepared.statementType === StatementType.EXPLAIN
            if (explained) {
              await this.stopProfiling(tabId, connection)
              profile = null
              const again = alone
                ? await (await connection.extractStatements(pieces[index].text)).prepare(0)
                : await (await connection.extractStatements(batch.sql)).prepare(index)
              prepared.destroySync()
              prepared = again
            }
            const text = sources?.[index].text
            // The profiling settings are the user's to change, and DuckDB refuses a format that does not
            // go with the file Query Workshop has it write to. So a statement that may be changing them is
            // run with the settings as the user has them, and what it leaves is what is put back in the end.
            const setting = !explained && this.profiling.has(tabId) && mayChangeProfiling(prepared.statementType, text)
            if (setting) {
              await this.stopProfiling(tabId, connection)
              profile = null
            }
            // A query can be run again to save its result. Not so what DuckDB turns into a query
            // itself, as it does a PRAGMA; and anything else might change something.
            let source: ResultSource | undefined
            const drop = droppable(prepared.statementType, text)
            if (text !== undefined && prepared.statementType === StatementType.SELECT && firstWord(text) !== 'pragma') {
              // Only another kind of statement can have changed where queries look for their tables.
              if (context === undefined) {
                context = await this.context(connection)
                temporary = await this.temporaryObjects(connection)
                variables = await this.variables(connection)
              }
              // Asked for every query, since another query window can change these meanwhile. The time zone too:
              // a SET GLOBAL TimeZone in another window changes it for every connection that has not set its own.
              // Not the zone the grid is written in, below, which is not asked for a result without a TIMESTAMPTZ;
              // a query that casts one to a DATE depends on the zone all the same.
              const known = context !== null && temporary !== null && variables !== null
              const shared = known ? await this.sharedState(connection) : null
              const sourceZone = known ? await this.timeZone(connection) : null
              if (context !== null && temporary !== null && variables !== null && shared !== null) {
                source = {
                  sql: text,
                  ...(!drop || takesFromSequence(text) ? { changes: true } : {}),
                  context,
                  ...(sourceZone !== null ? { timeZone: sourceZone } : {}),
                  ...(temporary !== '' ? { temporary } : {}),
                  ...(variables !== '' ? { variables } : {}),
                  ...shared
                }
              }
            } else context = undefined
            // Only a profile written by this statement may be shown for it.
            if (profile) {
              discard(profile)
              // One that could not be deleted, held open by another program say, is left where it is,
              // and this statement's profile is written to a file of its own. So it is when something
              // cleaning the temporary folder took the folder away: DuckDB would fail the statement for want
              // of a place to write its profile, once it had made its change.
              if (existsSync(profile) || this.profileFolderGone()) {
                try {
                  profile = await this.moveProfile(tabId, connection)
                } catch (error) {
                  profile = null
                  plansLost = true
                  await this.stopProfiling(tabId, connection)
                  if (!run.cancelled) info(`Actual plans are not available for the rest of this run: ${errorText(error).split('\n')[0]}`)
                }
              }
            }
            // Asked now: once the statement is under way its connection answers nothing else. A script may SET it.
            // Where the columns are not known yet, one of them may be a TIMESTAMPTZ.
            const zone = (columnTypes(prepared)?.some(hasInstant) ?? true) ? await this.timeZone(connection) : null
            const changing = CHANGING.has(prepared.statementType)
            // An ATTACH with an option DuckDB will not list afterwards: the databases there are before it, to
            // tell the one it attaches by. Where the statement's own text is not known, every ATTACH of its
            // batch is read, and what any of them names is taken for this one's: better a database that is
            // not reopened than one reopened without an option it was attached with.
            const attaching: AttachOptions[] =
              prepared.statementType === StatementType.ATTACH
                ? text !== undefined
                  ? [attachOptions(text)].flatMap((found) => (found ? [found] : []))
                  : splitStatements(batch.sql).flatMap((piece) => {
                      const found = attachOptions(piece)
                      return found ? [{ unlisted: found.unlisted }] : []
                    })
                : []
            const unlisted = [...new Set(attaching.flatMap((found) => found.unlisted))]
            const before = unlisted.length > 0 ? await this.databaseOids(connection) : null
            // DuckDB answers the COMMIT of a failed transaction as if it had committed, and rolls it back.
            // Asked before, so that the script stops there and says so, as for a statement that failed.
            const discarding =
              prepared.statementType === StatementType.TRANSACTION &&
              text !== undefined &&
              TRANSACTION_COMMITS.has(firstWord(text)) &&
              (await this.failedTransaction(connection))
            // What an ATTACH OR REPLACE of the window's own puts under the window's name is its choice, and is
            // recorded as soon as it has run. Only where the window was still in the database it went into as the
            // statement started: one that another window attached under the name since then, while this script
            // ran, would otherwise be taken for it, by a statement that was not about it. And only for one that
            // may replace that database: while any other ran, which may take seconds for an ATTACH that replays a
            // large file's log, another window may do so, and that is not to be taken for it. See `syncDatabase`.
            const entering =
              mayReplace(prepared.statementType, text, this.databaseOf(tabId)) && (await this.stillThere(tabId, connection))
            // The queries just asked of the connection catch what goes wrong with them, so an interrupt that
            // landed on one of them was swallowed there; and a statement that changes data does its work in
            // stream() itself. So the cancel is honoured here, and not first when its result is read.
            if (run.cancelled) {
              run.stopped = true
              break batchLoop
            }
            // Forgotten before it runs: one that fails part way may still have made or dropped a macro.
            if (mayChangeTemporaryMacros(prepared.statementType, text)) this.temporaryMacros.delete(connection)
            if (mayChangeProfiling(prepared.statementType, text)) this.profilingModes.delete(connection)
            // DuckDB writes a statement's profile once the statement has run, and fails the statement when it
            // cannot: when the folder is taken away while it runs, say, or the disk is full. What the statement
            // does is done by then, committed outside a transaction, so it is not reported as failed.
            let unwritten: unknown = null
            let result: DuckDBResult | null = null
            try {
              result = await this.stoppable(run, connection, () => prepared.stream())
            } catch (error) {
              if (!this.profileUnwritten(tabId, error)) throw error
              unwritten = error
            }
            let outcome: ResultOutcome = 'whole'
            // Whether the rows of a result were arriving when DuckDB failed to write the profile.
            let reading = false
            // Whether what the statement changes was changed before its first row came.
            let made = changing
            if (result !== null) {
              // Read first: once DuckDB has failed it, a result says it is of no kind at all.
              const changed = queryThatChanged(prepared.statementType, result)
              const query = changed || result.returnType === ResultReturnType.QUERY_RESULT
              made = changing || changed
              try {
                outcome = await this.emitResult(result, run, scope, nextResultId, emit, info, { source, zone, query, changing: made })
                if (outcome === 'cutOff' && !drop) outcome = await this.readRest(result, run, made)
              } catch (error) {
                if (!this.profileUnwritten(tabId, error)) throw error
                unwritten = error
                reading = query
              } finally {
                // A query that DuckDB began after the cancel came, and so was not interrupted, has given no row yet:
                // closed as it is, its result has DuckDB run all of the query first, on this thread, where nothing
                // else can happen meanwhile. Interrupted, it is closed at once. Not a statement that changes data,
                // whose change closing the result commits. The same goes for a query cut off at the row limit, whose rows
                // to come nobody will see: outside of a fetch, the interrupt does an open transaction no harm.
                if ((run.cancelled && !made) || (outcome === 'cutOff' && drop)) connection.interrupt()
                // An unread streaming result blocks its connection until closed.
                result.closeSync()
              }
              if (query) nextResultId++
            }
            if (unwritten !== null) {
              // Said of what is so now, as for a change a cancel could not stop below.
              const kept =
                prepared.statementType === StatementType.SELECT
                  ? null
                  : (await this.inTransaction(connection))
                    ? 'it is part of the transaction this query window has open'
                    : 'it is committed'
              await this.stopProfiling(tabId, connection)
              profile = null
              plansLost = true
              const done = kept === null ? '' : ` What it changes was changed, and ${kept}.`
              const rows = reading ? ' The grid has only the rows that had arrived.' : ''
              info(
                `This statement ran, but DuckDB could not write its actual plan, and gave that as an error: ` +
                  `${errorText(unwritten).split('\n')[0]}${done}${rows} Actual plans are off for the rest of this run.`
              )
            }
            if (discarding) {
              throw new Error(
                'The transaction had failed, so DuckDB rolled it back instead of committing it: none of its changes were kept.'
              )
            }
            if (before !== null) {
              // Another window may have attached a database meanwhile. Where it is sure which this one is,
              // by the name it gave it or else by its file, only that one is taken; where that finds none,
              // as for a path DuckDB found by its file_search_path, every new one is.
              const added = [...((await this.databaseOids(connection)) ?? [])].filter(([oid]) => !before.has(oid))
              const [own] = attaching.length === 1 ? attaching : []
              const named = added.filter(([, database]) =>
                own?.alias !== undefined
                  ? sameName(database.name, own.alias)
                  : own?.path !== undefined && database.path !== null && samePath(database.path, own.path)
              )
              for (const [oid] of named.length > 0 ? named : added) this.unlistedOptions.set(oid, unlisted)
            }
            const cutOff = outcome === 'cutOff'
            if (outcome === 'left') {
              // Said of what is so now, with the result closed: outside a transaction that is what commits the change.
              const kept = (await this.inTransaction(connection))
                ? 'it is part of the transaction this query window has open'
                : 'it is committed'
              const made =
                prepared.statementType === StatementType.EXECUTE
                  ? 'If what it executes changes data, that change had already been made'
                  : 'The change it makes had already been made'
              info(
                `Cancelled while the rows this statement returns were arriving. ${made}, ` +
                  `and ${kept}: the cancel undid none of it. The grid has only the rows that had arrived.`
              )
            }
            // A ROLLBACK may have ended a failed transaction, in which the settings could not be changed:
            // profiling an earlier run left on is turned off now, and not only when this run is over.
            // The same goes for profiling this run could not start, whether or not an earlier run left it on.
            const settled =
              profile === null &&
              prepared.statementType === StatementType.TRANSACTION &&
              (this.profiling.has(tabId) || awaited)
            if (settled) {
              awaited = false
              await this.stopProfiling(tabId, connection)
            }
            if (
              (explained || settled || setting) &&
              request.plan === 'actual' &&
              !plansLost &&
              !this.profiling.has(tabId) &&
              !run.cancelled
            ) {
              try {
                profile = await this.startProfiling(tabId, connection)
                // After an EXPLAIN ANALYZE of a statement that changes data, DuckDB writes no profile for
                // the first query it then profiles. So that this is not the user's next statement, a query
                // of no account is that first one, and its profile, if it has one, is no statement's plan.
                if (explained) {
                  await connection.run('SELECT 1')
                  discard(profile)
                }
              } catch (error) {
                // A cancel may have interrupted the settings; the run stops with it, and that is all there is to say.
                if (!run.cancelled) info(`Actual plans are not available for the rest of this run: ${errorText(error).split('\n')[0]}`)
              }
            }
            // DuckDB writes no profile for the simplest statements; those have no plan to show.
            if (profile && cutOff) {
              // DuckDB stopped the query with the result; its profile has no rows or times in it.
              info('(no actual plan: the result was cut off at the row limit)')
            } else if (profile && !run.stopped && existsSync(profile)) {
              try {
                const plan = planFromProfile(readFileSync(profile, 'utf8'), '')
                emit({ ...scope, type: 'plan', planId: nextPlanId++, plan })
              } catch {
                // A profile that cannot be read is no reason to fail a query that ran.
              }
            }
            // USE is a SET to DuckDB. Recorded at once: if the script goes on to fail inside a
            // transaction, the connection cannot say where it is, and the window would show
            // the database the script left while the next script ran in this one. And what an ATTACH OR REPLACE
            // put under the window's name is recorded now, and not as the run ends: by then another window may
            // have attached another database under it.
            if ((prepared.statementType === StatementType.SET || entering) && !run.cancelled) {
              await this.syncDatabase(tabId, connection, entering)
            }
          } catch (error) {
            throw asStatementError(wellPlaced(error), prepared.statementType)
          } finally {
            prepared.destroySync()
          }
        }
      }
      }
    } catch (error) {
      if (run.cancelled) {
        run.stopped = true
      } else {
        status = 'error'
        const where = batches.length > 1 ? `Batch starting at line ${scriptLine(current.startLine, request.pieces)}:\n` : ''
        emit({ ...scope, type: 'message', severity: 'error', ...errorInScript(error, current, request.pieces, where) })
      }
    } finally {
      // The script may have changed database with USE. What it chose was recorded as it chose it: what is
      // under the window's name now may be what another window attached there since.
      // From here a cancel has nothing to interrupt; it must not hit the query below.
      const connection = run.connection
      run.connection = undefined
      // Also after a run that did not ask for plans: an earlier one may have had to leave profiling on.
      if (connection && !run.closeWhenDone) await this.stopProfiling(tabId, connection)
      if (connection && !run.closeWhenDone) {
        await this.syncDatabase(tabId, connection)
        place = this.placeOf(request)
      }
      this.runs.delete(tabId)
      if (run.closeWhenDone) this.dropConnection(tabId)
      run.finish()
    }

    // Not `cancelled`: a script that ran to its end must not be reported as stopped, or it may be run twice.
    if (run.stopped) {
      status = 'cancelled'
      emit({ ...scope, type: 'message', severity: 'info', text: 'Query was cancelled by user.' })
    } else if (status === 'ok' && messageCount === 0) {
      emit({ ...scope, type: 'message', severity: 'info', text: 'Commands completed successfully.' })
    }
    emit({ ...scope, type: 'runEnd', status, elapsedMs: Math.round(performance.now() - started), ...place })
  }

  /**
   * Attaches a database file. With `create` the file may be new; otherwise it
   * must exist, so that a stale path is an error and not a new empty database.
   */
  attach(options: {
    path: string
    readOnly: boolean
    create: boolean
    alias?: string
    unavailable?: { name: string; path: string }[]
  }): Promise<AttachResult> {
    return this.admin(async (connection) => {
      const path = resolve(options.path)
      const attached = await this.attachedDatabases(connection)
      const existing = attached.find((database) => database.path !== null && samePath(database.path, path))
      if (existing) return { name: existing.name, path: existing.path ?? path, readOnly: existing.readOnly, alreadyAttached: true }
      if (!options.create && !existsSync(path)) throw new Error(`The file "${path}" does not exist.`)

      // A database that is listed as not available is told by its file's real name, as an
      // attached one is above: the path it is remembered under is the one DuckDB reported,
      // which is not the one a link or a mapped folder leads to it by.
      const unavailable = options.unavailable ?? []
      const own = options.alias ? undefined : unavailable.find((entry) => samePath(entry.path, path))
      const reserved = unavailable.filter((entry) => entry !== own).map((entry) => entry.name)
      // DuckDB keeps the first three names for itself.
      const taken = new Set(
        ['system', 'temp', 'main', ...reserved, ...attached.map((database) => database.name)].map(foldName)
      )
      const base = options.alias || own?.name || basename(path, extname(path)) || 'database'
      let name = base
      for (let n = 2; taken.has(foldName(name)); n++) name = `${base}_${n}`

      await connection.run(`ATTACH ${literal(path)} AS ${ident(name)}${options.readOnly ? ' (READ_ONLY)' : ''}`)
      return { name, path: realPath(path), readOnly: options.readOnly, alreadyAttached: false }
    })
  }

  /**
   * Detaches a database, which closes its file. Tabs that were using it are
   * switched to the home database first: a connection whose database vanishes
   * can run nothing until it is given another one. With `discard`, the path of
   * its file, that file is deleted as well, and nothing is done if the database is another one by now or has
   * anything in it. Resolves to why the file could not be deleted, if so: the database is detached all the same.
   */
  detach(name: string, discard?: string): Promise<string | undefined> {
    return this.admin(async (connection) => {
      if (sameName(name, this.database)) throw new Error(`"${name}" is this session's own database and cannot be detached.`)
      await this.requireQuiet(name)
      const file = discard === undefined ? null : await this.emptyFile(connection, name, discard)
      const moved = await this.moveTabsOff(name)
      try {
        await connection.run(`DETACH ${ident(name)}`)
      } catch (error) {
        await this.moveTabsBack(moved, name)
        throw error
      }
      await this.dropFromSearchPaths(name)
      if (file === null) return undefined
      try {
        for (const path of [`${file}.wal`, file]) rmSync(path, { force: true })
        return undefined
      } catch (error) {
        return errorText(error)
      }
    })
  }

  /** The file of the database `name`. Throws unless it is `path` and has nothing in it. */
  private async emptyFile(connection: DuckDBConnection, name: string, path: string): Promise<string> {
    const database = byName(await this.attachedDatabases(connection), (entry) => entry.name, name)
    if (!database || database.path === null || !samePath(database.path, path)) {
      throw new Error(`"${name}" is no longer the database in "${path}".`)
    }
    const kinds = ['schemas', 'tables', 'views', 'types', 'functions']
    const found = kinds.map((kind) => `SELECT 1 FROM system.main.duckdb_${kind}() WHERE database_name = $1 AND NOT internal`)
    // DuckDB has no sequences of its own, and does not say of one whether it is.
    found.push('SELECT 1 FROM system.main.duckdb_sequences() WHERE database_name = $1')
    const reader = await connection.runAndReadAll(found.join(' UNION ALL '), [database.name])
    if (reader.getRows().length > 0) throw new Error(`"${name}" is not empty, so its file was not deleted.`)
    return database.path
  }

  /**
   * Reopens an attached database file read-only or read-write. Tabs using it
   * stay on it, in the schema and with the search path they had.
   */
  setReadOnly(name: string, readOnly: boolean): Promise<void> {
    return this.admin(async (connection) => {
      // Each refusal before the DETACH below is said to have changed nothing. A database that is not attached may
      // have been detached ahead of this, and the page must not take it for one this closed and could not open.
      const database = byName(await this.attachedDatabases(connection), (entry) => entry.name, name)
      if (!database) throw untouched(`Database "${name}" is not attached.`)
      if (database.path === null) throw untouched(`"${name}" is not a database file.`)
      if (database.readOnly === readOnly) return
      // Reopening is a DETACH and an ATTACH of the file by its path. What else the database was attached
      // with is not all known here, its key least of all, and without it the file could not be opened again:
      // so it is refused before anything is closed, rather than leave the user without their database.
      const how = unrepeatable(database)
      if (how !== null) {
        throw untouched(
          `"${database.name}" was attached with ${how}, which Query Workshop cannot repeat, so it was left as it is. ` +
            `To reopen it, run DETACH and then ATTACH in a query window, with the same ${database.encrypted ? 'key' : 'options'}${readOnly ? ' and READ_ONLY' : ''}.`
        )
      }

      // The kind of database is repeated where it is not DuckDB's own: the file may not say it of itself.
      const kind = database.type.toLowerCase() === 'duckdb' ? [] : [`TYPE ${ident(database.type)}`]
      const attach = (mode: boolean): Promise<unknown> => {
        const options = [...kind, ...(mode ? ['READ_ONLY'] : [])]
        return connection.run(
          `ATTACH ${literal(database.path!)} AS ${ident(database.name)}${options.length > 0 ? ` (${options.join(', ')})` : ''}`
        )
      }
      await this.requireQuiet(database.name).catch((error: unknown) => {
        throw untouched(errorText(error))
      })
      const moved = await this.moveTabsOff(name)
      try {
        await connection.run(`DETACH ${ident(database.name)}`)
      } catch (error) {
        await this.moveTabsBack(moved, database.name)
        throw error
      }
      try {
        await attach(readOnly)
      } catch (error) {
        // Put it back the way it was rather than leave the user without their database.
        const restored = await attach(database.readOnly).then(
          () => true,
          () => false
        )
        await this.moveTabsBack(moved, database.name)
        // Its file could not be opened either way, as when the drive it is on has dropped: it is detached
        // now, as by a detach, and a query window that still names it in its search path could look up
        // no name at all.
        if (!restored) await this.dropFromSearchPaths(database.name)
        throw error
      }
      await this.moveTabsBack(moved, database.name)
    })
  }

  /** Makes `database` the tab's current database. Resolves to its name as DuckDB spells it. */
  useDatabase(tabId: string, database: string): Promise<string> {
    const use = { closed: false }
    this.uses.set(use, tabId)
    // Dropped as the task begins, and also when it never does, as when the queue fails before it.
    return this.admin(async () => {
      this.uses.delete(use)
      // Its window was closed while this waited, and the task before it dropped the tab. A connection
      // made for it now would be left open for good, and the tab taken for one still there. Nothing
      // is changed, and the window that asked is gone, so what it is told does not matter.
      if (use.closed) return database
      await this.holdTabs(tabId)
      if (this.runs.has(tabId)) throw new Error('A query is running in this tab.')
      const existing = this.connections.get(tabId)
      if (existing) await this.switchTo(existing, database)
      // A tab without a connection gets one in `database` or none at all: one left behind in the
      // home database would run the tab's next script there, whatever its window shows.
      const connection = existing ?? (await this.connectionFor(tabId, database))
      this.stranded.delete(tabId)
      // Chosen in the dropdown: whatever database has the name now is the one the window is in.
      return this.syncDatabase(tabId, connection, true)
    }).finally(() => this.uses.delete(use))
  }

  /**
   * Runs a query again on its tab's connection and writes the whole result to
   * a Parquet file. The tab is busy meanwhile, and `cancel` stops it. The file
   * appears under its name only when it is complete.
   */
  async exportParquet(request: {
    tabId: string
    runId: string
    source: ResultSource
    path: string
    /** The name to write under until the file is complete. */
    part: string
    database?: string
    /** The file of `database`, as in a `RunRequest`. */
    file?: string | null
  }): Promise<ExportResult> {
    const { tabId, runId, source, path, part } = request
    let finish = (): void => undefined
    const finished = new Promise<void>((resolve) => (finish = resolve))
    const run: ActiveRun = { runId, cancelled: false, stopped: false, closeWhenDone: false, finished, finish, order: ++this.asked }
    // Waited for only when there is one: otherwise the tab is taken at once, before a run can take it.
    // Meanwhile it is in neither `runs` nor anything else a close looks in: it is listed with the runs
    // that wait, so that closing its window or cancelling it stops it, as it does them.
    if (this.runs.get(tabId)?.probe) {
      this.waiting.set(run, tabId)
      try {
        await this.afterProbes(tabId)
      } finally {
        this.waiting.delete(run)
      }
      // Nothing has been written, and the window, which may be closed, is given no connection.
      if (run.cancelled) return { rows: 0, cancelled: true }
    }
    if (this.runs.has(tabId)) throw new Error('A query is running in this query window. Save the results when it has finished.')
    this.runs.set(tabId, run)
    let finishing = false
    try {
      await this.adminQueue
      // Closed or cancelled while a database was being opened or closed: a window that was closed must
      // not be given a connection now, which nothing would ever close.
      if (run.cancelled) return { rows: 0, cancelled: true }
      const connection = await this.connectionFor(tabId, request.database, request.file, true)
      run.connection = connection
      // The user's own profiling, if they have turned it on, is off throughout: their file would otherwise hold
      // the profile of the query run again here, or of a lookup around it, in the place of their own query's.
      return await this.unprofiled(connection, async (): Promise<ExportResult> => {
        await this.rejoin(tabId, connection, true)
        await this.requireSameDatabase(tabId, connection, true)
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
        if (await this.inTransaction(connection)) {
          throw new Error('This query window has an open transaction. Commit it or roll it back before saving results as Parquet.')
        }
        // Before any of the work, which may take minutes, is done for a file that cannot be written.
        await checkReplaceable(path)
        // On Windows DuckDB takes either slash; elsewhere a backslash is part of a name.
        const target = process.platform === 'win32' ? part.replaceAll('\\', '/') : part
        const unreadable = 'This result cannot be saved as Parquet: its query could not be read as one statement.'
        // The columns of the result, to know which of them Parquet cannot hold as they are.
        const asked = await connection.extractStatements(source.sql).catch(() => null)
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
        const select = recast ? `SELECT ${columns.join(', ')} FROM (${source.sql}\n)` : source.sql
        const extracted = await connection.extractStatements(`COPY (${select}\n) TO ${literal(target)} (FORMAT parquet, USE_TMP_FILE false)`)
        if (extracted.count !== 1) throw new Error(unreadable)
        const prepared = await extracted.prepare(0)
        let rows: number
        let retyped: RetypedColumn[] = []
        try {
          if (run.cancelled) return { rows: 0, cancelled: true }
          // Read-only, so that a query that changes something, as nextval() does, fails instead of doing it twice.
          // That does not hold for a temporary sequence, which DuckDB lets a read-only transaction
          // take from. It cannot be stopped from that, only caught at it: the file would hold
          // other numbers than the grid shows, so it is not kept.
          const sequences = await this.temporarySequences(connection)
          await connection.run('BEGIN TRANSACTION READ ONLY')
          try {
            // A cancel that came while the sequences were read or the transaction begun interrupted one of
            // those, or nothing at all: it must still stop the save before it starts. The ROLLBACK below ends
            // the transaction, and the part file is deleted.
            if (run.cancelled) return { rows: 0, cancelled: true }
            // Where it replaces a file, which may be one that not everybody may read, nobody else may read the
            // rows until they have that file's permissions. Made here, as DuckDB would let everybody; it writes
            // into the file that is there, and with USE_TMP_FILE into no other first.
            if (existsSync(path)) writeFileSync(part, '', { mode: 0o600, flag: 'wx' })
            rows = (await this.stoppable(run, connection, () => prepared.run())).rowsChanged
          } catch (error) {
            if (!run.cancelled && /read-only mode/i.test(errorText(error))) {
              throw new Error('This query changes something when it runs, so it cannot be run again to save as Parquet. Save the result as CSV or JSON.')
            }
            if (!run.cancelled && widened && /Could not cast value .* to DECIMAL\(38,0\)/.test(errorText(error))) {
              throw new Error(
                'A whole number in this result has more than 38 digits, which is more than a Parquet file can hold without losing some of them. ' +
                  'Nothing was saved. Save the result as CSV or JSON.'
              )
            }
            throw error
          } finally {
            // From here a cancel has nothing left to stop, and it must not interrupt the ROLLBACK: the
            // window would be left inside a read-only transaction it never began.
            run.connection = undefined
            await connection.run('ROLLBACK').catch(() => {})
          }
          if (!run.cancelled && (await this.temporarySequences(connection)) !== sequences) {
            throw new Error(
              'This query takes from a temporary sequence each time it runs, so run again it gives other numbers than the grid shows. ' +
                'Nothing was saved, and the sequence has moved on. Save the result as CSV or JSON.'
            )
          }
          if (!run.cancelled) retyped = await this.retypedColumns(connection, target, names, types)
        } finally {
          prepared.destroySync()
        }
        if (run.cancelled) return { rows: 0, cancelled: true }
        // From here a cancel stops nothing, and is not said to have: the file gets its name, or an error says why not.
        finishing = true
        const moved = (): void => void this.placing.set(tabId, Date.now())
        moved()
        await finishFile(part, path, moved)
        return { rows, cancelled: false, ...(retyped.length > 0 ? { retyped } : {}) }
      })
    } catch (error) {
      if (run.cancelled && !finishing) return { rows: 0, cancelled: true }
      throw error
    } finally {
      this.placing.delete(tabId)
      discard(part)
      run.connection = undefined
      this.runs.delete(tabId)
      if (run.closeWhenDone) this.dropConnection(tabId)
      run.finish()
    }
  }

  /**
   * Whether a saved Parquet file is being put in place. Over an existing file on Windows it is copied, and
   * an engine killed meanwhile would leave the start of it there. Not said of a drive that has stopped answering.
   */
  isPlacing(): boolean {
    return [...this.placing.values()].some((at) => Date.now() - at < PLACING_STALL_MS)
  }

  /**
   * Whether a query window is inside BEGIN ... COMMIT, a failed transaction
   * that has not been rolled back included. Asked of the window's own
   * connection, between its runs; false when it cannot be told, as while a
   * query is running. A window without a connection has no transaction, and
   * is not given a connection for the asking: that would put it in the home
   * database, whatever database it was refused.
   */
  openTransaction(tabId: string): Promise<boolean> {
    // Being asked this very thing already, as for a page that has just connected: that answer is this one's
    // too. Answered false instead, the end of a run would say there is no transaction where there is one.
    const asked = this.probing.get(tabId)
    if (asked) return asked
    if (this.runs.has(tabId)) return Promise.resolve(false)
    const probe = (async (): Promise<boolean> => {
      try {
        // Only a detach or a USE that is going through the tabs' connections right now is waited for, and
        // outside `runs`, so the tab does not look busy meanwhile. Not the rest of the queue: the end of the
        // run that has just finished is held back until this is answered, and an attach that takes its time,
        // as one that replays a large file's log does, would keep the window showing a run with nothing to
        // cancel. One that starts going through the connections later waits for this to be answered first.
        while (this.tabsHeld) await this.tabsHeld.released
        // A run took the tab meanwhile, and nothing can be told of it until that has finished.
        if (this.runs.has(tabId)) return false
        const connection = this.connections.get(tabId)
        if (!connection) return false
        // The tab is busy while it is asked, so that nothing else takes its connection meanwhile.
        let finish = (): void => undefined
        const finished = new Promise<void>((resolve) => (finish = resolve))
        const run: ActiveRun = {
          runId: `transaction-${++this.probes}`,
          cancelled: false,
          stopped: false,
          closeWhenDone: false,
          finished,
          finish,
          probe: true
        }
        this.runs.set(tabId, run)
        try {
          // Also where a script has detached the connection's database: DuckDB lets a transaction stay open
          // there, and the window must say so, as the user has to end it before any file can be closed.
          return await this.inTransaction(connection)
        } finally {
          this.runs.delete(tabId)
          if (run.closeWhenDone) this.dropConnection(tabId)
          run.finish()
        }
      } finally {
        this.probing.delete(tabId)
      }
    })()
    this.probing.set(tabId, probe)
    return probe
  }

  /** For each query window whose saved Parquet file is being put in place, when more of it last was. */
  private readonly placing = new Map<string, number>()

  /**
   * The runs and exports asked for so far, as a mark for `tabsInTransaction`: those
   * asked for after it are not waited for.
   */
  askedSoFar(): number {
    return this.asked
  }

  /**
   * The query windows that are inside a transaction right now, a failed one
   * included. One that is running something is asked when it has finished.
   * Never rejects: a window that cannot be asked is left out.
   *
   * A run or export asked for after `before` is not waited for, and its window is
   * left out: it is a page's that has connected since, and it is told at the end
   * of its own run whether the window is inside a transaction. Waited for, a long
   * query run in a window kept through a reload would hold back the answer until
   * it had finished, and closing any window of that page waits for the answer.
   */
  async tabsInTransaction(before = Infinity): Promise<string[]> {
    const later = (run: ActiveRun): boolean => run.order !== undefined && run.order > before
    const asked = [...this.connections.keys()].map(async (tabId): Promise<string[]> => {
      try {
        for (let run = this.runs.get(tabId); run; run = this.runs.get(tabId)) {
          if (later(run)) return []
          await run.finished
        }
        return (await this.openTransaction(tabId)) ? [tabId] : []
      } catch {
        return []
      }
    })
    return (await Promise.all(asked)).flat()
  }

  /**
   * The database each query window's connection is in, as last seen. For a page that connects
   * to windows it did not see the last run of: ask once what was running for the page before
   * it has let go, since a run notes where its USE took it as it ends.
   */
  tabDatabaseList(): { tabId: string; database: string; file?: string | null }[] {
    return [...this.connections.keys()].map((tabId) => ({ tabId, database: this.databaseOf(tabId), ...this.fileOf(tabId) }))
  }

  cancel(tabId: string, runId: string): void {
    for (const [waiting, tab] of this.waiting) {
      if (tab === tabId && waiting.runId === runId) waiting.cancelled = true
    }
    const run = this.runs.get(tabId)
    if (!run || run.runId !== runId) return
    this.stopRun(run)
  }

  /** Cancels every running query but keeps the tabs' connections. */
  cancelAll(): void {
    for (const waiting of this.waiting.keys()) waiting.cancelled = true
    for (const run of this.runs.values()) this.stopRun(run)
  }

  /** Drops the tab's connection, cancelling whatever it is running first. */
  closeTab(tabId: string): void {
    for (const [waiting, tab] of this.waiting) {
      if (tab === tabId) waiting.cancelled = true
    }
    for (const [use, tab] of this.uses) {
      if (tab === tabId) use.closed = true
    }
    // An attach, detach or USE may be asking this connection something right now. Closed
    // under it, the connection would answer as one in a failed transaction does.
    if (!this.runs.has(tabId) && this.adminTasks > 0) this.closing.add(tabId)
    else this.closeNow(tabId)
  }

  private closeNow(tabId: string): void {
    const run = this.runs.get(tabId)
    if (run) {
      run.closeWhenDone = true
      this.stopRun(run)
    } else {
      this.dropConnection(tabId)
    }
  }

  /**
   * Marks a run cancelled, and interrupts whatever its connection is running. The run looks at the mark
   * before each query of the user's, and `stoppable` goes on interrupting one that has been started.
   */
  private stopRun(run: ActiveRun): void {
    run.cancelled = true
    run.connection?.interrupt()
    run.stop?.()
  }

  /** Lists user databases with their tables, views and columns, and their macros. */
  catalog(): Promise<CatalogDatabase[]> {
    return this.utility((connection) => this.readCatalog(connection))
  }

  /** DuckDB's keywords and function names, for the editor to suggest. */
  vocabulary(): Promise<Vocabulary> {
    return this.utility(async (connection) => {
      const read = async (sql: string): Promise<CellValue[][]> =>
        (await connection.runAndReadAll(sql)).getRowsJson() as CellValue[][]
      // DuckDB's own functions, named in full: the utility connection is in the home database, where a macro
      // of the same name would otherwise answer in their place. And here as in every lookup of the engine's own,
      // each key of an ORDER BY says ASC: a SET default_order = 'DESC' in any query window holds for this one too.
      const keywords = await read(
        `SELECT keyword_name, system.main.bool_or(keyword_category <> 'unreserved') FROM system.main.duckdb_keywords() GROUP BY 1 ORDER BY 1 ASC`
      )
      // Operators are functions too ("+", "**"); only those called by name are of use here, and DuckDB's own
      // only, which are called by their bare names from any database. The user's macros belong to a database
      // and a schema, and are named from the catalog, where those are known. Not only names in lower case:
      // a few of DuckDB's own have capitals in them (formatReadableSize), and are called by them as well.
      const functions = await read(
        `SELECT function_name, system.main.min(CASE function_type
            WHEN 'table' THEN 'table' WHEN 'table_macro' THEN 'table'
            WHEN 'aggregate' THEN 'aggregate' WHEN 'macro' THEN 'macro' ELSE 'scalar' END),
            system.main.bool_or(function_type IN ('table', 'table_macro')),
            -- unnest is listed as a table function only, but is mostly written in a SELECT list
            system.main.bool_or(function_type NOT IN ('table', 'table_macro')) OR function_name = 'unnest'
         FROM system.main.duckdb_functions()
         WHERE internal AND function_type <> 'pragma' AND system.main.regexp_matches(function_name, '^[A-Za-z][A-Za-z0-9_]*$')
         GROUP BY 1 ORDER BY 1 ASC`
      )
      return {
        keywords: keywords.map(([name, reserved]) => ({ name: String(name), reserved: reserved === true })),
        functions: functions.map(([name, kind, table, value]) => ({
          name: String(name),
          kind: kind as Vocabulary['functions'][number]['kind'],
          table: table === true,
          value: value === true
        }))
      }
    })
  }

  /**
   * Writes a script for a table or view, as Object Explorer's right-click menu
   * offers. Names are qualified with database and schema, so the script means
   * the same whichever database it is run in. CREATE is the exception: DuckDB
   * reports it relative to the object's database.
   */
  script(request: { action: ScriptAction; database: string; schema: string; name: string }): Promise<string> {
    return this.utility(async (connection) => {
      const { action, database, schema, name } = request
      const rows = async (sql: string, values: string[] = [database, schema, name]): Promise<CellValue[][]> =>
        (await connection.runAndReadAll(sql, values)).getRowsJson() as CellValue[][]

      // DuckDB's own functions are named in full throughout, for the reason `vocabulary` gives.
      const found = await rows(
        `SELECT 'table', sql FROM system.main.duckdb_tables() WHERE database_name = $1 AND schema_name = $2 AND table_name = $3
         UNION ALL
         SELECT 'view', sql FROM system.main.duckdb_views() WHERE database_name = $1 AND schema_name = $2 AND view_name = $3`
      )
      if (found.length === 0) {
        throw new Error(`"${schema}.${name}" no longer exists in "${database}". Refresh Object Explorer.`)
      }
      const [kind, createSql] = found[0] as [string, string | null]

      const quote = await this.quoter(connection)
      const target = [database, schema, name].map(quote).join('.')
      const format = (sql: string): Promise<string> => formatted(connection, sql)
      const columns = async (): Promise<{ name: string; type: string }[]> =>
        (
          await rows(
            `SELECT column_name, data_type FROM system.main.duckdb_columns()
             WHERE database_name = $1 AND schema_name = $2 AND table_name = $3 ORDER BY column_index ASC`
          )
        ).map(([column, type]) => ({ name: String(column), type: String(type) }))

      switch (action) {
        case 'selectTop':
          return `SELECT * FROM ${target} LIMIT ${PREVIEW_ROWS};`
        case 'summarize':
          return summarizeQuery(target, await columns(), quote)
        case 'drop':
          return `DROP ${kind === 'view' ? 'VIEW' : 'TABLE'} ${target};`
        case 'select': {
          // One column per line, as SSMS writes it, so columns are easy to remove.
          const list = (await columns()).map((column) => quote(column.name)).join(',\n       ')
          return `SELECT ${list || '*'}\nFROM ${target};`
        }
        case 'insert': {
          if (kind !== 'table') throw new Error(`"${schema}.${name}" is a view; rows cannot be inserted into it.`)
          const writable: { name: string; type: string }[] = []
          for (const column of await columns()) {
            // A generated column takes no value. DuckDB's catalog does not mark
            // them, but it refuses to plan an insert into one. Nothing is run.
            try {
              const probe = await connection.prepare(`INSERT INTO ${target} (${quote(column.name)}) VALUES (NULL)`)
              probe.destroySync()
              writable.push(column)
            } catch (error) {
              if (!/generated column/i.test(describeError(error))) writable.push(column)
            }
          }
          const names = writable.map((column) => quote(column.name)).join(', ')
          // SSMS-style placeholders, to be replaced with values. What is in them comes from the database,
          // which may not be the user's: written as it is, a name could hold a quote or a comment that
          // swallows the rest of the script, or a line "GO" and a batch of its own after it.
          const values = writable.map((column) => `<${placeholderName(column.name)}, ${placeholderType(column.type)}>`).join(', ')
          return separatorsQuoted(`INSERT INTO ${target} (${names})\nVALUES (${values});`)
        }
        case 'create': {
          if (typeof createSql !== 'string' || createSql.trim() === '') {
            throw new Error(`DuckDB has no CREATE statement for "${schema}.${name}".`)
          }
          const statements = [createSql]
          if (kind === 'table') {
            const indexes = await rows(
              `SELECT sql FROM system.main.duckdb_indexes()
               WHERE database_name = $1 AND schema_name = $2 AND table_name = $3 AND sql IS NOT NULL ORDER BY index_name ASC`
            )
            for (const [sql] of indexes) statements.push(String(sql))
          }
          // DuckDB writes "schema.name". If a database has the schema's name too,
          // that is ambiguous and the script would not run: name the database as well.
          // Only the object's own name is seen to. What a view's query names is written the
          // same way and is left as it is, since finding the names in it would take a parser:
          // a view that selects from its own schema still gives a script that has to be
          // touched up by hand when that schema shares its name with a database.
          if (await schemaIsDatabase(connection, schema)) {
            for (const [index, statement] of statements.entries()) {
              const lead = index > 0 ? ' ON ' : kind === 'view' ? 'CREATE VIEW ' : 'CREATE TABLE '
              // What DuckDB writes after the name: a table's columns at once, a view's after a space, or its AS.
              const next = kind === 'view' ? ' ' : '('
              // Whichever way DuckDB spelled the two names; anything else is left alone.
              for (const spelling of [schema, ident(schema)].flatMap((s) => [name, ident(name)].map((n) => `${s}.${n}`))) {
                const at = statement.indexOf(`${lead}${spelling}${next}`)
                if (index === 0 ? at !== 0 : at === -1) continue
                statements[index] = `${statement.slice(0, at)}${lead}${target}${statement.slice(at + lead.length + spelling.length)}`
                break
              }
            }
          }
          const laidOut: string[] = []
          for (const statement of statements) laidOut.push(await format(statement))
          // DuckDB writes the names in its CREATE statements as they were typed, and the formatter
          // puts a column of a view's query on a line of its own: a name "go" could be left alone there.
          return separatorsQuoted(laidOut.join('\n\n'))
        }
      }
    })
  }

  /**
   * Writes a script for a macro, as Object Explorer's right-click menu offers. SELECT and DROP name
   * it in full, as `script` does; CREATE names it relative to its database, so that it can make the
   * macro again in another. Every overload is written, as DuckDB makes and drops them together.
   */
  scriptMacro(request: {
    action: MacroScriptAction
    database: string
    schema: string
    name: string
    table: boolean
  }): Promise<string> {
    return this.utility(async (connection) => {
      const { action, database, schema, name, table } = request
      // DuckDB's own functions are named in full, for the reason `vocabulary` gives.
      const found = (
        await connection.runAndReadAll(
          `SELECT parameters, parameter_types, macro_definition FROM system.main.duckdb_functions()
           WHERE database_name = $1 AND schema_name = $2 AND function_name = $3 AND function_type = $4 AND NOT internal`,
          [database, schema, name, table ? 'table_macro' : 'macro']
        )
      ).getRowsJson() as CellValue[][]
      if (found.length === 0) {
        throw new Error(`"${schema}.${name}" no longer exists in "${database}". Refresh Object Explorer.`)
      }
      const quote = await this.quoter(connection)
      const target = [database, schema, name].map(quote).join('.')
      if (action === 'drop') return `DROP ${table ? 'MACRO TABLE' : 'MACRO'} ${target};`

      const overloads = found.map(([parameters, types]) => macroParameters(parameters, types))
      const signatures = await this.macroSignatures(connection, target, name, table, overloads)
      // Without them, every parameter is written as if it had no default, and the script says so.
      const written =
        signatures ??
        overloads.map((parameters, overload) => ({
          overload,
          parameters: parameters.map((parameter) => ({ ...parameter, default: null }))
        }))
      const note = signatures
        ? ''
        : '-- DuckDB did not say which parameters of this macro have defaults, or what they are. Check them before running this.\n'

      if (action === 'select') {
        // SSMS-style placeholders for the values a call must give; a parameter with a default may be left out.
        // What is in them comes from the database, and is written as Script as INSERT writes it.
        const calls = written.map(({ parameters }) => {
          const values = parameters
            .filter((parameter) => parameter.default === null)
            .map((parameter) => `<${placeholderName(parameter.name)}${parameter.type === null ? '' : `, ${placeholderType(parameter.type)}`}>`)
            .join(', ')
          return table ? `SELECT *\nFROM ${target}(${values});` : `SELECT ${target}(${values});`
        })
        // Overloads that differ only in parameters with defaults are called the same way.
        return note + separatorsQuoted([...new Set(calls)].join('\n\n'))
      }

      // DuckDB writes "schema.name" for a table or view; the same is written here, and for the same
      // reason the database is named too when a database has the schema's name.
      const relative = (await schemaIsDatabase(connection, schema)) ? target : [schema, name].map(quote).join('.')
      const definitions = written.map(({ overload, parameters }) => {
        const list = parameters
          .map(
            (parameter) =>
              `${quote(parameter.name)}${parameter.type === null ? '' : ` ${parameter.type}`}` +
              `${parameter.default === null ? '' : ` := ${parameter.default}`}`
          )
          .join(', ')
        // A table macro's query is bracketed when there are overloads: bare, the comma before the
        // next would be read as part of the query.
        const body = String(found[overload][2])
        return `(${list}) AS ${table ? `TABLE ${written.length > 1 ? `(${body})` : body}` : body}`
      })
      // A table macro's query is laid out as a query; the formatter only crowds an expression.
      const statement = `CREATE MACRO ${relative}${definitions.join(',\n    ')};`
      const create = table ? await formatted(connection, statement) : statement
      // The body is written as DuckDB keeps it, with the names in it as they were typed, and the formatter
      // may put one of them on a line of its own: a name "go" could be left alone there.
      return note + separatorsQuoted(create)
    })
  }

  /**
   * A macro's overloads with the defaults of their parameters, in the order DuckDB lists them, or
   * null when DuckDB would not say. Its catalog lists the parameters without their defaults, but
   * the error for a call that no overload can take lists each overload as it was made. The call
   * gives one argument, by a name no overload has: DuckDB turns it down before it looks at the
   * macro's body, so nothing the body names is read, opened or contacted.
   */
  private async macroSignatures(
    connection: DuckDBConnection,
    target: string,
    name: string,
    table: boolean,
    overloads: MacroParameter[][]
  ): Promise<MacroSignature[] | null> {
    const taken = new Set(overloads.flat().map((parameter) => parameter.name.toLowerCase()))
    let unknown = 'queryworkshop_no_such_parameter'
    while (taken.has(unknown)) unknown += '_'
    const call = `${target}(${ident(unknown)} := NULL)`
    try {
      const probe = await connection.prepare(table ? `SELECT * FROM ${call}` : `SELECT ${call}`)
      probe.destroySync()
      return null
    } catch (error) {
      return macroSignatures(error instanceof Error ? error.message : String(error), name, overloads)
    }
  }

  /** Writes a name as it is when DuckDB reads it as that name, and in double quotes otherwise. */
  private async quoter(connection: DuckDBConnection): Promise<(identifier: string) => string> {
    if (!this.keywords) {
      // Words that cannot stand as a name without quotes. Words DuckDB lists as unreserved can.
      const words = (
        await connection.runAndReadAll(
          `SELECT keyword_name FROM system.main.duckdb_keywords() WHERE keyword_category <> 'unreserved'`
        )
      ).getRowsJson() as CellValue[][]
      this.keywords = new Set(words.map(([word]) => String(word).toLowerCase()))
    }
    const keywords = this.keywords
    // A name "go" is quoted too: written alone on a line, as a column of a SELECT is, it would
    // read as a batch separator.
    return (identifier) =>
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier) &&
      !keywords.has(identifier.toLowerCase()) &&
      identifier.toLowerCase() !== 'go'
        ? identifier
        : ident(identifier)
  }

  /**
   * Reformats a script with DuckDB's own formatter, `duckdb_format_sql`, at
   * its default settings: the formatter the DuckDB CLI ships with. `GO` lines
   * stay where they are. A batch that does not parse is left untouched and
   * reported, since the formatter would rearrange it without complaint. So is
   * a batch whose formatted text would no longer mean the same. `pieces` is as in a `RunRequest`.
   */
  format(script: string, pieces?: PieceLine[]): Promise<FormatResult> {
    return this.utility(async (connection) => {
      const parts = splitScript(script)
      const batchCount = parts.filter((part) => part.kind === 'batch' && part.hasCode).length
      const problems: string[] = []

      for (const part of parts) {
        if (part.kind !== 'batch' || !part.hasCode) continue
        const where = batchCount > 1 ? `Batch starting at line ${scriptLine(part.startLine, pieces)}: ` : ''
        try {
          // Throws on a syntax error, which is then reported for this batch.
          await connection.extractStatements(part.sql)
          const reader = await connection.runAndReadAll('SELECT system.main.duckdb_format_sql($1)', [part.sql])
          let formatted = reader.getRows()[0]?.[0]
          if (typeof formatted !== 'string' || formatted.trim() === '') continue
          // The formatter works on text, not on a parse tree, and has no notion of GO.
          // Only layout (and the case of keywords) may differ from what was typed.
          if (!sameTokens(part.sql, formatted)) {
            problems.push(`${where}formatting would change more than the layout of this SQL, so it was left as it was.`)
            continue
          }
          if (splitScript(formatted).some((piece) => piece.kind === 'separator')) {
            problems.push(
              `${where}formatting would put the name "go" alone on a line, where it reads as a batch separator. ` +
                'Put it in double quotes and format again.'
            )
            continue
          }
          if (part.sql.endsWith('\n') && !formatted.endsWith('\n')) formatted += '\n'
          part.sql = formatted
        } catch (error) {
          // The batch is said also with a line: the status bar has room for the first line of this only.
          problems.push(where + errorInScript(error, part, pieces, '').text)
        }
      }
      return { sql: joinScript(parts), problems }
    })
  }

  /**
   * Closes every query window's connection, which rolls back what each had left open. For
   * shutting down, once nothing is running in them and no attach, detach or USE is under way.
   */
  closeTabs(): void {
    for (const tabId of [...this.connections.keys()]) this.dropConnection(tabId)
  }

  /**
   * Writes what was committed in each database file that is open read-write into the file itself,
   * so that none of it is left only in the file's .wal. One at a time, with `progress` called before
   * and after each, since a large one can take minutes. On a connection of its own: the utility
   * connection may be opening another database meanwhile, which DuckDB cannot be stopped in, and
   * one database does not wait for another to open. One that cannot be written now is left to
   * closing, which writes each database out as it closes it. Never rejects.
   */
  async checkpointAll(progress: () => void = () => undefined): Promise<void> {
    let connection: DuckDBConnection | undefined
    try {
      connection = await this.instance.connect()
      for (const database of await this.attachedDatabases(connection)) {
        // Only DuckDB's own files have a .wal; a database it cannot write to has nothing to write.
        if (database.readOnly || database.path === null || database.type.toLowerCase() !== 'duckdb') continue
        progress()
        try {
          await connection.run(`CHECKPOINT ${ident(database.name)}`)
        } catch (error) {
          // Detached meanwhile, or its drive is gone: the rest are still written.
          console.error(`Could not write "${database.name}" out of its .wal file:`, error)
        }
        progress()
      }
    } catch (error) {
      console.error('Could not write the databases out of their .wal files:', error)
    } finally {
      connection?.closeSync()
    }
  }

  close(): void {
    try {
      this.closeTabs()
      this.utilityConnection?.closeSync()
      this.utilityConnection = undefined
      this.clock?.connection.closeSync()
      this.clock = undefined
      this.instance.closeSync()
    } finally {
      // Also when closing failed: the profiles in it hold the text of queries.
      // Not a folder of someone else's that took its name after something cleaning the temporary folder took it away.
      if (this.profileFolder && isOwnFolder(this.profileFolder)) discard(this.profileFolder.path, true)
      this.profileFolder = undefined
    }
  }

  /** A new file for DuckDB to write the profiles of a query window to, in a folder only this user can read. */
  private profilePath(): string {
    // Made again if something cleaning the temporary folder took it away meanwhile. That its name is
    // there is not enough: on Linux another user who saw the name may have made a folder of their own
    // under it since, open to them, and would read the profiles written there and could change them.
    if (!this.profileFolder || !isOwnFolder(this.profileFolder)) {
      const path = mkdtempSync(join(tmpdir(), `queryworkshop-profiles-${process.pid}-`))
      this.profileFolder = { path, made: lstatSync(path) }
    }
    return join(this.profileFolder.path, `${randomUUID()}.json`)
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
  private async temporarySequences(connection: DuckDBConnection): Promise<string> {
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
  private async temporaryObjects(connection: DuckDBConnection): Promise<string | null> {
    // DuckDB's own functions, named in full, for the reason `context` gives; and sorted here, since
    // ordering is looked up along the search path too.
    const read = async (sql: string): Promise<string[]> =>
      ((await connection.runAndReadAll(sql)).getRowsJson() as CellValue[][]).map((row) => JSON.stringify(row))
    try {
      return await this.unprofiled(connection, async () => {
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
      const reader = await this.unprofiled(connection, () =>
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
      return await this.unprofiled(connection, async () => {
        // Picked out here, as the queries name nothing but DuckDB's own functions, for the reason `context` gives.
        const rows = async (sql: string): Promise<Json[][]> => (await connection.runAndReadAll(sql)).getRowsJson() as Json[][]
        const settings = (await rows('SELECT name, value FROM system.main.duckdb_settings()')).filter(([name]) =>
          RESULT_SETTINGS.includes(String(name))
        ) as SettingValue[]
        // The system and temporary catalogs cannot be detached, and the temporary one is the connection's own.
        const databases = (await rows('SELECT database_name, database_oid, path, type FROM system.main.duckdb_databases()'))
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

  /**
   * DuckDB's numbers for the databases attached now, each with its name and its file; null when the connection cannot say.
   * Asked just before and after a statement of the user's, whose profile is read after it:
   * unprofiled, so that this query's profile does not take its place, in the file actual
   * plans are read from or in a file of the user's own.
   */
  private async databaseOids(connection: DuckDBConnection): Promise<Map<string, { name: string; path: string | null }> | null> {
    try {
      const reader = await this.unprofiled(connection, () =>
        connection.runAndReadAll('SELECT database_oid, database_name, path FROM system.main.duckdb_databases()')
      )
      return new Map(
        (reader.getRowsJson() as Json[][]).map(([oid, name, path]) => [
          String(oid),
          { name: String(name), path: typeof path === 'string' && path !== '' ? path : null }
        ])
      )
    } catch {
      return null
    }
  }

  /** The time zone the connection writes a TIMESTAMPTZ in, which a script may SET. Null when it cannot say. */
  private async timeZone(connection: DuckDBConnection): Promise<string | null> {
    try {
      const reader = await connection.runAndReadAll("VALUES (system.main.current_setting('TimeZone'))")
      const zone = reader.getRows()[0][0]
      return typeof zone === 'string' ? zone : null
    } catch {
      return null
    }
  }

  /**
   * Has DuckDB write every TIMESTAMPTZ of `instants` as it does in the time zone
   * `zone`: with the offset that held there on the value's own date, and the years
   * before our era and the values without end as DuckDB writes those. It is asked
   * of a connection kept for this, since the query window's own is busy handing
   * over the result. Nothing is called by name, so no macro can answer instead.
   */
  private zonedTexts(zone: string, instants: Instants): Promise<void> {
    const next = this.clockQueue.then(async () => {
      this.clock ??= { connection: await this.instance.connect(), zone: null }
      const clock = this.clock
      if (clock.zone !== zone) {
        clock.zone = null
        await clock.connection.run(`SET TimeZone = ${literal(zone)}`)
        clock.zone = zone
      }
      const write = async (texts: Map<bigint, string | null>, type: DuckDBType, value: (key: bigint) => DuckDBValue): Promise<void> => {
        if (texts.size === 0) return
        const keys = [...texts.keys()]
        const reader = await clock.connection.runAndReadAll('SELECT CAST($1 AS VARCHAR[])', [listValue(keys.map(value))], [LIST(type)])
        const written = reader.getRows()[0][0]
        if (!(written instanceof DuckDBListValue)) return
        for (const [index, key] of keys.entries()) {
          const text = written.items[index]
          if (typeof text === 'string') texts.set(key, text)
        }
      }
      await write(instants.micros, TIMESTAMPTZ, (micros) => new DuckDBTimestampTZValue(micros))
      await write(instants.nanos, TIMESTAMPTZ_NS, (nanos) => new DuckDBTimestampTZNanosecondsValue(nanos))
    })
    this.clockQueue = next.catch(() => undefined)
    return next
  }

  /**
   * The rows of a chunk that has TIMESTAMPTZ values in the columns marked, with
   * each of those as DuckDB writes it in `zone`.
   */
  private async zonedRows(chunk: DuckDBDataChunk, types: DuckDBType[], marked: boolean[], zone: string): Promise<CellValue[][]> {
    const values = chunk.getRows()
    const instants: Instants = { micros: new Map(), nanos: new Map() }
    for (const row of values) {
      for (const [index, value] of row.entries()) {
        if (marked[index]) collectInstants(value, instants)
      }
    }
    try {
      await this.zonedTexts(zone, instants)
    } catch {
      // Those DuckDB did not write are written in UTC, with its offset: another way to write the same moment.
    }
    const converter = zonedConverter(instants)
    return values.map((row) => row.map((value, index) => converter(value, types[index], converter))) as CellValue[][]
  }

  /** The columns a Parquet file just written holds as another type than the result had. None when the file cannot be asked. */
  private async retypedColumns(connection: DuckDBConnection, file: string, names: string[], types: DuckDBType[]): Promise<RetypedColumn[]> {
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

  /**
   * Runs `query`, a query of the user's or one as long, that a cancel of `run` must stop. DuckDB forgets
   * an interrupt that comes before a query has begun, and a query begins only when one of the threads Node
   * runs such work on takes it up: that may be a while after it was asked for, seconds when other query
   * windows' queries keep those threads busy. So once the run is cancelled, whether before the query was
   * asked for or while it runs, its connection is interrupted again and again until the query has ended.
   * Nothing else is asked of the connection meanwhile, and an interrupt that comes after the query has
   * ended is forgotten as the next one begins. A query whose result is streamed may be handed over as soon
   * as it has begun, with the rest of it to run as its rows are read: `run` sees to that one as it closes it.
   */
  private async stoppable<T>(run: ActiveRun, connection: DuckDBConnection, query: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setInterval> | undefined
    const stop = (): void => {
      connection.interrupt()
      timer ??= setInterval(() => connection.interrupt(), INTERRUPT_AGAIN_MS)
    }
    run.stop = stop
    try {
      const running = query()
      if (run.cancelled) stop()
      return await running
    } finally {
      run.stop = undefined
      clearInterval(timer)
    }
  }

  /**
   * The statements of a batch, each read from its own text: DuckDB looks for the place of an error, also of
   * one that comes while the statement runs, in the text the statement was read from, and in that of
   * a whole batch it finds another place for any but the first, or none. All are read before any is run, as
   * the batch is. Null when it is not certain that these are the batch's statements, one for one: only when each
   * piece is a whole statement to DuckDB does it end every one of them where the pieces end. Null too for a
   * batch of one, and for one that does not parse, whose error is to be of the whole batch.
   */
  private async readAlone(
    connection: DuckDBConnection,
    batch: string,
    pieces: StatementPiece[],
    run: ActiveRun
  ): Promise<DuckDBExtractedStatements[] | null> {
    // DuckDB reads no further than a NUL.
    if (batch.includes('\0') || (pieces.length < 2 && !(pieces[0]?.start > 0))) return null
    const read: DuckDBExtractedStatements[] = []
    for (const { text } of pieces) {
      if (run.cancelled) return null
      const extracted = await connection.extractStatements(text).catch(() => null)
      if (extracted?.count !== 1) return null
      read.push(extracted)
    }
    // A piece that ends in a line comment is whole also where DuckDB has the comment go on after it.
    if (batch.includes('--') && (await connection.extractStatements(batch)).count !== read.length) return null
    return read
  }

  /**
   * The plan DuckDB gives for one statement, as JSON. The statement is not run. Null for one that DuckDB would
   * have to run part of to plan it: a PIVOT that does not list the values it pivots on, wherever it stands in
   * the statement, which DuckDB reads as several statements, the first of which finds those values.
   */
  private explain(connection: DuckDBConnection, sql: string): Promise<string | null> {
    // Unprofiled: under profiling_coverage = 'all' DuckDB writes a profile of an EXPLAIN too, in a file of
    // the user's. Prepared unprofiled as well, since DuckDB settles at that point whether it is profiled.
    return this.unprofiled(connection, async () => {
      // Run as a string, anything after the first statement would be executed. So check there is one only.
      // On a line of its own, so that an error shows the statement's lines as they are, each one further down.
      const extracted = await connection.extractStatements(`EXPLAIN (FORMAT JSON)\n${sql}`)
      if (extracted.count !== 1) throw new Error('This could not be read as one statement.')
      const prepared = await extracted.prepare(0)
      try {
        // Known once it is prepared, which runs none of them yet.
        if (prepared.statementType === StatementType.MULTI) return null
        const rows = (await prepared.runAndReadAll()).getRowsJson() as CellValue[][]
        // Which plans come back depends on the explain_output setting.
        const row =
          rows.find(([key]) => key === 'physical_plan') ?? rows.find(([key]) => key === 'logical_opt') ?? rows[0]
        if (!row || typeof row[1] !== 'string') throw new Error('DuckDB did not return a plan for this statement.')
        return row[1]
      } finally {
        prepared.destroySync()
      }
    })
  }

  /**
   * Has DuckDB write what each query on the connection really did to a file,
   * and gives the file's path. Throws when the settings cannot be changed, as
   * in a failed transaction.
   */
  private async startProfiling(tabId: string, connection: DuckDBConnection): Promise<string> {
    // An earlier run may not have been able to put the settings back.
    await this.stopProfiling(tabId, connection)
    if (this.profiling.has(tabId)) throw new Error('the settings of this query window cannot be changed right now.')
    // The user's own profiling may be on, and its file is theirs. Their switch is turned off first, which
    // DuckDB writes no profile of: under profiling_coverage = 'all' it would write one even of the VALUES
    // that reads the other settings, in the place of the profile of the user's last query.
    const mode = await this.profilingMode(connection)
    if (mode !== null) await connection.run('RESET enable_profiling')
    this.profilingModes.delete(connection)
    let path: string
    try {
      const reader = await connection.runAndReadAll(
        "VALUES (system.main.current_setting('profiling_output'), system.main.current_setting('profiling_coverage'))"
      )
      const [output, coverage] = reader.getRowsJson()[0] as CellValue[]
      path = this.profilePath()
      this.profiling.set(tabId, {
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
    // `moveProfile`, would each have a profile written, and that would be shown as a statement's plan.
    await connection.run("SET profiling_coverage = 'select'")
    await connection.run("SET enable_profiling = 'json'")
    await connection.run(`SET profiling_output = ${literal(path.replaceAll('\\', '/'))}`)
    this.profilingModes.set(connection, 'json')
    return path
  }

  /**
   * Has DuckDB write the profiles of the tab's connection to a new file, and
   * gives its path. For when the file it wrote to could not be deleted, which
   * leaves that file behind, or its folder has been taken away. Throws when
   * the file cannot be made or the setting cannot be changed.
   */
  private async moveProfile(tabId: string, connection: DuckDBConnection): Promise<string> {
    const profiling = this.profiling.get(tabId)
    if (!profiling) throw new Error('actual plans are not being taken in this query window.')
    // A temporary folder that cannot be written to makes this throw.
    const path = this.profilePath()
    await connection.run(`SET profiling_output = ${literal(path.replaceAll('\\', '/'))}`)
    profiling.path = path
    return path
  }

  /**
   * Whether the folder of profiles is gone, or is not the one made, as after something cleaning the
   * temporary folder took it away. DuckDB would then fail a statement it had run, for want of a place
   * to write its profile.
   */
  private profileFolderGone(): boolean {
    return !this.profileFolder || !isOwnFolder(this.profileFolder)
  }

  /**
   * Whether DuckDB failed a statement only for want of writing its profile, which it writes once the
   * statement has run: the statement did what it does, and only its plan is missing. The error names
   * the file, whose name is the tab's alone.
   */
  private profileUnwritten(tabId: string, error: unknown): boolean {
    const profiling = this.profiling.get(tabId)
    return profiling !== undefined && errorText(error).includes(basename(profiling.path))
  }

  /**
   * Puts the profiling settings back as they were before `startProfiling`.
   * When that fails, as it does in a failed transaction, it is left for the
   * tab's next run: for the ROLLBACK in it, or else for its end.
   */
  private async stopProfiling(tabId: string, connection: DuckDBConnection): Promise<void> {
    const before = this.profiling.get(tabId)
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
    this.profilingModes.delete(connection)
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
    this.profilingModes.set(connection, before.mode)
    this.profiling.delete(tabId)
    discard(before.path)
  }

  /**
   * Sends one result, and resolves to how that ended. `zone` is the time zone
   * of the connection, for a result with a TIMESTAMPTZ in it. `changing` says
   * that the statement changes data, and has done so by now; `query` that it has rows to show, and not only a count.
   */
  private async emitResult(
    result: DuckDBResult,
    run: ActiveRun,
    scope: { tabId: string; runId: string },
    resultId: number,
    emit: Emit,
    info: (text: string) => void,
    { source, zone, query, changing }: { source?: ResultSource; zone: string | null; query: boolean; changing: boolean }
  ): Promise<ResultOutcome> {
    if (!query) {
      if (result.returnType === ResultReturnType.CHANGED_ROWS) info(`(${plural(result.rowsChanged, 'row')} affected)`)
      return 'whole'
    }

    const names = result.columnNames()
    const types = result.columnTypes()
    const columns: ColumnInfo[] = names.map((name, i) => ({
      name,
      // A named type such as JSON says VARCHAR of itself, also inside another; its name is what the user wrote.
      type: typeLabel(types[i]),
      align: NUMERIC_TYPES.has(types[i].typeId) ? 'right' : 'left',
      numbers: numberShape(types[i])
    }))
    emit({ ...scope, type: 'resultStart', resultId, columns, source })
    const instants = types.map(hasInstant)
    const zoned = instants.includes(true)

    let rowCount = 0
    let truncated = false
    // Whether DuckDB had no more rows to give. Not so after a cancel or an error part of the way.
    let complete = false
    // Set where a cancel stopped the rows of a change that it could no longer stop.
    let left = false
    try {
      while (!truncated) {
        if (run.cancelled) {
          // There may have been more rows. For a query that is all a cancel can have stopped, and it did.
          // A statement that changes data has made its whole change before it hands over the first row
          // of it, and closing its result commits that: the statement was not stopped, and the script
          // is only if more of it was still to run. Called cancelled, the change might be made twice.
          if (changing) left = true
          else run.stopped = true
          break
        }
        const chunk = await result.fetchChunk()
        if (!chunk || chunk.rowCount === 0) {
          complete = true
          break
        }
        // Without a zone to go by they are written in UTC, which says so of itself.
        let rows = zoned ? await this.zonedRows(chunk, types, instants, zone ?? 'UTC') : (chunk.convertRows(cellConverter) as CellValue[][])
        const room = this.rowLimit - rowCount
        if (rows.length > room) {
          rows = rows.slice(0, room)
          truncated = true
        }
        if (rows.length > 0) {
          rowCount += rows.length
          emit({ ...scope, type: 'rows', resultId, rows })
        }
      }
    } finally {
      const partial = !complete && !truncated
      emit({ ...scope, type: 'resultEnd', resultId, rowCount, truncated, ...(partial ? { partial } : {}) })
    }
    if (left) return 'left'
    if (run.stopped) return 'whole'
    info(
      truncated
        ? `(first ${plural(rowCount, 'row')} shown; the result was cut off at the row limit)`
        : `(${plural(rowCount, 'row')})`
    )
    return truncated ? 'cutOff' : 'whole'
  }

  /**
   * Reads the rows a statement still has to give after its result was cut off at the row limit, and keeps none,
   * where it must run to its end: see `droppable`. Left to closing the result, that would be done on this
   * thread, where nothing else, a cancel least of all, can happen meanwhile. Resolves to how the result ended:
   * a cancel ends this as it ends `emitResult`.
   */
  private async readRest(result: DuckDBResult, run: ActiveRun, changing: boolean): Promise<ResultOutcome> {
    for (;;) {
      if (run.cancelled) {
        if (changing) return 'left'
        run.stopped = true
        return 'whole'
      }
      // One that is not streamed, as that of an EXECUTE or an INSERT ... RETURNING is not, has run to its end.
      if (!result.isStreaming) return 'cutOff'
      const chunk = await result.fetchChunk()
      if (!chunk || chunk.rowCount === 0) return 'cutOff'
    }
  }

  /**
   * The tab's connection. A new one starts in `database`; if that is not
   * attached this throws and the tab stays without a connection, so that a
   * script never runs in a database other than the one its window shows. So it
   * does when `file`, the file that the window knows `database` by, or null for
   * none, is not the one attached under the name now: undefined when the window
   * does not know. `saving` is for a save as Parquet.
   */
  private async connectionFor(tabId: string, database?: string, file?: string | null, saving = false): Promise<DuckDBConnection> {
    const existing = this.connections.get(tabId)
    if (existing) return existing
    const asked = database || this.database
    const connection = await this.instance.connect()
    try {
      // A new connection starts in the home database, but in another one where a script has detached that.
      const start = await this.currentDatabase(connection)
      if (!start || !sameName(start, asked)) {
        await this.switchTo(connection, asked).catch(() => {
          throw notAttached(asked)
        })
      }
      if (file !== undefined) {
        const path = (await this.currentEntry(connection))?.identity.path ?? null
        // As in `sameDatabase`: the file system is asked only where the texts differ.
        const same = path === file || (path !== null && file !== null && samePath(path, file))
        if (!same) throw replacedMeanwhile(asked, saving)
      }
    } catch (error) {
      connection.closeSync()
      throw error
    }
    this.connections.set(tabId, connection)
    await this.syncDatabase(tabId, connection)
    return connection
  }

  /**
   * Makes `database` the connection's current database, in that database's
   * default schema. Throws, with the connection where it was, when it cannot.
   *
   * `USE name` alone will not do: DuckDB takes the name for a schema of the
   * current database before it takes it for a database, and the script would
   * then run somewhere other than where its window says.
   *
   * A statement that fails inside an open transaction makes DuckDB abort it,
   * and a COMMIT after that throws its changes away. So what is attached is
   * read first, with a query that fails only where the transaction has failed
   * already, and only a USE that will go through is sent.
   */
  private switchTo(connection: DuckDBConnection, database: string): Promise<void> {
    // Unprofiled: what is asked here, and the USE, would each have a profile written in a file of the user's
    // under profiling_coverage = 'all', and a window is moved between runs, from the dropdown.
    return this.unprofiled(connection, () => this.switchToNow(connection, database))
  }

  /** What `switchTo` does, with the user's own profiling as it is. */
  private async switchToNow(connection: DuckDBConnection, database: string): Promise<void> {
    const where = async (): Promise<[string, string]> => {
      const reader = await connection.runAndReadAll('VALUES (system.main.current_database(), system.main.current_schema())')
      const [current, schema] = reader.getRows()[0]
      return [String(current), String(schema)]
    }
    // DuckDB's own function, named in full, and the names compared here: see `context`. DuckDB lists
    // the databases attached now, whatever transaction the connection is in, and a stranded connection
    // can read them too. One in a failed transaction cannot, and has nothing left to lose.
    const listed = await connection.runAndReadAll('SELECT database_name, type FROM system.main.duckdb_databases()').then(
      (reader) => reader.getRows().map(([name, type]) => ({ name: String(name), type: String(type) })),
      () => undefined
    )
    const entry = listed && byName(listed, (attached) => attached.name, database)
    // The name alone must not be tried for a database that is not there: it may be a
    // schema of the current database, and going there would replace the search path.
    if (listed && !entry) throw notAttached(database)
    // With the schema named too, the first name can only be a database. Every DuckDB file has a main,
    // which cannot be dropped. A database of another kind, as an attached Postgres one, may have none:
    // there it is tried only where a USE that fails costs nothing, outside a transaction.
    const main = !entry || entry.type.toLowerCase() === 'duckdb' || !(await this.inTransaction(connection))
    let used = false
    if (main) {
      used = await connection.run(`USE ${ident(database)}.main`).then(
        () => true,
        () => false
      )
    }
    let before: [string, string] | undefined
    if (!used) {
      // The name alone is all that reaches the default schema of a database without a main.
      // Where the connection is now, to go back to; a stranded connection cannot say.
      before = await where().catch(() => undefined)
      await connection.run(`USE ${ident(database)}`)
    }
    if (sameName((await where())[0], database)) return
    // The name was taken for a schema after all.
    if (before) await connection.run(`USE ${ident(before[0])}.${ident(before[1])}`).catch(() => undefined)
    throw notAttached(database)
  }

  /**
   * Puts a stranded tab back in the database its window shows, if that
   * database is attached again. Throws when it is not: the tab's connection is
   * in the home database, and nothing may run there under another name. `saving` is for a save as Parquet.
   */
  private async rejoin(tabId: string, connection: DuckDBConnection, saving = false): Promise<void> {
    if (!this.stranded.has(tabId)) return
    const database = this.databaseOf(tabId)
    // Another database may have been opened under its name meanwhile, from a file of the same name in another
    // folder say. The connection is not taken there: it stays at home, and the tab stranded, until its window
    // picks a database. Where it cannot be told, the switch below fails as well.
    const recorded = this.tabIdentities.get(tabId)
    const now = await this.listedDatabases(connection).then(
      (listed) => byName(listed.databases, (entry) => entry.name, database),
      () => undefined
    )
    if (recorded && now && !sameDatabase(recorded, now.identity)) throw replacedMeanwhile(database, saving)
    await this.switchTo(connection, database).catch(() => {
      throw notAttached(database)
    })
    this.stranded.delete(tabId)
  }

  /**
   * Throws, and nothing is to run, when the connection's database has been detached, or when the database
   * attached under its name now is another than the one the tab went into: DuckDB would run the window's
   * script there, under the name its window shows. Where the connection cannot say, as inside a failed
   * transaction, the script is left to run, and fails there unless it ends the transaction. `saving` is for a
   * save as Parquet.
   */
  private async requireSameDatabase(tabId: string, connection: DuckDBConnection, saving = false): Promise<void> {
    const entry = await this.currentEntry(connection)
    if (entry === null) throw notAttached(this.databaseOf(tabId))
    if (entry === undefined || !sameName(entry.name, this.databaseOf(tabId))) return
    const recorded = this.tabIdentities.get(tabId)
    if (recorded && !sameDatabase(recorded, entry.identity)) throw replacedMeanwhile(entry.name, saving)
  }

  /**
   * Whether the tab's connection is in the database the tab went into, and not in another attached under its
   * name since, as `requireSameDatabase` asks. False where the connection cannot say, or its database has been
   * detached.
   */
  private async stillThere(tabId: string, connection: DuckDBConnection): Promise<boolean> {
    const entry = await this.currentEntry(connection)
    if (!entry) return false
    // Under another name, it is recorded as the window's whatever is said here: see `syncDatabase`.
    if (!sameName(entry.name, this.databaseOf(tabId))) return true
    const recorded = this.tabIdentities.get(tabId)
    return !recorded || sameDatabase(recorded, entry.identity)
  }

  private dropConnection(tabId: string): void {
    const connection = this.connections.get(tabId)
    if (!connection) return
    this.connections.delete(tabId)
    this.tabDatabases.delete(tabId)
    this.tabIdentities.delete(tabId)
    this.stranded.delete(tabId)
    connection.closeSync()
    const profiling = this.profiling.get(tabId)
    if (profiling) discard(profiling.path)
    this.profiling.delete(tabId)
  }

  private databaseOf(tabId: string): string {
    return this.tabDatabases.get(tabId) ?? this.database
  }

  /** The file of the database the tab went into, null for one without a file. Left out where that is not known. */
  private fileOf(tabId: string): { file?: string | null } {
    const identity = this.tabIdentities.get(tabId)
    return identity ? { file: identity.path } : {}
  }

  /**
   * Where a run leaves its tab, for the end of the run: the tab's database and that database's file. A tab
   * without a connection, which is refused one where its database is gone or is another one now, is still
   * where its window has it. The file that has the name now is not said then: the window would take it for
   * its own, and the next run would go there.
   */
  private placeOf(request: RunRequest): { database: string; file?: string | null } {
    const { tabId, database, file } = request
    if (this.connections.has(tabId)) return { database: this.databaseOf(tabId), ...this.fileOf(tabId) }
    return { database: database ?? this.database, ...(file === undefined ? {} : { file }) }
  }

  /**
   * Throws when the tab is no longer in the database its script was sent for.
   * A detach or a change of database that was under way when the script came
   * has been waited for, and may have moved the tab: run all the same, the
   * script would change another database than the one its window showed.
   */
  private requireStillIn(tabId: string, asked: string | undefined): void {
    const now = this.databaseOf(tabId)
    if (asked !== undefined && !sameName(asked, now)) throw movedMeanwhile(asked, now)
  }

  /**
   * The connection's current database; null if that database has been
   * detached; undefined if the connection cannot say right now, as inside a
   * failed transaction, where every statement but ROLLBACK is refused.
   */
  private async currentDatabase(connection: DuckDBConnection): Promise<string | null | undefined> {
    const entry = await this.currentEntry(connection)
    return entry && entry.name
  }

  /** As `currentDatabase`, with the identity of that database. */
  private async currentEntry(
    connection: DuckDBConnection
  ): Promise<{ name: string; identity: DatabaseIdentity } | null | undefined> {
    try {
      const listed = await this.listedDatabases(connection)
      // current_database() echoes whatever spelling USE was given; report the attached name instead.
      return byName(listed.databases, (entry) => entry.name, listed.current) ?? null
    } catch {
      return undefined
    }
  }

  /**
   * The databases attached now, each with its identity, and the connection's current database as
   * current_database() gives it. Throws where the connection cannot say, as in a failed transaction.
   */
  private listedDatabases(
    connection: DuckDBConnection
  ): Promise<{ current: string; databases: { name: string; identity: DatabaseIdentity }[] }> {
    return this.unprofiled(connection, async () => {
      // A connection still names a database that has been detached, so the attached ones are read with it.
      // Nothing but the two functions, named in full: anything else, an operator included, is looked up
      // along the search path, and fails when that names a detached database, be it the current one or not.
      const reader = await connection.runAndReadAll(
        'SELECT system.main.current_database(), database_name, database_oid, path, type FROM system.main.duckdb_databases()'
      )
      const rows = reader.getRowsJson() as Json[][]
      return {
        current: String(rows[0][0]),
        databases: rows.map(([, name, oid, path, type]) => ({ name: String(name), identity: identityOf(oid, path, type) }))
      }
    })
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
  private async unprofiled<T>(connection: DuckDBConnection, task: () => Promise<T>): Promise<T> {
    let mode: string | null
    try {
      mode = await this.profilingMode(connection)
      // The switch alone: the file and the other profiling settings stay as the user made them. DuckDB
      // writes no profile of the RESET, nor of the SET that turns the switch on again, whatever the coverage.
      if (mode !== null) await connection.run('RESET enable_profiling')
    } catch {
      return task()
    }
    if (mode === null) return task()
    const on = mode
    // Off meanwhile: so a lookup made inside this one does not turn the switch on again when it is done.
    this.profilingModes.set(connection, null)
    try {
      return await task()
    } finally {
      // Tried twice: a cancel that interrupts the first must not leave the user's profiling off.
      const restore = (): Promise<unknown> => connection.run(`SET enable_profiling = ${literal(on)}`)
      await restore()
        .catch(restore)
        .then(
          () => this.profilingModes.set(connection, on),
          // Then it is asked again next time.
          () => this.profilingModes.delete(connection)
        )
    }
  }

  /**
   * The connection's enable_profiling setting, null when profiling is off. Asked of the connection only
   * when not known: a new connection has the default coverage, under which DuckDB writes no profile for a
   * VALUES, and after a statement of the user's that may have changed it this asks once.
   */
  private async profilingMode(connection: DuckDBConnection): Promise<string | null> {
    const known = this.profilingModes.get(connection)
    if (known !== undefined) return known
    const reader = await connection.runAndReadAll(`VALUES (system.main.current_setting('enable_profiling'))`)
    const value = reader.getRows()[0][0]
    const mode = typeof value === 'string' ? value : null
    this.profilingModes.set(connection, mode)
    return mode
  }

  /**
   * Records the connection's current database, if it can be told, and returns the recorded one. The database
   * a name stands for is noted as the tab goes into it, and also where `entered` says the tab chose it, or an
   * ATTACH OR REPLACE of its own that has just run may have put another under that name; not otherwise. A run that
   * ends where it began, or a statement that does not move the window, must not make another database
   * attached under the name meanwhile the window's own.
   */
  private async syncDatabase(tabId: string, connection: DuckDBConnection, entered = false): Promise<string> {
    // A stranded tab's connection is at home, but its window is not, and nothing has run there.
    if (this.stranded.has(tabId)) return this.databaseOf(tabId)
    const entry = await this.currentEntry(connection)
    if (entry) {
      const known = this.tabDatabases.get(tabId)
      if (entered || known === undefined || !sameName(known, entry.name) || !this.tabIdentities.has(tabId)) {
        this.tabIdentities.set(tabId, entry.identity)
      }
      this.tabDatabases.set(tabId, entry.name)
    }
    return this.databaseOf(tabId)
  }

  /**
   * Whether the connection is inside BEGIN ... COMMIT. Outside one, every
   * statement gets a transaction id of its own. Starts and ends nothing.
   */
  private async inTransaction(connection: DuckDBConnection): Promise<boolean> {
    try {
      // Named in full, so that it is found whatever the search path; and as VALUES, which is not profiled
      // under the default coverage. Unprofiled for 'all': this is asked between runs too.
      const id = async (): Promise<string> =>
        String((await connection.runAndReadAll('VALUES (system.main.txid_current())')).getRows()[0][0])
      return await this.unprofiled(connection, async () => (await id()) === (await id()))
    } catch {
      // A failed transaction refuses everything until it is rolled back.
      return true
    }
  }

  /**
   * Whether the connection is inside a transaction that has failed, which DuckDB
   * ends with a rollback whether it is told to commit or to roll back. Starts and
   * ends nothing, and asks nothing that could fail inside a healthy one.
   */
  private async failedTransaction(connection: DuckDBConnection): Promise<boolean> {
    try {
      // Unprofiled, for the reason `inTransaction` gives.
      await this.unprofiled(connection, () => connection.runAndReadAll('VALUES (system.main.txid_current())'))
      return false
    } catch (error) {
      // Told by DuckDB's wording, and not by the failure alone: a cancel that interrupts this fails it too.
      return /Current transaction is aborted/i.test(errorText(error))
    }
  }

  /**
   * Throws unless it is safe to close a database's file: a running script may
   * be using it, and an open transaction keeps the file open inside DuckDB
   * even after DETACH, so that it could not be opened again.
   */
  private async requireQuiet(name: string): Promise<void> {
    // A tab being asked whether it is in a transaction is not running anything, and is done in a moment.
    await this.holdTabs()
    if (this.runs.size > 0) {
      throw new Error(`A query is running. Cancel it or wait for it to finish before closing "${name}".`)
    }
    for (const [tabId, connection] of this.connections) {
      // A tab whose database a script detached answers nothing, which would look
      // like a failed transaction. Its connection is sent home to be asked, but its
      // window is not told, so the tab stays marked as stranded and runs nothing there.
      if ((await this.currentDatabase(connection)) === null) {
        await this.switchTo(connection, this.database).then(
          () => this.stranded.add(tabId),
          () => undefined
        )
      }
      if (await this.inTransaction(connection)) {
        throw new Error(
          `A query window has an open transaction. Commit it or roll it back before closing "${name}".`
        )
      }
    }
  }

  /**
   * Waits until no tab, or only `tabId` when given, is being asked whether it
   * is in a transaction. Such a probe waits for nothing once it has started.
   */
  private async afterProbes(tabId?: string): Promise<void> {
    const probes = (): ActiveRun[] =>
      [...this.runs].flatMap(([tab, run]) => (run.probe && (tabId === undefined || tab === tabId) ? [run] : []))
    for (let pending = probes(); pending.length > 0; pending = probes()) {
      await Promise.all(pending.map((run) => run.finished))
    }
  }

  /**
   * For the admin task under way, before it goes through the tabs' connections: no tab starts being
   * asked whether it is in a transaction from now until the task is over, and those that are being
   * asked, all of them or only `tabId`'s, are let finish. The hold is taken before the wait, so that
   * no probe can start between the two.
   */
  private async holdTabs(tabId?: string): Promise<void> {
    if (!this.tabsHeld) {
      let release = (): void => undefined
      const released = new Promise<void>((resolve) => (release = resolve))
      this.tabsHeld = { released, release }
    }
    await this.afterProbes(tabId)
  }

  /** Runs attach, detach and USE one at a time, on the utility connection. */
  private admin<T>(task: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
    this.adminTasks++
    const next = this.adminQueue
      .then(() => this.utility(task))
      .finally(() => {
        this.adminTasks--
        this.tabsHeld?.release()
        this.tabsHeld = undefined
        // Each of them runs alone, so between two nothing is asking a tab's connection anything, but
        // for a tab being asked about its transaction, which `closeNow` leaves to finish first.
        // Dropped now and not after the last: the next one would take a closed window's open
        // transaction for a reason to refuse, and nobody can end that transaction any more.
        for (const tabId of this.closing) this.closeNow(tabId)
        this.closing.clear()
      })
    this.adminQueue = next.catch(() => undefined)
    return next
  }

  private async attachedDatabases(connection: DuckDBConnection): Promise<AttachedDatabase[]> {
    const reader = await connection.runAndReadAll(
      'SELECT database_name, database_oid, path, readonly, type, encrypted, options FROM system.main.duckdb_databases() WHERE NOT internal ORDER BY database_oid ASC'
    )
    return (reader.getRowsJson() as Json[][]).map(([name, oid, path, readOnly, type, encrypted, options]) => ({
      name: String(name),
      oid: String(oid),
      path: typeof path === 'string' ? path : null,
      readOnly: readOnly === true,
      type: String(type),
      encrypted: encrypted === true,
      // A map comes as its entries, each a key and a value.
      options: [
        ...(Array.isArray(options)
          ? options.map((option) => String(option !== null && typeof option === 'object' && 'key' in option ? option.key : option))
          : []),
        ...(this.unlistedOptions.get(String(oid)) ?? [])
      ]
    }))
  }

  /**
   * Switches every tab that is on `name` to the home database and returns
   * them, each with the search path it had, for `moveTabsBack`.
   */
  private async moveTabsOff(name: string): Promise<MovedTab[]> {
    const moved: MovedTab[] = []
    for (const [tabId, database] of [...this.tabDatabases]) {
      if (!sameName(database, name)) continue
      const connection = this.connections.get(tabId)
      // A stranded tab's connection is at home already, and the path it has there is not one of `name`.
      const asked = connection && !this.stranded.has(tabId) ? await this.searchPath(connection) : null
      const identity = this.tabIdentities.get(tabId)
      moved.push({ tabId, searchPath: asked || null, ...(identity ? { identity } : {}) })
    }
    await this.moveTabsTo(
      moved.map((tab) => tab.tabId),
      this.database
    )
    return moved
  }

  /**
   * Puts the tabs `moveTabsOff` moved back in `database`, each in the schema
   * and with the search path it had. One whose path cannot be put back is in
   * the database's main schema, as a tab that goes there for the first time.
   */
  private async moveTabsBack(moved: MovedTab[], database: string): Promise<void> {
    await this.moveTabsTo(
      moved.map((tab) => tab.tabId),
      database
    )
    // Back in the database they were in, or stranded where it could not be opened: in both, the one they knew.
    for (const { tabId, identity } of moved) {
      if (identity && this.connections.has(tabId)) this.tabIdentities.set(tabId, identity)
    }
    for (const { tabId, searchPath } of moved) {
      const connection = this.connections.get(tabId)
      if (!connection || searchPath === null || this.stranded.has(tabId)) continue
      try {
        // The path is as DuckDB gave it, with the database in every entry; its first entry is the current schema.
        // Unprofiled, as is everything these tabs are asked, for the reason `switchTo` gives.
        await this.unprofiled(connection, () => connection.run(`SET search_path = ${literal(searchPath)}`))
      } catch {
        continue
      }
      // A path DuckDB reads otherwise than it wrote it must not take the tab out of its database.
      const current = await this.currentDatabase(connection)
      if (typeof current !== 'string' || !sameName(current, database)) await this.switchTo(connection, database).catch(() => undefined)
    }
  }

  /**
   * Takes a detached database out of the search path of every tab that still
   * names it there: DuckDB looks every name along the whole path, and fails
   * for one that is gone. The tabs that were in it have been moved already;
   * the first entry of a path is the schema the tab is in, so one is left.
   */
  private async dropFromSearchPaths(name: string): Promise<void> {
    for (const [tabId, connection] of this.connections) {
      // A stranded tab's connection is at home, with a path of nothing else.
      if (this.stranded.has(tabId)) continue
      const path = await this.searchPath(connection)
      if (!path) continue
      const entries = searchPathEntries(path)
      const kept = entries.filter((entry) => entry.database === undefined || !sameName(entry.database, name))
      if (kept.length === entries.length) continue
      const reset = kept.length > 0 ? `SET search_path = ${literal(kept.map((entry) => entry.text).join(','))}` : 'RESET search_path'
      await this.unprofiled(connection, () => connection.run(reset)).catch(() => undefined)
    }
  }

  /**
   * The connection's search path as DuckDB writes it, which is empty for one that was never set; null when it
   * cannot say. Unprofiled: it is asked of every window as a database is detached, between the user's runs.
   */
  private async searchPath(connection: DuckDBConnection): Promise<string | null> {
    try {
      const reader = await this.unprofiled(connection, () =>
        connection.runAndReadAll(`VALUES (system.main.current_setting('search_path'))`)
      )
      const path = reader.getRows()[0][0]
      return typeof path === 'string' ? path : null
    } catch {
      return null
    }
  }

  private async moveTabsTo(tabs: string[], database: string): Promise<void> {
    for (const tabId of tabs) {
      const connection = this.connections.get(tabId)
      if (!connection) continue
      try {
        await this.switchTo(connection, database)
        this.stranded.delete(tabId)
        await this.syncDatabase(tabId, connection)
      } catch {
        // The window shows `database`, or is about to, and the connection could not follow it there.
        // The database the tab knew is not this one, which is noted once the tab gets there. Kept, it would
        // tell a window put home by a detach, on its next run, that its home database had been replaced.
        // `moveTabsBack` gives a tab put back in the database it was in the one it knew there.
        this.tabDatabases.set(tabId, database)
        this.tabIdentities.delete(tabId)
        this.stranded.add(tabId)
      }
    }
  }

  /** Runs tasks on the utility connection one at a time. */
  private utility<T>(task: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
    const next = this.utilityQueue.then(async () => {
      this.utilityConnection ??= await this.instance.connect()
      return task(this.utilityConnection)
    })
    this.utilityQueue = next.catch(() => undefined)
    return next
  }

  private async readCatalog(connection: DuckDBConnection): Promise<CatalogDatabase[]> {
    const query = async (sql: string): Promise<CellValue[][]> =>
      (await (await connection.runAndReadAll(sql)).getRowsJson()) as CellValue[][]

    // DuckDB's own functions, named in full: a table macro of the same name in the home database would
    // otherwise answer in their place.
    const databases = await this.attachedDatabases(connection)
    const objects = await query(
      `SELECT database_name, schema_name, table_name, 'table' FROM system.main.duckdb_tables() WHERE NOT internal
       UNION ALL
       SELECT database_name, schema_name, view_name, 'view' FROM system.main.duckdb_views() WHERE NOT internal
       ORDER BY 1 ASC, 2 ASC, 3 ASC`
    )
    const columns = await query(
      `SELECT database_name, schema_name, table_name, column_name, data_type, is_nullable
       FROM system.main.duckdb_columns() WHERE NOT internal
       ORDER BY database_name ASC, schema_name ASC, table_name ASC, column_index ASC`
    )
    // An overload is a row of its own. DuckDB lists them in no order of its own: fewest parameters first.
    const macros = await query(
      `SELECT database_name, schema_name, function_name, function_type = 'table_macro', parameters, parameter_types
       FROM system.main.duckdb_functions() WHERE NOT internal AND function_type IN ('macro', 'table_macro')
       ORDER BY 1 ASC, 2 ASC, 3 ASC, 4 ASC, system.main.len(parameters) ASC, system.main.array_to_string(parameters, ',') ASC`
    )

    const key = (...parts: CellValue[]): string => JSON.stringify(parts)
    const byDatabase = new Map<string, CatalogDatabase>()
    for (const database of databases) {
      byDatabase.set(database.name, {
        name: database.name,
        path: database.path,
        readOnly: database.readOnly,
        objects: [],
        macros: [],
        // The app reopens a remembered database with nothing but its path, its name and whether it is
        // read-only. One that needs its kind, a key or other options to open would fail at every launch.
        // DuckDB knows a SQLite file by its header, as it does when the app opens one, so that kind needs no TYPE.
        ...(REOPENABLE_TYPES.has(database.type.toLowerCase()) && unrepeatable(database) === null ? {} : { reopenable: false })
      })
    }

    const byObject = new Map<string, CatalogObject>()
    for (const [database, schema, name, kind] of objects) {
      const object: CatalogObject = {
        kind: kind === 'view' ? 'view' : 'table',
        schema: String(schema),
        name: String(name),
        columns: []
      }
      byDatabase.get(String(database))?.objects.push(object)
      byObject.set(key(database, schema, name), object)
    }
    for (const [database, schema, table, column, type, nullable] of columns) {
      byObject.get(key(database, schema, table))?.columns.push({
        name: String(column),
        type: String(type),
        nullable: nullable === true
      })
    }
    const byMacro = new Map<string, CatalogMacro>()
    for (const [database, schema, name, table, parameters, types] of macros) {
      const id = key(database, schema, name, table)
      let macro = byMacro.get(id)
      if (!macro) {
        macro = { schema: String(schema), name: String(name), table: table === true, overloads: [] }
        byMacro.set(id, macro)
        byDatabase.get(String(database))?.macros.push(macro)
      }
      macro.overloads.push(macroParameters(parameters, types))
    }
    return [...byDatabase.values()]
  }
}
