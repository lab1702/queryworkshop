/** What is said of a run that did not go through all of a script, or found nothing in it to run. */
import type { Batch } from '../shared/batches'
import { statementPieces } from '../shared/plans'
import type { RunRequest, ScriptPlace } from '../shared/protocol'
import type { ScriptRun } from './runs'

/**
 * What an error left undone of a script, or null where that is nothing, or not certain. In SQL Server the batches after
 * the next GO are run all the same, so that whoever comes from there would take them as done.
 */
export function leftUndone(script: Pick<ScriptRun, 'batch' | 'at' | 'more'>, batches: Batch[]): string | null {
  const index = batches.indexOf(script.batch)
  if (index === -1) return null
  if (script.at) return script.more ? 'The script stopped here: nothing after this statement was run.' : null
  // The batch could not be read, and none of its statements was run, those above the error neither.
  const later = index < batches.length - 1
  if (index > 0) return `The script stopped here: nothing in this batch${later ? ' or after it' : ''} was run.`
  return later || statementPieces(script.batch.sql).length > 1 ? 'The script stopped here: none of it was run.' : null
}

/** What is said of a cancel: also at which statement of a script it came, where that is known, and whether that had begun. */
export function cancelledText(place: ScriptPlace | undefined, begun = false): string {
  return `Query was cancelled by user${place ? `, ${begun ? 'in' : 'before'} the statement at line ${place.line}` : ''}.`
}

/** What is said of a script that has no statement in it. */
export function noStatement(sql: string, plan: RunRequest['plan']): string {
  // With no statement there are no strings either, so these begin a comment.
  const why = /--|\/\*/.test(sql) ? 'there are only comments here' : 'there is no statement here'
  return `Nothing was ${plan === 'estimated' ? 'planned' : 'executed'}: ${why}.`
}
