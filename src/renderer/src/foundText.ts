/** Where a text that is looked for is in a value, and the piece of the value around it that there is room for. */

/** The characters of a text from `start` up to but not including `end`. */
export interface TextSpan {
  start: number
  end: number
}

/** A row of a grid is one line high: line breaks are shown as a mark rather than hiding what follows them. */
export const onOneLine = (text: string): string => text.replace(/\r\n|\r|\n/g, '↵')

/**
 * The first place `wanted` is at in `text`, whatever the case, or null. A line break is found by the mark that the grid
 * shows for it. The search of a result finds the same, but only says whether.
 */
export function matchIn(text: string, wanted: string): TextSpan | null {
  if (wanted === '') return null
  const sought = wanted.toLowerCase()
  const shown = onOneLine(text).toLowerCase()
  const at = shown.indexOf(sought)
  if (at === -1) return null
  if (shown.length === text.length) return { start: at, end: at + sought.length }
  // A few letters are longer in small type, and a line break of two characters is one mark: counted through to there.
  let passed = 0
  let index = 0
  const goTo = (place: number): number => {
    while (passed < place && index < text.length) {
      const character = text.startsWith('\r\n', index) ? '\r\n' : String.fromCodePoint(text.codePointAt(index)!)
      passed += character === '\r\n' ? 1 : character.toLowerCase().length
      index += character.length
    }
    return index
  }
  const start = goTo(at)
  return { start, end: goTo(at + sought.length) }
}

/** `index`, or the one before it where that would cut a character in two that takes two places in a JavaScript string. */
const wholeCharacter = (text: string, index: number): number =>
  index > 0 && index < text.length && /[\uDC00-\uDFFF]/.test(text[index]) && /[\uD800-\uDBFF]/.test(text[index - 1]) ? index - 1 : index

/** A piece of `text` around `span`, with up to so many characters `before` and `after` it, and dots where the text goes on. */
export function pieceAround(text: string, { start, end }: TextSpan, before: number, after: number): { before: string; match: string; after: string } {
  const from = wholeCharacter(text, Math.max(0, start - before))
  const to = wholeCharacter(text, Math.min(text.length, end + after))
  return {
    before: (from > 0 ? '…' : '') + text.slice(from, start),
    match: text.slice(start, end),
    after: text.slice(end, to) + (to < text.length ? '…' : '')
  }
}

/** How much of what is before a match a cell has room for beside it: a part of its width, and no more than a few words. */
const SHARE_BEFORE = 0.35
const MOST_BEFORE = 40
/** No cell is wide enough for more after it. */
const MOST_AFTER = 300

/**
 * What a cell `width` pixels wide shows of `text` with a match in it: its start when the match is in view then, and
 * otherwise the piece the match is in. `drawnWidth` says how wide a text is drawn.
 */
export function pieceInCell(text: string, span: TextSpan, width: number, drawnWidth: (text: string) => number): ReturnType<typeof pieceAround> {
  const { start, end } = span
  if (end <= MOST_AFTER && drawnWidth(text.slice(0, end) + (end < text.length ? '…' : '')) <= width) return pieceAround(text, span, start, MOST_AFTER)
  let before = 0
  while (before < Math.min(MOST_BEFORE, start) && drawnWidth(`…${text.slice(start - before - 1, start)}`) <= width * SHARE_BEFORE) before++
  return pieceAround(text, span, before, MOST_AFTER)
}
