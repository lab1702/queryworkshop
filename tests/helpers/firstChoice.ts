/**
 * The list of suggestions as the editor shows it: sorted by how well what is typed matches, for which Monaco's own
 * scorer is asked, and then by the order completion gives.
 */
import { complete, filterText, givingWay, offeredUnasked, sortText } from '../../src/shared/completion'
import type { CompletionContext, CompletionItem } from '../../src/shared/completion'

type Scorer = (word: string, low: string, at: number, text: string, textLow: string, from: number, options: object) => [number] | undefined
const { fuzzyScoreGracefulAggressive, FuzzyScoreOptions } = (await import('monaco-editor/base/common/filters.js' as string)) as {
  fuzzyScoreGracefulAggressive: Scorer
  FuzzyScoreOptions: { default: object }
}

/** How well a text matches what is typed, as Monaco has it; undefined where it does not. */
export const score = (typed: string, text: string): number | undefined =>
  fuzzyScoreGracefulAggressive(typed, typed.toLowerCase(), 0, text, text.toLowerCase(), 0, FuzzyScoreOptions.default)?.[0]

/** The suggestions at the `|` in `sql`, or at its end, top first: those that come by themselves, or all when `asked` for. */
export function shownItems(sql: string, context: CompletionContext, asked = false): CompletionItem[] {
  const text = sql.replace('|', '')
  const offset = sql.includes('|') ? sql.indexOf('|') : text.length
  const result = complete(text, offset, context)
  const typed = text.slice(result.from, offset)
  const items = asked ? result.items : offeredUnasked(result, typed)
  const giving = givingWay(items)
  return items
    .map((item) => ({ item, matched: typed === '' ? 0 : score(typed, filterText(item, typed, giving).toLowerCase()), order: sortText(item, typed) }))
    .filter((each) => each.matched !== undefined)
    .sort((a, b) => b.matched! - a.matched! || (a.order < b.order ? -1 : 1))
    .map(({ item }) => item)
}

/** The script once Tab has put the first of the list at the `|` in `sql`, or at its end; null when there is no list. */
export function afterTab(sql: string, context: CompletionContext, asked = false): string | null {
  const text = sql.replace('|', '')
  const offset = sql.includes('|') ? sql.indexOf('|') : text.length
  const [item] = shownItems(sql, context, asked)
  if (!item) return null
  const { from, to } = complete(text, offset, context)
  return `${text.slice(0, from)}${item.insertText.replace('$0', '')}${text.slice(to)}`
}
