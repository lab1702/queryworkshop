/** The statements of a run with actual plans that gave none, to say so once the run is over. */
import { ESTIMATE_KEY } from './text'

/** Why a statement gave no plan. */
export type WithoutPlan = 'none' | 'cutOff' | 'explain' | 'setting' | 'unreadable'

const FOR_A_PLAN = `. For a plan, add a LIMIT, or press ${ESTIMATE_KEY} for the estimated one`

const REASONS: Record<WithoutPlan, { one: string; many: string }> = {
  // DuckDB answers the simplest statements without a plan: a SET, or a count of all rows, which it knows already.
  none: { one: 'DuckDB ran it without one', many: 'DuckDB ran them without one' },
  // DuckDB stops the query with the result; its profile has no rows or times in it.
  cutOff: { one: `the result was cut off at the row limit${FOR_A_PLAN}`, many: `the results were cut off at the row limit${FOR_A_PLAN}` },
  explain: { one: 'an EXPLAIN gives a plan as its result', many: 'an EXPLAIN gives a plan as its result' },
  setting: { one: 'it may change the profiling settings', many: 'they may change the profiling settings' },
  unreadable: { one: 'what DuckDB wrote of it could not be read', many: 'what DuckDB wrote of them could not be read' }
}

/** How many numbers, or runs of them, are named before the rest are only counted. */
const MOST_NAMED = 6

/** Numbers in rising order as "1", "1 and 2", "1, 3 to 9 and 12", or with "and 240 more" where they are many. */
function listed(numbers: number[]): string {
  const spans: { from: number; to: number }[] = []
  for (const number of numbers) {
    const last = spans.at(-1)
    if (last && number === last.to + 1) last.to = number
    else spans.push({ from: number, to: number })
  }
  const named = spans.slice(0, MOST_NAMED)
  const more = spans.slice(MOST_NAMED).reduce((sum, { from, to }) => sum + to - from + 1, 0)
  // Two in a row are named as two.
  const words = named.flatMap(({ from, to }) => (to - from > 1 ? [`${from} to ${to}`] : from === to ? [`${from}`] : [`${from}`, `${to}`]))
  if (more > 0) words.push(`${more} more`)
  return words.length === 1 ? words[0] : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`
}

/** Kept until the run is over: a script may have hundreds of such statements, which get one line for each reason. */
export class MissingPlans {
  private readonly reasons = new Map<number, WithoutPlan>()
  private readonly given = new Set<number>()

  /** The statement at `position` in the script gave a plan. */
  gave(position: number): void {
    this.given.add(position)
  }

  /** The statement at `position` in the script gave none. */
  add(position: number, reason: WithoutPlan): void {
    if (!this.reasons.has(position)) this.reasons.set(position, reason)
  }

  /** What to say of them, a line for each reason. `alone`: the script has one statement, which needs no number. */
  lines(alone: boolean): string[] {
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
      // "Query 3", as its plan would be headed.
      const which = alone ? '' : ` for ${numbers.length === 1 ? 'query' : 'queries'} ${listed(numbers)}`
      return `(no actual plan${which}: ${numbers.length === 1 ? one : many})`
    })
  }
}
