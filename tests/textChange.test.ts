/** The one edit that makes a text of another, for a script that has changed on disk. */
import { describe, expect, it } from 'vitest'
import { changeBetween } from '../src/renderer/src/textChange'

/** What `before` is once the change has been made to it. */
function changed(before: string, after: string): string {
  const change = changeBetween(before, after)
  if (!change) return before
  const lines = before.split('\n')
  const index = ({ line, column }: { line: number; column: number }): number =>
    lines.slice(0, line - 1).reduce((sum, text) => sum + text.length + 1, 0) + column - 1
  return before.slice(0, index(change.start)) + change.text + before.slice(index(change.end))
}

describe('the change between two texts', () => {
  it('is none when they are the same', () => {
    expect(changeBetween('select 1', 'select 1')).toBeNull()
  })

  it('leaves out what they have in common at both ends', () => {
    expect(changeBetween('a\nselect 1\nb', 'a\nselect 12\nb')).toEqual({
      start: { line: 2, column: 9 },
      end: { line: 2, column: 9 },
      text: '2'
    })
    expect(changeBetween('a\nb\nc', 'a\nc')).toMatchObject({ start: { line: 2, column: 1 }, end: { line: 3, column: 1 }, text: '' })
  })

  it.each([
    ['', 'select 1\n'],
    ['select 1\n', ''],
    ['aaa', 'aa'],
    ['aa', 'aaa'],
    ['\n\n\n', '\n\n'],
    ['one\ntwo\nthree\n', 'zero\none\nthree\nfour'],
    // The two halves of one emoji are the same as those of another in part.
    ["select '\u{1F600}'", "select '\u{1F601}'"],
    ["select '\u{1F600}'", "select '\u{1FA00}'"],
    ['x\u{1F600}', 'x\u{1F600}\u{1F600}']
  ])('makes the one of the other: %j to %j', (before, after) => {
    expect(changed(before, after)).toBe(after)
    const change = changeBetween(before, after)!
    // No half of a character on its own, which would not come back from UTF-8 as it was.
    expect(Buffer.from(change.text, 'utf8').toString('utf8')).toBe(change.text)
  })

  it('cuts no character in two', () => {
    expect(changeBetween("'\u{1F600}'", "'\u{1F601}'")).toEqual({ start: { line: 1, column: 2 }, end: { line: 1, column: 4 }, text: '\u{1F601}' })
    expect(changeBetween("'\u{1F600}'", "'\u{1FA00}'")!.text).toBe('\u{1FA00}')
  })
})
