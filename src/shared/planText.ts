/** Query plans as plain text, to send to someone or keep with a ticket. */
import { formatSeconds, operatorSeconds, operatorTitle } from './plans'
import type { PlanNode, QueryPlan } from './protocol'

const count = (rows: number): string => rows.toLocaleString('en-US')
const percent = (part: number): string => `${Math.round(part * 100)}%`

/** What is known of an operator, as the panel beside a plan lists it. `total` is the time of all operators together. */
export function operatorFacts(node: PlanNode, total: number, actual: boolean): { key: string; value: string }[] {
  const facts: { key: string; value: string }[] = []
  if (actual && node.rows !== null) facts.push({ key: 'Actual rows', value: count(node.rows) })
  if (node.estimatedRows !== null) facts.push({ key: 'Estimated rows', value: count(node.estimatedRows) })
  if (node.seconds !== null) {
    const share = total > 0 ? ` (${percent(node.seconds / total)} of the time in operators)` : ''
    facts.push({ key: 'Time, all threads together', value: formatSeconds(node.seconds) + share })
  }
  return [...facts, ...node.details]
}

/** A fact on one line: a list, which DuckDB gives an entry to a line, with commas between. None for one that says nothing. */
function factLines(facts: { key: string; value: string }[]): string[] {
  return facts.flatMap(({ key, value }) => {
    const entries = value.split(/\r?\n/).map((entry) => entry.trim()).filter((entry) => entry !== '')
    return entries.length === 0 ? [] : [`${key}: ${entries.join(', ')}`]
  })
}

/** All that is known of one operator. */
export function operatorAsText(node: PlanNode, root: PlanNode, actual: boolean, eol = '\n'): string {
  return [operatorTitle(node.name), ...factLines(operatorFacts(node, operatorSeconds(root), actual))].join(eol)
}

/** An operator's rows and time, in few words. */
function figures(node: PlanNode, total: number, actual: boolean): string {
  const { rows, estimatedRows, seconds } = node
  const said: string[] = []
  const words = (number: number): string => `${count(number)} ${number === 1 ? 'row' : 'rows'}`
  if (actual && rows !== null) said.push(words(rows) + (estimatedRows === null ? '' : ` (${count(estimatedRows)} estimated)`))
  else if (estimatedRows !== null) said.push(`${words(estimatedRows)} estimated`)
  if (seconds !== null) said.push(formatSeconds(seconds) + (total > 0 ? ` (${percent(seconds / total)})` : ''))
  return said.join(', ')
}

/**
 * A whole plan: which query it is of and that query, and then its operators, each with what it works on under it and
 * then those that feed it, further in and behind an arrow.
 */
export function planAsText(plan: QueryPlan & { number: number }, eol = '\n'): string {
  const total = operatorSeconds(plan.root)
  const lines = [
    `Query ${plan.number}: ${plan.actual ? 'actual plan' : 'estimated plan'}${plan.seconds === null ? '' : `, ${formatSeconds(plan.seconds)} elapsed`}`,
    ...plan.sql.split(/\r\n|\r|\n/),
    ''
  ]
  if (plan.actual) lines.push('Times are added up over all threads.', '')
  const write = (node: PlanNode, depth: number): void => {
    const indent = '   '.repeat(depth)
    const said = figures(node, total, plan.actual)
    lines.push(`${depth === 0 ? '' : `${'   '.repeat(depth - 1)}-> `}${operatorTitle(node.name)}${said === '' ? '' : `: ${said}`}`)
    // Further in than the operators that feed it.
    for (const line of factLines(node.details)) lines.push(`${indent}      ${line}`)
    for (const child of node.children) write(child, depth + 1)
  }
  write(plan.root, 0)
  return lines.join(eol) + eol
}
