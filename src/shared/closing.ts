/**
 * What closing the app would lose, as the page reports it to the main process,
 * and the words the main process puts to the user about it.
 */

export interface CloseRisks {
  /** Query windows that are running a query. */
  running: number
  /** Results that are being saved to a file. */
  exporting: number
  /** Query windows with an open transaction. */
  transactions: number
  /** Titles of the query windows whose changes could not be kept for the next launch. */
  unsaved: string[]
  /**
   * Set by a page that has not yet heard from the engine which of its query windows are inside
   * a transaction, as just after a reload: its count of them leaves out those the engine kept
   * from the page before it. The rest it can say, and the engine is asked for the transactions.
   * Still set when the engine did not answer either: then they are not known at all.
   */
  transactionsUnknown?: true
}

export const NO_RISKS: CloseRisks = { running: 0, exporting: 0, transactions: 0, unsaved: [] }

/** The most titles the question names; a question must stay short enough to read. */
const NAMED_TITLES = 5

/**
 * Reads the page's or the engine's answer. Anything that is not an answer counts
 * as nothing at risk: one that cannot say must not keep the window open. A page
 * that answers null is not read with this: see isCloseAnswer.
 */
export function readCloseRisks(value: unknown): CloseRisks {
  if (typeof value !== 'object' || value === null) return NO_RISKS
  const answer = value as { [key: string]: unknown }
  const count = (field: unknown): number =>
    typeof field === 'number' && Number.isFinite(field) && field > 0 ? Math.floor(field) : 0
  return {
    running: count(answer.running),
    exporting: count(answer.exporting),
    transactions: count(answer.transactions),
    unsaved: Array.isArray(answer.unsaved)
      ? answer.unsaved.filter((title): title is string => typeof title === 'string')
      : [],
    ...(answer.transactionsUnknown === true ? { transactionsUnknown: true } : {})
  }
}

/**
 * True when the page gave an answer at all. Its preload answers null until the
 * page has set up its own answer, as it has not while it starts: that says
 * nothing about what is at risk, and the engine is asked instead. A page that
 * has not yet heard from the engine which of its query windows are inside a
 * transaction does answer, with what it knows: see withEngineRisks.
 */
export function isCloseAnswer(value: unknown): boolean {
  return typeof value === 'object' && value !== null
}

/**
 * Puts the engine's answer into the page's, for a page that could not count the transactions.
 * The titles of windows whose changes were not kept are the page's alone. The engine counts the
 * transactions, and the runs and Parquet saves, also those it still has from the page before
 * this one; the page may know of a run or a save the engine has not been sent yet. Each count is
 * the larger of the two, as one counts the same windows as the other: better a window warned of
 * twice than one left out. Where the engine did not answer, the page's answer stays as it was,
 * and still says that the transactions are not known.
 */
export function withEngineRisks(page: CloseRisks, engine: CloseRisks | null): CloseRisks {
  if (!page.transactionsUnknown || engine === null) return page
  return {
    running: Math.max(page.running, engine.running),
    exporting: Math.max(page.exporting, engine.exporting),
    transactions: Math.max(page.transactions, engine.transactions),
    unsaved: page.unsaved
  }
}

/**
 * What closing would lose as the engine sees it, for when the page cannot say:
 * the query windows running something, those saving results as Parquet, and those
 * of the rest that are inside a transaction. One that is running or saving cannot be
 * asked until it is done, and is already counted (a Parquet save is refused in a
 * transaction anyway). Nothing that is the page's own is known here.
 */
export async function engineCloseRisks(
  tabIds: readonly string[],
  running: ReadonlySet<string>,
  inTransaction: (tabId: string) => Promise<boolean>,
  exporting: ReadonlySet<string> = new Set()
): Promise<CloseRisks> {
  const asked = await Promise.all(
    tabIds
      .filter((tabId) => !running.has(tabId) && !exporting.has(tabId))
      .map((tabId) => inTransaction(tabId).catch(() => false))
  )
  return { running: running.size, exporting: exporting.size, transactions: asked.filter(Boolean).length, unsaved: [] }
}

const windows = (count: number): string => (count === 1 ? '1 query window' : `${count} query windows`)

/** One line for each thing closing would lose; none when nothing is at risk. */
export function closeWarnings(risks: CloseRisks): string[] {
  const lines: string[] = []
  if (risks.running > 0) {
    lines.push(`${windows(risks.running)} ${risks.running === 1 ? 'is' : 'are'} running a query. It will be cancelled.`)
  }
  if (risks.exporting > 0) lines.push('Results are being saved to a file. The file will not be written.')
  if (risks.transactions > 0) {
    lines.push(
      `${windows(risks.transactions)} ${risks.transactions === 1 ? 'has' : 'have'} an open transaction. It will be rolled back.`
    )
  }
  if (risks.unsaved.length > 0) {
    const named = risks.unsaved.slice(0, NAMED_TITLES).join(', ')
    const more = risks.unsaved.length > NAMED_TITLES ? ` and ${risks.unsaved.length - NAMED_TITLES} more` : ''
    lines.push(`Changes that are too large to keep between sessions will be lost: ${named}${more}. Save them to a file first.`)
  }
  return lines
}
