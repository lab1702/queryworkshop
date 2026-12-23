/** The statements of a batch, as DuckDB reads them. */
import type { DuckDBConnection, DuckDBExtractedStatements, DuckDBPreparedStatement } from '@duckdb/node-api'
import type { Batch } from '../shared/batches'
import { statementPieces } from '../shared/plans'
import type { StatementPiece } from '../shared/plans'
import { lineEnds, placed } from './errorPlaces'
import type { ActiveRun } from './runs'

export class BatchStatements {
  readonly count: number
  /** How many statements the batch has as it is written, which a PIVOT may make fewer than DuckDB runs. */
  readonly written: number
  /** Which of those each statement is of, counted from 0, once asked for. */
  private placesWritten?: Promise<number[]>
  /** The text of each statement, when it is certain which text is which statement's. */
  private readonly sources: StatementPiece[] | null

  private constructor(
    private readonly connection: DuckDBConnection,
    private readonly sql: string,
    private readonly pieces: StatementPiece[],
    /** Each statement as read from its own text, or null where they were read as one batch: see `readAlone`. */
    private readonly alone: DuckDBExtractedStatements[] | null,
    private readonly together: DuckDBExtractedStatements | null
  ) {
    this.count = alone?.length ?? together!.count
    this.written = pieces.length
    this.sources = pieces.length === this.count ? pieces : null
  }

  /**
   * Parses the whole batch up front: a syntax error anywhere in a batch
   * stops it before any of its statements run, as in SSMS.
   */
  static async read(connection: DuckDBConnection, { sql }: Batch, run: ActiveRun): Promise<BatchStatements> {
    const pieces = statementPieces(sql)
    const alone = await readAlone(connection, sql, pieces, run)
    return new BatchStatements(connection, sql, pieces, alone, alone ? null : await connection.extractStatements(sql))
  }

  /** The text of a statement; undefined when it is not certain which text is its. */
  textOf(index: number): string | undefined {
    return this.sources?.[index].text
  }

  /** Where a statement is in the batch; undefined when it is not certain which text is its. */
  pieceOf(index: number): StatementPiece | undefined {
    return this.sources?.[index]
  }

  /**
   * Which statement of the batch as it is written a statement is of, counted from 0. DuckDB runs a PIVOT that does not
   * list its values as several. Where it is not certain, it is the statement's own place among those DuckDB runs.
   */
  async writtenAs(index: number): Promise<number> {
    if (this.sources) return index
    this.placesWritten ??= this.readPlaces()
    return (await this.placesWritten)[index] ?? index
  }

  /** Where the statement of the batch as it is written is that a statement is of; undefined when it is not certain which. */
  async writtenPiece(index: number): Promise<StatementPiece | undefined> {
    if (this.sources) return this.sources[index]
    this.placesWritten ??= this.readPlaces()
    const place = (await this.placesWritten)[index]
    return place === undefined ? undefined : this.pieces[place]
  }

  /** Whether a statement is the last of the batch as it is written, or it is not certain that it is not. */
  async isLast(index: number): Promise<boolean> {
    if (this.sources) return index === this.count - 1
    this.placesWritten ??= this.readPlaces()
    const place = (await this.placesWritten)[index]
    return place === undefined || place === this.written - 1
  }

  private async readPlaces(): Promise<number[]> {
    const places: number[] = []
    for (const [place, { text }] of this.pieces.entries()) {
      const { count } = await this.connection.extractStatements(text).catch(() => ({ count: 0 }))
      for (let each = 0; each < count; each++) places.push(place)
    }
    return places.length === this.count ? places : []
  }

  prepare(index: number): Promise<DuckDBPreparedStatement> {
    return this.alone ? this.alone[index].prepare(0) : this.together!.prepare(index)
  }

  /** Prepares a statement once more. DuckDB prepares a statement of a batch once only, so from the text read anew. */
  async prepareAgain(index: number): Promise<DuckDBPreparedStatement> {
    return this.alone
      ? (await this.connection.extractStatements(this.pieces[index].text)).prepare(0)
      : (await this.connection.extractStatements(this.sql)).prepare(index)
  }

  /** An error of a statement, with the place it names in the batch, or none where that cannot be told. */
  placed(index: number, error: unknown): unknown {
    const { text, start } = this.pieces[index] ?? { text: '', start: 0 }
    if (this.alone) return placed(error, text, lineEnds(this.sql.slice(0, start)), start)
    // The first statement of a batch starts where the batch does, but for what is in front of it.
    return index === 0 ? error : placed(error, null, 0, 0)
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
async function readAlone(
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
