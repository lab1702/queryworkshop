import { fittingWidth, gridCharacterWidths } from '../columnFit'
import { matchIn, pieceInCell } from '../foundText'

/** The text of a cell, or the name of a column, with what is looked for marked in it and in view. `width` is that of the column. */
export function MarkedText({ text, wanted, width }: { text: string; wanted: string; width: number }) {
  const span = matchIn(text, wanted)
  if (!span) return text
  const { before, match, after } = pieceInCell(text, span, width, (piece) => fittingWidth([piece], gridCharacterWidths(), width + 1))
  return (
    <>
      {before}
      <mark className="found">{match}</mark>
      {after}
    </>
  )
}
