/**
 * The values of a result as they cross to the window. The library reads most of them well; what it gets
 * wrong, or writes otherwise than DuckDB does, is seen to here.
 */
import {
  DuckDBArrayType,
  DuckDBArrayValue,
  DuckDBBlobValue,
  DuckDBDateValue,
  DuckDBDecimalValue,
  DuckDBGeometryValue,
  DuckDBIntervalValue,
  DuckDBListType,
  DuckDBListValue,
  DuckDBMapType,
  DuckDBMapValue,
  DuckDBStructType,
  DuckDBStructValue,
  DuckDBStructVector,
  DuckDBTimestampMillisecondsValue,
  DuckDBTimestampSecondsValue,
  DuckDBTimestampTZValue,
  DuckDBTupleValue,
  DuckDBTypeId,
  DuckDBUnionType,
  DuckDBUnionValue,
  DuckDBVariantValue,
  JsonDuckDBValueConverter,
  VARIANT
} from '@duckdb/node-api'
import type { DuckDBType, DuckDBValue, DuckDBValueConverter, Json } from '@duckdb/node-api'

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
export const cellConverter: DuckDBValueConverter<Json> = (value, type, converter) => {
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
 * value's own date. Such values are written by DuckDB instead: see `ZonedCells`.
 * Where one is not, as inside a VARIANT, it is at least written in UTC and says so.
 */
DuckDBTimestampTZValue.timezoneOffsetInMinutes = 0
