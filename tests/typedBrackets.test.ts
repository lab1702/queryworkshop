// When a bracket or quote that is typed is the one the editor has written already.
import { describe, expect, it, vi } from 'vitest'
import { closesFirst, pairAfter } from '../src/renderer/src/typedBrackets'

// Told apart by the text alone, which needs nothing of Monaco.
vi.mock('monaco-editor/editor/editor.api.js', () => ({}))

describe('a bracket typed after a text that starts with an open one', () => {
  it.each([
    ['(\n    id int,\n    name varchar\n', ')'],
    ['(select f(a), [1, 2], {b: (1)}\n', ')'],
    ['[\n1', ']'],
    ["(\n')', \")\", '(' -- (\n", ')'],
    ['(\r\n/* ( */ 1\r\n', ')']
  ])('closes that one: %j', (text, closer) => expect(closesFirst(text, closer)).toBe(true))

  it.each([
    // Another that was opened after it.
    ['(\nselect f(a', ')'],
    ['(\n[1', ']'],
    // It is closed already.
    ['(\n1) + (2', ')'],
    ['(\n1)', ')'],
    // No bracket at all, in a string, a name or a comment.
    ["(\n'a", ')'],
    ['(\n"a', ')'],
    ['(\n1 -- a', ')'],
    ['(\n1 /* a', ')']
  ])('does not: %j', (text, closer) => expect(closesFirst(text, closer)).toBe(false))
})

describe('where a pair is after a change of the text', () => {
  const change = (rangeOffset: number, rangeLength: number, text: string) => ({ rangeOffset, rangeLength, text })

  it('goes with the text around it', () => {
    // "f(1)": the brackets are at 1 and 3.
    expect(pairAfter([1, 3], [change(0, 0, 'ab')])).toEqual([3, 5])
    expect(pairAfter([1, 3], [change(0, 1, '')])).toEqual([0, 2])
    expect(pairAfter([1, 3], [change(3, 0, '\r\n')])).toEqual([1, 5])
    expect(pairAfter([1, 3], [change(1, 0, '(')])).toEqual([2, 4])
    expect(pairAfter([1, 3], [change(2, 1, '')])).toEqual([1, 2])
    expect(pairAfter([1, 3], [change(4, 0, ';')])).toEqual([1, 3])
  })

  it('is told of several changes one after the other', () => {
    expect(pairAfter([1, 3], [change(4, 0, 'x'), change(2, 0, 'yy'), change(0, 1, '')])).toEqual([0, 4])
  })

  it('is nowhere once one of the two has been taken away or typed over', () => {
    expect(pairAfter([1, 3], [change(3, 1, ')')])).toBeNull()
    expect(pairAfter([1, 3], [change(1, 1, '')])).toBeNull()
    expect(pairAfter([1, 3], [change(0, 4, 'f(1)')])).toBeNull()
  })
})

it('a quote closes the string that is open, and no other', () => {
  expect(closesFirst("'a\nb", "'")).toBe(true)
  expect(closesFirst("'a ( \"\n", "'")).toBe(true)
  expect(closesFirst('"a\n', '"')).toBe(true)
  expect(closesFirst("'a' || ", "'")).toBe(false)
  expect(closesFirst('"a\n', "'")).toBe(false)
})
