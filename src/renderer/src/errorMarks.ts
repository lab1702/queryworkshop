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

const NAME = String.raw`(?:"(?:[^"]|"")*"|[\p{L}\p{N}_$]+)`
/** A name with what it is in, such as `o.city`, a number, or a string: what is underlined as a whole. */
const WORD = new RegExp(String.raw`${NAME}(?:\.${NAME})*|'(?:[^']|'')*'`, 'uy')

/** The word or sign at an index into a line, or, where the line has ended by then, the last one before: [start, end). */
function wordAt(line: string, index: number): [number, number] | null {
  let start = index
  if (line.slice(index).trim() === '') {
    const last = /[\p{L}\p{N}_$]+\s*$|\S\s*$/u.exec(line.slice(0, index))
    if (!last) return null
    start = last.index
  }
  WORD.lastIndex = start
  const word = WORD.exec(line)?.[0] ?? String.fromCodePoint(line.codePointAt(start)!)
  return [start, start + word.length]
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
    const before = seen.current
    seen.current = new Map(tabs.map(({ id, runId, messages }) => [id, { runId, count: messages.length }]))
    for (const { id, runId, messages, script } of tabs) {
      const last = before.get(id)
      if (last && last.runId !== runId) editorNow.current()?.markErrors(id, null)
      const errors = messages.slice(last?.runId === runId ? last.count : 0).filter(({ severity, place }) => severity === 'error' && place)
      if (errors.length > 0) editorNow.current()?.markErrors(id, { script: script ?? '', errors })
    }
  }, [tabs])
}
