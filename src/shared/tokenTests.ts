/** What is asked of a token of a script, by all that reads the tokens `lex` of completion.ts gives. */
import type { Token } from './completion'

export const isName = (token: Token | undefined): token is Token => token?.kind === 'word' || token?.kind === 'quoted'
export const isPunct = (token: Token | undefined, value: string): boolean => token?.kind === 'punct' && token.value === value

/** The words that can stand between CREATE and the kind of thing it makes. */
const BEFORE_KIND = new Set(['or', 'replace', 'temp', 'temporary', 'persistent', 'unique', 'recursive'])

/** Where the word for the kind of thing is that the statement from token `start` makes, or -1 when it is no CREATE. */
export function createdKind(tokens: Token[], start: number): number {
  if (tokens[start]?.word !== 'create') return -1
  let at = start + 1
  while (BEFORE_KIND.has(tokens[at]?.word ?? '')) at++
  return at
}

/** The open bracket a cursor after token `before` is directly inside, or -1 when it is inside none. */
export function cursorBracket(tokens: Token[], inside: Int32Array, start: number, before: number): number {
  if (before < start) return -1
  return isPunct(tokens[before], '(') ? before : inside[before]
}

/** The index of the open bracket that the closing bracket at `close` closes. */
export function openingBracket(tokens: Token[], inside: Int32Array, close: number): number {
  return isPunct(tokens[close - 1], '(') ? close - 1 : inside[close - 1]
}
