/** Where in the user's script each statement of a batch is, for the counts and the progress that are said of it. */
import { scriptPlace } from '../shared/batches'
import type { Batch } from '../shared/batches'
import { codeStart } from '../shared/plans'
import type { StatementPiece } from '../shared/plans'
import type { PieceLine, ScriptPlace } from '../shared/protocol'

/**
 * The places of the statements of a batch, asked for in their order. The lines are counted on from the statement
 * before: from the start of the batch for each, a script of thousands of statements would take seconds.
 */
export class StatementPlaces {
  private line: number
  /** Where that line begins in the batch. */
  private start = 0

  constructor(
    private readonly batch: Batch,
    private readonly pieces: PieceLine[] | undefined
  ) {
    this.line = batch.startLine
  }

  /** Where the first word of a statement is, past the comments in front of it. */
  of({ text, start }: Pick<StatementPiece, 'text' | 'start'>): ScriptPlace {
    const at = start + codeStart(text)
    const ends = /\r\n|\r|\n/g
    ends.lastIndex = this.start
    for (let end = ends.exec(this.batch.sql); end && end.index < at; end = ends.exec(this.batch.sql)) {
      this.line++
      this.start = ends.lastIndex
    }
    return scriptPlace({ line: this.line, column: at - this.start + 1 }, this.pieces)
  }
}
