/**
 * How wide text is drawn, for Fit Column. It goes over every row that is there, up to 200,000 of them, so each
 * character is measured once and the text added up from that, which is quick enough to be done at once.
 */

/** The widest Fit Column makes a column: a long text would otherwise push everything else out of view. */
export const MAX_FIT_WIDTH = 800
/** What a cell has beside its text: the padding on both sides, its line, and a little for a slanted NULL. */
const CELL_EXTRA = 12 + 1 + 2
/** What a character is taken to be where there is nothing to measure it with. */
const USUAL_CHARACTER = 7.3

/** A tab is drawn up to the next stop, of which there is one every so many spaces: what `tab-size` is in CSS. */
const TAB_SPACES = 8

/** The width of a character in `font`, as CSS writes it. All figures are as wide as the 0, as the grid draws them. */
export function characterWidths(font: string): (character: string) => number {
  const known = new Map<string, number>()
  const context = document.createElement('canvas').getContext('2d')
  if (context) context.font = font
  return (character) => {
    let width = known.get(character)
    if (width === undefined) {
      width = context ? context.measureText(character >= '0' && character <= '9' ? '0' : character).width : USUAL_CHARACTER
      known.set(character, width)
    }
    return width
  }
}

/** The width that shows all of each of the `texts`, but no more than `MAX_FIT_WIDTH`. */
export function fittingWidth(texts: Iterable<string>, widthOf: (character: string) => number): number {
  const room = MAX_FIT_WIDTH - CELL_EXTRA
  const space = widthOf(' ')
  const stop = TAB_SPACES * space
  let widest = 0
  for (const text of texts) {
    let width = 0
    for (const character of text) {
      // A stop less than half a space away is passed over for the next one, as CSS has it.
      if (character === '\t') width = (Math.floor((width + space / 2) / stop) + 1) * stop
      else width += widthOf(character)
      if (width >= room) return MAX_FIT_WIDTH
    }
    widest = Math.max(widest, width)
  }
  return Math.ceil(widest) + CELL_EXTRA
}
