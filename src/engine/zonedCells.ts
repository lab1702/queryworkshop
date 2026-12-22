/** The TIMESTAMPTZ values of a result, which DuckDB is asked to write in the time zone of the query window. */
import {
  DuckDBArrayValue,
  DuckDBListValue,
  DuckDBMapValue,
  DuckDBStructValue,
  DuckDBTimestampTZNanosecondsValue,
  DuckDBTimestampTZValue,
  DuckDBTupleValue,
  DuckDBTypeId,
  DuckDBUnionValue,
  LIST,
  TIMESTAMPTZ,
  TIMESTAMPTZ_NS,
  listValue
} from '@duckdb/node-api'
import type { DuckDBConnection, DuckDBDataChunk, DuckDBType, DuckDBValue, DuckDBValueConverter, Json } from '@duckdb/node-api'
import type { CellValue } from '../shared/protocol'
import { cellConverter } from './cells'
import { typeHas } from './columnTypes'
import { literal } from './text'

/** TIMESTAMPTZ in both its precisions. */
const INSTANT_TYPES: ReadonlySet<DuckDBTypeId> = new Set([DuckDBTypeId.TIMESTAMP_TZ, DuckDBTypeId.TIMESTAMP_TZ_NS])
export const hasInstant = (type: DuckDBType): boolean => typeHas(type, INSTANT_TYPES)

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

/** Writes TIMESTAMPTZ values as DuckDB does, on a connection of its own that `connect` makes when it is first needed. */
export class ZonedCells {
  /** The connection, and the time zone it is set to; null when not known. */
  private clock?: { connection: DuckDBConnection; zone: string | null }
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly connect: () => Promise<DuckDBConnection>) {}

  /**
   * Has DuckDB write every TIMESTAMPTZ of `instants` as it does in the time zone
   * `zone`: with the offset that held there on the value's own date, and the years
   * before our era and the values without end as DuckDB writes those. It is asked
   * of a connection kept for this, since the query window's own is busy handing
   * over the result. Nothing is called by name, so no macro can answer instead.
   */
  private texts(zone: string, instants: Instants): Promise<void> {
    const next = this.queue.then(async () => {
      this.clock ??= { connection: await this.connect(), zone: null }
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
    this.queue = next.catch(() => undefined)
    return next
  }

  /**
   * The rows of a chunk that has TIMESTAMPTZ values in the columns marked, with
   * each of those as DuckDB writes it in `zone`.
   */
  async rows(chunk: DuckDBDataChunk, types: DuckDBType[], marked: boolean[], zone: string): Promise<CellValue[][]> {
    const values = chunk.getRows()
    const instants: Instants = { micros: new Map(), nanos: new Map() }
    for (const row of values) {
      for (const [index, value] of row.entries()) {
        if (marked[index]) collectInstants(value, instants)
      }
    }
    try {
      await this.texts(zone, instants)
    } catch {
      // Those DuckDB did not write are written in UTC, with its offset: another way to write the same moment.
    }
    const converter = zonedConverter(instants)
    return values.map((row) => row.map((value, index) => converter(value, types[index], converter))) as CellValue[][]
  }

  close(): void {
    this.clock?.connection.closeSync()
    this.clock = undefined
  }
}
