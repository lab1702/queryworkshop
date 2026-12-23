/** What is known of a run while it is under way: for a cancel to stop it by, and for its script to go through. */
import type { DuckDBConnection } from '@duckdb/node-api'
import type { Batch } from '../shared/batches'
import type { StatementPiece } from '../shared/plans'
import type { RunEvent, RunRequest, ScriptPlace } from '../shared/protocol'
import type { FilesRead } from './filesRead'
import type { MissingPlans } from './missingPlans'

export interface ActiveRun {
  runId: string
  cancelled: boolean
  /** Set where a cancel made a script leave something undone. One that came too late for that is not reported. */
  stopped: boolean
  /**
   * Set while a BEGIN, COMMIT or ROLLBACK is under way, which a cancel leaves alone. DuckDB makes all of a COMMIT also
   * when it is interrupted, and may then give the interrupt as its error all the same: whether the changes were kept
   * could not be told. Left set where it fails, as its error is then the statement's own, whether or not a cancel came.
   */
  uninterrupted?: boolean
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

/** A run that nothing has been done of yet. */
export function newRun(runId: string, order?: number): ActiveRun {
  let finish = (): void => undefined
  const finished = new Promise<void>((resolve) => (finish = resolve))
  return { runId, cancelled: false, stopped: false, closeWhenDone: false, finished, finish, ...(order === undefined ? {} : { order }) }
}

export type Emit = (event: RunEvent) => void

/** A script on its way through a query window's connection. */
export interface ScriptRun {
  readonly request: RunRequest
  readonly run: ActiveRun
  readonly connection: DuckDBConnection
  readonly emit: Emit
  /** Says something in the Messages tab, of the statement at `place` where that is given. */
  readonly info: (text: string, place?: ScriptPlace) => void
  /** Which batch is being run, for the place of an error in it. */
  batch: Batch
  /** The statement of it under way, where it is known which it is, and whether the batch has no other: for the same. */
  at?: { piece?: StatementPiece; alone: boolean }
  /** Whether the script has more to run after the statement under way, as far as that is certain. */
  more?: boolean
  /** Whether DuckDB has been given the statement under way, by which a cancel that came before is told. */
  begun?: boolean
  /** Where that statement is in the script, where it is known and there are others. */
  place?: ScriptPlace
  nextResultId: number
  /** Whether the last result that was cut off was so for want of memory, and not at the row limit. */
  outOfMemory?: boolean
  nextPlanId: number
  /** Which statement of the script is under way, from 1: its plan is headed with it. Kept only where plans are asked for. */
  position: number
  /**
   * That statement as it is written, which a PIVOT that DuckDB runs as several has too, and where it is, in a script of
   * others. Kept as `position` is, and each left out where it is not certain which it is.
   */
  written?: { text: string; place?: ScriptPlace }
  /** The statements that gave no actual plan, of a run that asked for them. */
  readonly missing: MissingPlans
  /**
   * Where the script's queries look for their tables, and its temporary objects and variables, which are the
   * connection's own: only another kind of statement than a query can change any of them. Undefined when to be found
   * out, and each null when it cannot be. Not the time zone: see `sourceOf`.
   */
  surroundings?: { context: string | null; temporary: string | null; variables: string | null }
  /** The text of each statement that has run to its end before any cancel came: see `RunTrace`. */
  readonly done: string[]
  /** The files its statements have read so far. */
  readonly files: FilesRead[]
  /** Set where an estimated plan was not made, as the window is inside a transaction. */
  refused?: true
  /** Set where a statement has no estimated plan, or was not come to, though none failed. */
  unplanned?: true
  /** Set once it has been said where a plan is drawn better than an EXPLAIN writes it. */
  explained?: true
  /** The text of the statement under way, or of its batch where which text is its is not certain. */
  under?: string
}
