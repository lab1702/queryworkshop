import { statementAtLine } from '../../shared/batches'
import type { ScriptPlace } from '../../shared/protocol'

const lines = (text: string): string[] => text.split(/\r\n|\r|\n/)

/**
 * Where a place in the script `before` is in `now`, what the script has become since: an error stays where it was
 * made, whatever is written above it and below. A line that was itself changed gives the line of the change that
 * stands where it stood, or the last of them.
 */
export function placeNow(place: ScriptPlace, before: string, now: string): ScriptPlace {
  if (before === now) return place
  const old = lines(before)
  const current = lines(now)
  const index = place.line - 1
  const most = Math.min(old.length, current.length)
  let same = 0
  while (same < most && old[same] === current[same]) same++
  if (index < same) return place
  // From the end, over what is not already the same from the start.
  let sameAtEnd = 0
  while (sameAtEnd < most - same && old[old.length - 1 - sameAtEnd] === current[current.length - 1 - sameAtEnd]) sameAtEnd++
  if (index >= old.length - sameAtEnd) return { ...place, line: place.line + current.length - old.length }
  // Changed on both sides of it, the line can still be there, or what it has become between the same two others.
  // The one with most of its neighbours is taken, and of several the nearest.
  let found = -1
  let foundScore = -1
  for (let i = same; i < current.length - sameAtEnd; i++) {
    const neighbours = Number(current[i - 1] === old[index - 1]) + Number(current[i + 1] === old[index + 1])
    const unchanged = current[i] === old[index]
    if (!unchanged && neighbours < 2) continue
    const score = 2 * neighbours + Number(unchanged)
    if (score > foundScore || (score === foundScore && Math.abs(i - index) < Math.abs(found - index))) {
      found = i
      foundScore = score
    }
  }
  if (found !== -1) return { ...place, line: found + 1 }
  return { line: Math.max(1, Math.min(place.line, current.length - sameAtEnd)), column: place.column }
}

/**
 * What a message says before, in and after the "LINE 3" that names the line of its place, which is the last one in
 * it. For an error that DuckDB gives no line of, it is the "line 3" its statement starts at, and of a cancel the one
 * its sentence ends with.
 */
export function aroundLine(text: string, { line }: ScriptPlace): [string, string, string] {
  const around = (at: number, length: number): [string, string, string] => [text.slice(0, at), text.slice(at, at + length), text.slice(at + length)]
  const statement = `\n${text}`.lastIndexOf(`\n${statementAtLine(line)}\n`)
  const name = `line ${line}`
  if (statement !== -1) return around(statement + statementAtLine(line).indexOf(name), name.length)
  if (text.endsWith(` ${name}.`)) return around(text.length - name.length - 1, name.length)
  const at = text.lastIndexOf(`\n${name.toUpperCase()}: `) + 1
  return at === 0 ? [text, '', ''] : around(at, name.length)
}

/** A text cut at the "LINE 3" of each of `places`, which come in it in that order: the pieces that name one have it. */
export function linkedText(text: string, places: readonly ScriptPlace[]): { text: string; place?: ScriptPlace }[] {
  const pieces: { text: string; place?: ScriptPlace }[] = []
  let from = 0
  for (const place of places) {
    const name = `LINE ${place.line}`
    const at = text.indexOf(`\n${name}: `, from) + 1
    if (at === 0) continue
    pieces.push({ text: text.slice(from, at) }, { text: name, place })
    from = at + name.length
  }
  return [...pieces, { text: text.slice(from) }]
}

/**
 * A text cut at the "line 3" of each of `places`, which come in it in that order: the pieces that name one have it. Read
 * from its end, as what is in front of those names may be the user's own text.
 */
export function linkedLines(text: string, places: readonly ScriptPlace[]): { text: string; place?: ScriptPlace }[] {
  const pieces: { text: string; place?: ScriptPlace }[] = []
  let rest = text
  for (const place of places.toReversed()) {
    const name = `line ${place.line}`
    const at = [...rest.matchAll(new RegExp(`\\b${name}(?!\\d)`, 'g'))].at(-1)?.index
    if (at === undefined) continue
    pieces.unshift({ text: name, place }, { text: rest.slice(at + name.length) })
    rest = rest.slice(0, at)
  }
  return [{ text: rest }, ...pieces]
}
