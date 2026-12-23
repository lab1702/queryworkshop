/** Estimated plans: what DuckDB would do for each statement of a script, none of which is run. */
import { StatementType } from '@duckdb/node-api'
import type { DuckDBConnection } from '@duckdb/node-api'
import type { Batch } from '../shared/batches'
import { estimateOf, firstWord, planFromExplain, statementPieces } from '../shared/plans'
import type { CellValue } from '../shared/protocol'
import { errorText, plural } from '../shared/text'
import { errorInScript, lineEnds, placed, whereabouts } from './errorPlaces'
import type { ConnectionProfiling } from './profiling'
import { MadeEarlier } from './madeEarlier'
import type { Surroundings } from './madeEarlier'
import type { ScriptRun } from './runs'
import { StatementPlaces } from './statementPlaces'
import { ESTIMATE_KEY, STATEMENT_KEY } from './text'

/** Why a statement has no plan that DuckDB makes several of, all of which it would have to run. */
const WITHOUT_PLAN = {
  pivot:
    'It has a PIVOT that does not list its values in IN (...). To plan one, DuckDB first runs a query for the ' +
    'values it pivots on, and an estimated plan runs nothing.',
  alter:
    'It adds a column with a DEFAULT that is worked out, such as nextval(...), uuid() or current_timestamp. DuckDB runs that as several ' +
    'statements, which add the column and then fill it in, and has no plan to estimate for them.'
}

/** Plans each statement. One that cannot be planned is reported, and the rest still are. Resolves to how that ended. */
export async function estimatePlans(script: ScriptRun, batches: Batch[], profiling: ConnectionProfiling): Promise<'ok' | 'error'> {
  const { request, run, connection, emit, info } = script
  const scope = { tabId: request.tabId, runId: request.runId }
  let status: 'ok' | 'error' = 'ok'
  let planned = 0
  let before = 0
  const made = new MadeEarlier()
  planning: for (const [batchIndex, batch] of batches.entries()) {
    const pieces = statementPieces(batch.sql)
    const places = new StatementPlaces(batch, request.pieces)
    const only = { alone: pieces.length === 1, onlyBatch: batches.length === 1 }
    for (const [index, piece] of pieces.entries()) {
      const { text: statement, start } = piece
      const place = only.alone && only.onlyBatch ? undefined : places.of(piece)
      script.position = before + index + 1
      if (run.cancelled) {
        run.stopped = true
        break planning
      }
      const shown = statement.length > 80 ? `${statement.slice(0, 80)}…` : statement
      const estimate = estimateOf(statement)
      if (estimate.kind === 'use') {
        // Without running it, what follows would be planned in the wrong database.
        const follows = index < pieces.length - 1 || batchIndex < batches.length - 1
        info(
          `Stopped at: ${shown}\nThe statements after a USE, or a SET of the schema or the search path, ` +
            'cannot be estimated without running it.' +
            (follows ? ` Run it first (${STATEMENT_KEY} runs the statement the cursor is in), then select what follows it and press ${ESTIMATE_KEY}.` : '')
        )
        script.unplanned = true
        break planning
      }
      if (estimate.kind === 'skip') {
        info(`No plan for: ${shown}\n${estimate.word} statements have no plan to estimate.`)
        script.unplanned = true
        made.pass(statement, () => places.of(piece))
        continue
      }
      try {
        const row = await explain(profiling, connection, estimate.sql)
        if (typeof row === 'object') {
          info(`No plan for: ${shown}\n${WITHOUT_PLAN[row.without]}`)
          script.unplanned = true
          continue
        }
        emit({ ...scope, type: 'plan', planId: script.nextPlanId++, number: script.position, ...(place ? { place } : {}), plan: planFromExplain(row, statement) })
        planned++
      } catch (error) {
        if (run.cancelled) {
          run.stopped = true
          break planning
        }
        // Of what the script itself would have made by then there is nothing wrong with the script.
        const lacked = await made.lackedBy(estimate.sql, errorText(error), () => surroundingsOf(profiling, connection))
        if (run.cancelled) {
          run.stopped = true
          break planning
        }
        if (lacked) {
          const text =
            `No plan for: ${shown}\n${lacked.name} is made by the statement at line ${lacked.place.line}, which an estimated plan does not run. ` +
            `Run that first (${STATEMENT_KEY} runs the statement the cursor is in), then select what follows it and press ${ESTIMATE_KEY}.`
          emit({ ...scope, type: 'message', severity: 'info', text, places: [lacked.place] })
          script.unplanned = true
          continue
        }
        status = 'error'
        // Counted from the start of the batch, as when the script is run. What is planned ends where the
        // statement does, and is planned with a line of its own in front of it: see `explain`.
        const from = start + statement.length - estimate.sql.length
        const problem = placed(error, `\n${estimate.sql}`, lineEnds(batch.sql.slice(0, from)) - 1, from)
        const where = whereabouts(batch, piece, request.pieces, only)
        const { text, place: errorPlace } = await errorInScript(problem, batch, request.pieces, where, { statement: piece, connection })
        emit({ ...scope, type: 'message', severity: 'error', text: `No plan for: ${shown}\n${text}`, place: errorPlace })
      } finally {
        // Also of one that has no plan: what is made of it is told of there.
        made.pass(statement, () => places.of(piece))
      }
    }
    before += pieces.length
  }
  // Of a script with no statement in it that is said, and why, as the run ends.
  if (batches.length === 0) return status
  // Not "nothing was run": to plan a statement DuckDB opens the files and addresses it names.
  info(`(${plural(planned, 'estimated plan')}; no statement was executed)`)
  return status
}

/**
 * The plan DuckDB gives for one statement, as JSON. The statement is not run. One that DuckDB reads as several has none: a
 * PIVOT that does not list the values it pivots on, wherever it stands in the statement, the first of which finds those
 * values, and an ALTER TABLE that adds a column with a DEFAULT other than a plain value.
 */
function explain(profiling: ConnectionProfiling, connection: DuckDBConnection, sql: string): Promise<string | { without: keyof typeof WITHOUT_PLAN }> {
  // Unprofiled: under profiling_coverage = 'all' DuckDB writes a profile of an EXPLAIN too, in a file of
  // the user's. Prepared unprofiled as well, since DuckDB settles at that point whether it is profiled.
  return profiling.unprofiled(connection, async () => {
    // Run as a string, anything after the first statement would be executed. So check there is one only.
    // On a line of its own, so that an error shows the statement's lines as they are, each one further down.
    const extracted = await connection.extractStatements(`EXPLAIN (FORMAT JSON)\n${sql}`)
    if (extracted.count !== 1) throw new Error('This could not be read as one statement.')
    const prepared = await extracted.prepare(0).catch((error: unknown) => {
      // Of an ALTER DuckDB says so only by failing, where it does not know what to do with several.
      if (firstWord(sql) === 'alter' && errorText(error).includes('Unimplemented statement type "MULTI"')) return null
      throw error
    })
    if (prepared === null) return { without: 'alter' }
    try {
      // Known once it is prepared, which runs none of them yet.
      if (prepared.statementType === StatementType.MULTI) return { without: 'pivot' }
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

/** Where the window looks for what a script does not name the database or the schema of, or null where it cannot say. */
async function surroundingsOf(profiling: ConnectionProfiling, connection: DuckDBConnection): Promise<Surroundings | null> {
  try {
    const reader = await profiling.unprofiled(connection, () => connection.runAndReadAll('VALUES (system.main.current_database(), system.main.current_schema())'))
    const [[database, schema]] = reader.getRowsJson() as string[][]
    return { database, schema }
  } catch {
    return null
  }
}
