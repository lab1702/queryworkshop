// When a bracket or quote that is typed is the one the editor has written already.
import { describe, expect, it, vi } from 'vitest'
import { closesFirst } from '../src/renderer/src/typedBrackets'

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

it('a quote closes the string that is open, and no other', () => {
  expect(closesFirst("'a\nb", "'")).toBe(true)
  expect(closesFirst("'a ( \"\n", "'")).toBe(true)
  expect(closesFirst('"a\n', '"')).toBe(true)
  expect(closesFirst("'a' || ", "'")).toBe(false)
  expect(closesFirst('"a\n', "'")).toBe(false)
})
