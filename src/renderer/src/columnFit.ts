/**
 * How wide text is drawn, for the widths the columns of a grid start with and grow to, and for Fit Column. That goes
 * over every row that is there, up to 200,000 of them, so each character is measured once and the text added up from
 * that, which is quick enough to be done at once. Characters that are drawn as one are measured as one.
 */

/** The widest Fit Column makes a column: a long text would otherwise push everything else out of view. */
export const MAX_FIT_WIDTH = 800
/** The widest a column starts or grows by itself: about 60 characters. */
export const MAX_AUTO_WIDTH = 456
/** The narrowest a column starts, so that a short name is not all there is to click on. */
export const MIN_AUTO_WIDTH = 47
/** What a cell has beside its text: the padding on both sides, its line, and a little for a slanted NULL. */
const CELL_EXTRA = 12 + 1 + 2
/** What a character is taken to be where there is nothing to measure it with. */
const USUAL_CHARACTER = 7.3

/** A tab is drawn up to the next stop, of which there is one every so many spaces: what `tab-size` is in CSS. */
const TAB_SPACES = 8

/** How much of a long text is looked at first. */
const START_OF_TEXT = 200

/**
 * What takes no room of its own: accents and other marks drawn over the character before them, and characters that are
 * not drawn at all. Measured by itself, a mark can be as wide as a letter.
 */
const NO_WIDTH = /^[\p{Mn}\p{Me}\p{Default_Ignorable_Code_Point}]$/u

/**
 * Tells whether a text may have characters that are drawn as one, by what joins or changes them: a variation selector,
 * the box of a key, a joiner, the voicing mark of half-width katakana, a letter of a flag or a skin tone. Nearly no
 * text has any, and this is much quicker than taking a text apart.
 */
const MAY_JOIN = /\u200D|\u20E3|[\uFE0E\uFE0F]|[\uFF9E\uFF9F]|\uD83C[\uDDE6-\uDDFF\uDFFB-\uDFFF]/

/**
 * The parts such a text is drawn in: a flag, an emoji with its variation selector or skin tone and those joined to it,
 * a key, half-width katakana with its voicing mark, and any other character by itself. Their widths do not follow from
 * those of the characters: a warning sign is narrower than the emoji it is with U+FE0F after it, and a family is as
 * wide as one face.
 */
const DRAWN_AS_ONE = new RegExp(
  [
    String.raw`\p{Regional_Indicator}{2}`,
    String.raw`\p{Extended_Pictographic}[\uFE0E\uFE0F\p{Emoji_Modifier}]?(?:\u200D\p{Extended_Pictographic}[\uFE0E\uFE0F\p{Emoji_Modifier}]?)*`,
    String.raw`[0-9#*]\uFE0F?\u20E3`,
    String.raw`[\uFF66-\uFF9D][\uFF9E\uFF9F]`,
    String.raw`[^]`
  ].join('|'),
  'gu'
)

/**
 * The width of a character, or of several that are drawn as one, in `font`, as CSS writes it. All figures are as wide
 * as the 0, as the grid draws them.
 */
export function characterWidths(font: string): (character: string) => number {
  const known = new Map<string, number>()
  const context = document.createElement('canvas').getContext('2d')
  if (context) context.font = font
  return (character) => {
    let width = known.get(character)
    if (width === undefined) {
      if (NO_WIDTH.test(character)) width = 0
      else width = context ? context.measureText(/^[0-9]$/.test(character) ? '0' : character).width : USUAL_CHARACTER
      known.set(character, width)
    }
    return width
  }
}

let inGridFont: { font: string; widthOf: (character: string) => number } | undefined

/**
 * The width of a character in the grids, in the cells and the column names alike. They have the font of the page, which
 * is asked instead of a grid: a column has a width before its grid is in the page. Kept from one grid to the next.
 */
export function gridCharacterWidths(): (character: string) => number {
  // A test may draw a grid without a page.
  if (typeof document === 'undefined') return () => USUAL_CHARACTER
  // Not its `font`, which is empty in a grid, where the figures are set to be of one width.
  const { fontSize, fontFamily } = getComputedStyle(document.body)
  const font = `${fontSize} ${fontFamily}`
  if (inGridFont?.font !== font) inGridFont = { font, widthOf: characterWidths(font) }
  return inGridFont.widthOf
}

/** The width that shows all of each of the `texts`, but no more than `most`. `widthOf` is also asked for characters drawn as one. */
export function fittingWidth(texts: Iterable<string>, widthOf: (character: string) => number, most = MAX_FIT_WIDTH): number {
  const room = most - CELL_EXTRA
  const space = widthOf(' ')
  const stop = TAB_SPACES * space
  const drawn = (text: string): number => {
    let width = 0
    for (const character of MAY_JOIN.test(text) ? text.match(DRAWN_AS_ONE)! : text) {
      // A stop less than half a space away is passed over for the next one, as CSS has it.
      if (character === '\t') width = (Math.floor((width + space / 2) / stop) + 1) * stop
      else width += widthOf(character)
      if (width >= room) break
    }
    return width
  }
  let widest = 0
  for (const text of texts) {
    // The start of a long text nearly always fills the room, and all of it is only taken apart when it does not.
    let width = drawn(text.slice(0, START_OF_TEXT))
    if (width < room && text.length > START_OF_TEXT) width = drawn(text)
    if (width >= room) return most
    widest = Math.max(widest, width)
  }
  return Math.ceil(widest) + CELL_EXTRA
}
