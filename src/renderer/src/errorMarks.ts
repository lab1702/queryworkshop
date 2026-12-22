/** The places of errors in the scripts of the query windows, underlined in the editor until the text there is edited. */
import { useEffect, useRef } from 'react'
import type { EditorHandle } from './components/Editor'
import { placeNow } from './places'
import type { LogMessage, QueryTab } from './state/model'

/** An error as Messages has it. */
export type PlacedError = Pick<LogMessage, 'text' | 'place'>

/** A piece of one line of a script, from `column` up to `end`, and what is said of it. */
export interface ErrorMark {
  line: number
  column: number
  end: number
  text: string
}

/** Characters of a name or a number, taken some at a time: one long run of them would overflow the stack of the regular expression. */
const NAME_PART = /[\p{L}\p{N}_$]{1,1000}/uy

/**
 * Where a name, a number or a quoted text that starts at an index into a line ends; the index itself where none does.
 * By hand for what is in quotes: a line can hold millions of characters, as of a dump that is missing a quote.
 */
function partEnd(line: string, start: number): number {
  const quote = line[start]
  if (quote === '"' || quote === "'") {
    for (let at = line.indexOf(quote, start + 1); at !== -1; at = line.indexOf(quote, at + 2)) {
      // Doubled, it is one in the text.
      if (line[at + 1] !== quote) return at + 1
    }
    return start
  }
  NAME_PART.lastIndex = start
  let end = start
  while (NAME_PART.test(line)) end = NAME_PART.lastIndex
  return end
}

/** The character that ends at an index into a line, both halves of it where it has two. */
function characterBefore(line: string, end: number): string {
  const last = line.slice(Math.max(0, end - 2), end)
  return String.fromCodePoint(last.codePointAt(0)!) === last ? last : last.slice(-1)
}

/**
 * The word or sign at an index into a line, or, where the line has ended by then, the last one before: [start, end).
 * A name goes with what it is in, such as `o.city`, and a string is a whole.
 */
function wordAt(line: string, index: number): [number, number] | null {
  let start = index
  if (line.slice(index).trim() === '') {
    const end = line.slice(0, index).trimEnd().length
    if (end === 0) return null
    start = end
    while (start > 0) {
      const before = characterBefore(line, start)
      NAME_PART.lastIndex = 0
      if (!NAME_PART.test(before)) break
      start -= before.length
    }
    if (start === end) start -= characterBefore(line, end).length
  }
  let end = partEnd(line, start)
  if (end === start) return [start, start + String.fromCodePoint(line.codePointAt(start)!).length]
  while (line[start] !== "'" && line[end] === '.' && line[end + 1] !== "'") {
    const next = partEnd(line, end + 1)
    if (next === end + 1) break
    end = next
  }
  return [start, end]
}

/**
 * What to underline for an error of the script `before` in what the script is by `now`: what the marks of DuckDB's own
 * are under, or the word there when it is only one mark. Null for an error that DuckDB names no line of, as only its
 * statement is known, and where the line has been edited meanwhile.
 */
export function errorMark({ text, place }: PlacedError, before: string, now: string): ErrorMark | null {
  if (!place) return null
  const at = text.lastIndexOf(`\n\nLINE ${place.line}: `)
  const shown = at === -1 ? null : /^\n\nLINE [^\n]*\n[ \t]*(\^+)/.exec(text.slice(at))
  if (!shown) return null
  const lineOf = (script: string, line: number): string => script.split(/\r\n|\r|\n/, line)[line - 1] ?? ''
  const line = lineOf(before, place.line)
  const from = place.column - 1
  const marks = shown[1].length
  const under = line.slice(from, from + marks)
  // DuckDB marks a wide character twice, and some not at all.
  const range = marks > 1 && /^[ -~]+$/.test(under) ? ([from, from + under.length] as const) : wordAt(line, from)
  const there = placeNow(place, before, now).line
  if (!range || range[0] >= range[1] || lineOf(now, there) !== line) return null
  // A hint, if there is one, comes after the line it shows.
  const says = [text.slice(0, at), text.slice(at + shown[0].length)].map((part) => part.trim()).filter((part) => part !== '')
  return { line: there, column: range[0] + 1, end: range[1] + 1, text: says.join('\n\n') }
}

/**
 * What to underline for the errors of a run. One that cannot be worked out is left out: a mark is only a help, and an
 * error here would take the whole page down.
 */
export function errorMarks(errors: readonly PlacedError[], before: string, now: string): ErrorMark[] {
  return errors.flatMap((error) => {
    try {
      return errorMark(error, before, now) ?? []
    } catch (problem) {
      console.error('An error could not be marked in the script:', problem)
      return []
    }
  })
}

/** A text as Markdown that shows it as it is. */
export function asMarkdown(text: string): string {
  return text
    .replace(/[\\`*_{}[\]()#+!~<>&|-]/g, '\\$&')
    .replace(/[ \t]+/g, (blanks) => (blanks.length === 1 ? ' ' : '&nbsp;'.repeat(blanks.length)))
    .replace(/\r?\n/g, '\\\n')
}

/** Has the editor mark the errors of each query window's last run or plan as they come, and none once the next one starts. */
export function useErrorMarks(tabs: QueryTab[], editor: () => EditorHandle | null): void {
  /** Of each query window, the run whose messages were looked at last and how many. A mark that is gone does not come back with the next message. */
  const seen = useRef(new Map<string, { runId: string | null; count: number }>())
  const editorNow = useRef(editor)
  useEffect(() => {
    /** Marks errors, or takes the marks away. A failure of that must not take the page down, which React does with one in an effect. */
    const mark = (...given: Parameters<EditorHandle['markErrors']>): void => {
      try {
        editorNow.current()?.markErrors(...given)
      } catch (problem) {
        console.error('The errors could not be marked in the script:', problem)
      }
    }
    const before = seen.current
    seen.current = new Map(tabs.map(({ id, runId, messages }) => [id, { runId, count: messages.length }]))
    for (const { id, runId, messages, script } of tabs) {
      const last = before.get(id)
      if (last && last.runId !== runId) mark(id, null)
      const errors = messages.slice(last?.runId === runId ? last.count : 0).filter(({ severity, place }) => severity === 'error' && place)
      if (errors.length > 0) mark(id, { script: script ?? '', errors })
    }
  }, [tabs])
}
