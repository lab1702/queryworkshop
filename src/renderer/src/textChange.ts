import type { ScriptPlace } from '../../shared/protocol'

/** A piece of a text, from one place up to another, and what stands there in the new text. */
export interface TextChange {
  start: ScriptPlace
  end: ScriptPlace
  text: string
}

const isHigh = (code: number): boolean => code >= 0xd800 && code < 0xdc00
/** Whether `index` is between the two halves of one character, as those of an emoji are. */
const splits = (text: string, index: number): boolean =>
  index > 0 && index < text.length && isHigh(text.charCodeAt(index - 1)) && (text.charCodeAt(index) & 0xfc00) === 0xdc00

function placeOf(text: string, index: number): ScriptPlace {
  let line = 1
  let start = 0
  for (let end = text.indexOf('\n'); end !== -1 && end < index; end = text.indexOf('\n', start)) {
    line++
    start = end + 1
  }
  return { line, column: index - start + 1 }
}

/**
 * The one change that makes `after` of `before`, with what the two have in common at their start and end left out of
 * it, or null when they are the same. Both have their lines ended by a line feed alone.
 */
export function changeBetween(before: string, after: string): TextChange | null {
  if (before === after) return null
  const most = Math.min(before.length, after.length)
  let start = 0
  while (start < most && before.charCodeAt(start) === after.charCodeAt(start)) start++
  if (splits(before, start) || splits(after, start)) start--
  let same = 0
  while (same < most - start && before.charCodeAt(before.length - 1 - same) === after.charCodeAt(after.length - 1 - same)) same++
  if (splits(before, before.length - same) || splits(after, after.length - same)) same--
  return {
    start: placeOf(before, start),
    end: placeOf(before, before.length - same),
    text: after.slice(start, after.length - same)
  }
}
