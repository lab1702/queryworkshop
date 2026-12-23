/** The statements of a run with actual plans that gave none, to say so once the run is over. */
import type { ScriptPlace } from '../shared/protocol'
import { ESTIMATE_KEY } from './text'

/** Why a statement gave no plan. */
export type WithoutPlan = 'none' | 'cutOff' | 'outOfMemory' | 'explain' | 'setting' | 'unreadable'

const FOR_A_PLAN = `. For a plan, add a LIMIT, or press ${ESTIMATE_KEY} for the estimated one`

const REASONS: Record<WithoutPlan, { one: string; many: string }> = {
  // DuckDB answers the simplest statements without a plan: a SET, or a count of all rows, which it knows already.
  none: { one: 'DuckDB ran it without one', many: 'DuckDB ran them without one' },
  // DuckDB stops the query with the result; its profile has no rows or times in it.
  cutOff: { one: `the result was cut off at the row limit${FOR_A_PLAN}`, many: `the results were cut off at the row limit${FOR_A_PLAN}` },
  outOfMemory: { one: `the result was cut off at the memory limit${FOR_A_PLAN}`, many: `the results were cut off at the memory limit${FOR_A_PLAN}` },
  explain: { one: 'an EXPLAIN gives a plan as its result', many: 'an EXPLAIN gives a plan as its result' },
  setting: { one: 'it may change the profiling settings', many: 'they may change the profiling settings' },
  unreadable: { one: 'what DuckDB wrote of it could not be read', many: 'what DuckDB wrote of them could not be read' }
}

/** How many numbers, or runs of them, are named before the rest are only counted. */
const MOST_NAMED = 6

/**
 * Numbers in rising order as "1", "1 and 2", "1, 3 to 9 and 12", or with "and 240 more" where they are many. Each has
 * its line after it, where `places` has it: "3 (line 7)", and for a run of them that of the first.
 */
function listed(numbers: number[], places: ReadonlyMap<number, ScriptPlace>): { text: string; places: ScriptPlace[] } {
  const spans: { from: number; to: number }[] = []
  for (const number of numbers) {
    const last = spans.at(-1)
    if (last && number === last.to + 1) last.to = number
    else spans.push({ from: number, to: number })
  }
  const more = spans.slice(MOST_NAMED).reduce((sum, { from, to }) => sum + to - from + 1, 0)
  // Two in a row are named as two.
  const named = spans.slice(0, MOST_NAMED).flatMap(({ from, to }) => (to - from === 1 ? [{ from, to: from }, { from: to, to }] : [{ from, to }]))
  const words = named.map(({ from, to }) => {
    const line = places.get(from)?.line
    const at = line === undefined ? '' : ` (${from === to ? '' : 'from '}line ${line})`
    return (from === to ? `${from}` : `${from} to ${to}`) + at
  })
  if (more > 0) words.push(`${more} more`)
  const text = words.length === 1 ? words[0] : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`
  return { text, places: named.flatMap(({ from }) => places.get(from) ?? []) }
}

/** Kept until the run is over: a script may have hundreds of such statements, which get one line for each reason. */
export class MissingPlans {
  private readonly reasons = new Map<number, WithoutPlan>()
  private readonly given = new Set<number>()
  private readonly places = new Map<number, ScriptPlace>()

  /** The statement at `position` in the script gave a plan. */
  gave(position: number): void {
    this.given.add(position)
  }

  /** The statement at `position` in the script gave none. `place` is where it is, in a script of several. */
  add(position: number, reason: WithoutPlan, place?: ScriptPlace): void {
    if (place) this.places.set(position, place)
    if (!this.reasons.has(position)) this.reasons.set(position, reason)
  }

  /**
   * What to say of them, a line for each reason, and the places of the statements it names by their lines, in that
   * order. `alone`: the script has one statement, which needs no number.
   */
  lines(alone: boolean): { text: string; places: ScriptPlace[] }[] {
    const byReason = new Map<WithoutPlan, number[]>()
    for (const [position, reason] of [...this.reasons].sort(([a], [b]) => a - b)) {
      // DuckDB runs some statements as several, a PIVOT for one: that has its plan if any of them has.
      if (this.given.has(position)) continue
      // Added to the list there is: a copy for each statement would take many seconds of a script of very many.
      const positions = byReason.get(reason)
      if (positions) positions.push(position)
      else byReason.set(reason, [position])
    }
    return [...byReason].map(([reason, numbers]) => {
      const { one, many } = REASONS[reason]
      if (alone) return { text: `(no actual plan: ${numbers.length === 1 ? one : many})`, places: [] }
      // "Query 3 (line 7)", as its plan would be headed.
      const { text, places } = listed(numbers, this.places)
      const which = `${numbers.length === 1 ? 'query' : 'queries'} ${text}`
      return { text: `(no actual plan for ${which}: ${numbers.length === 1 ? one : many})`, places }
    })
  }
}
