/**
 * Whole rows or whole columns picked one by one with Ctrl+click, as the spans of lines next to each other they make
 * up. A line is a row or a column, by its number.
 */
export interface LineSpan {
  first: number
  last: number
}

/** The same lines as spans in order, none of which touch or overlap. */
export function mergedSpans(spans: readonly LineSpan[]): LineSpan[] {
  const merged: LineSpan[] = []
  for (const { first, last } of spans.toSorted((a, b) => a.first - b.first)) {
    const before = merged.at(-1)
    if (before && first <= before.last + 1) before.last = Math.max(before.last, last)
    else merged.push({ first, last })
  }
  return merged
}

/**
 * The lines after Ctrl+click on `line`: with it, or without it when it was among them. `at` is the line the keyboard
 * goes to, which is always a picked one: the one clicked, or the nearest that is left. `also` are the others, which may
 * have `at` among them. Null when there would be none left: one line at least stays picked, as in Excel.
 */
export function toggledLine(spans: readonly LineSpan[], line: number): { at: number; also: LineSpan[] } | null {
  const picked = mergedSpans(spans)
  if (!picked.some(({ first, last }) => first <= line && line <= last)) return { at: line, also: picked }
  const left = picked
    .flatMap(({ first, last }) =>
      line < first || line > last
        ? [{ first, last }]
        : [
            { first, last: line - 1 },
            { first: line + 1, last }
          ]
    )
    .filter(({ first, last }) => first <= last)
  if (left.length === 0) return null
  // Of two that are as near, the one after it.
  const at = left
    .map(({ first, last }) => (first > line ? first : last))
    .reduce((near, each) => (Math.abs(each - line) <= Math.abs(near - line) ? each : near))
  return { at, also: left }
}
