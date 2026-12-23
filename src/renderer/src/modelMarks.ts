/** The marks of errors in the texts of the editor, which go with the text around them and are gone once it is edited. */
import * as monaco from 'monaco-editor/editor/editor.api.js'
import { asMarkdown } from './errorMarks'
import type { ErrorMark } from './errorMarks'

interface Marked {
  /** Where each mark is, by the id the text gave it, before the next edit. */
  ranges: Map<string, monaco.IRange>
  listening: monaco.IDisposable
}
const marked = new WeakMap<monaco.editor.ITextModel, Marked>()

/** Takes the marks from a text. */
export function clearErrorMarks(model: monaco.editor.ITextModel): void {
  const all = marked.get(model)
  if (!all) return
  all.listening.dispose()
  marked.delete(model)
  model.deltaDecorations([...all.ranges.keys()], [])
}

/** Where the error is that comes after a place in a text, or before it with -1: from the last on to the first. Null when none is marked. */
export function nextErrorMark(model: monaco.editor.ITextModel, from: monaco.Position, step: 1 | -1): monaco.Position | null {
  const places = [...(marked.get(model)?.ranges.values() ?? [])].map(monaco.Range.getStartPosition).sort(monaco.Position.compare)
  if (step === -1) return places.findLast((place) => place.isBefore(from)) ?? places.at(-1) ?? null
  return places.find((place) => from.isBefore(place)) ?? places[0] ?? null
}

/** Marks places in a text beside those that are marked already. Each goes with the text around it, and is gone once it is edited itself. */
export function addErrorMarks(model: monaco.editor.ITextModel, marks: ErrorMark[]): void {
  if (marks.length === 0) return
  const all: Marked = marked.get(model) ?? { ranges: new Map(), listening: model.onDidChangeContent((event) => edited(model, event)) }
  marked.set(model, all)
  const ranges = marks.map(({ line, column, end }) => new monaco.Range(line, column, line, end))
  const ids = model.deltaDecorations(
    [],
    marks.map(({ text }, index) => ({
      range: ranges[index],
      options: {
        description: 'query error',
        // Monaco's own wavy line, which it has for each of its themes, those for contrast too.
        className: 'squiggly-error',
        hoverMessage: { value: asMarkdown(text) },
        stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        overviewRuler: { color: { id: 'editorOverviewRuler.errorForeground' }, position: monaco.editor.OverviewRulerLane.Right }
      }
    }))
  )
  for (const [index, id] of ids.entries()) all.ranges.set(id, ranges[index])
}

function edited(model: monaco.editor.ITextModel, { changes, isFlush }: monaco.editor.IModelContentChangedEvent): void {
  const all = marked.get(model)
  if (!all) return
  const gone: string[] = []
  for (const [id, was] of all.ranges) {
    const now = model.getDecorationRange(id)
    // Also by what is written or taken away right beside it, as the comma before the one that was too many.
    if (isFlush || !now || changes.some(({ range }) => monaco.Range.areIntersectingOrTouching(range, was))) gone.push(id)
    else all.ranges.set(id, now)
  }
  for (const id of gone) all.ranges.delete(id)
  model.deltaDecorations(gone, [])
  if (all.ranges.size === 0) clearErrorMarks(model)
}
