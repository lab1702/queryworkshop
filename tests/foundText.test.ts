// Where a text that is looked for is in a value, and the piece around it that a cell shows.
import { describe, expect, it } from 'vitest'
import { matchIn, pieceAround, pieceInCell } from '../src/renderer/src/foundText'

/** What is found, taken out of the text. */
const found = (text: string, wanted: string): string | null => {
  const span = matchIn(text, wanted)
  return span && text.slice(span.start, span.end)
}

describe('the place of a match', () => {
  it('is the first one, whatever the case', () => {
    expect(matchIn('an Error, an error', 'ERROR')).toEqual({ start: 3, end: 8 })
    expect(matchIn('abc', 'd')).toBeNull()
    expect(matchIn('abc', '')).toBeNull()
  })

  it('is right after line breaks, which are found by their mark, and after letters that are longer in small type', () => {
    expect(found('one\r\ntwo\r\nthree', 'THREE')).toBe('three')
    expect(found('one\r\ntwo', 'e↵t')).toBe('e\r\nt')
    expect(found('one\ntwo', 'e↵t')).toBe('e\nt')
    expect(found('İİ needle', 'needle')).toBe('needle')
    expect(found('😀\r\n😀 needle', '😀 n')).toBe('😀 n')
  })
})

describe('the piece around a match', () => {
  it('has dots where the text goes on, and cuts no character in two', () => {
    const span = { start: 4, end: 6 }
    expect(pieceAround('0123456789', span, 2, 3)).toEqual({ before: '…23', match: '45', after: '678…' })
    expect(pieceAround('0123456789', span, 9, 9)).toEqual({ before: '0123', match: '45', after: '6789' })
    expect(pieceAround('ab😀45😀', span, 1, 1)).toEqual({ before: '…😀', match: '45', after: '…' })
  })

  it('is the start of the value in a cell that has room for the match then, and else where the match is', () => {
    const drawnWidth = (text: string): number => text.length * 10
    const text = `${'x'.repeat(50)}needle${'y'.repeat(50)}`
    const span = matchIn(text, 'needle')!
    expect(pieceInCell(text, span, 600, drawnWidth).before).toBe('x'.repeat(50))
    // A third of the cell, with the dots, for what is before it.
    expect(pieceInCell(text, span, 200, drawnWidth)).toEqual({ before: '…xxxxxx', match: 'needle', after: 'y'.repeat(50) })
    // However narrow it is, the match comes first.
    expect(pieceInCell(text, span, 20, drawnWidth).before).toBe('…')
    // All of a value that just fits stays as it is.
    expect(pieceInCell('abcneedle', matchIn('abcneedle', 'needle')!, 90, drawnWidth).before).toBe('abc')
  })
})
