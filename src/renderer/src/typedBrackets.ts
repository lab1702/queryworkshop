/**
 * What is typed at the brackets and quotes the editor writes by itself. Monaco types over one of those only while it is
 * on the line it was made on, and never over the brackets a suggestion wrote; those who always type a bracket
 * themselves, as SSMS has them do, would be left with one too many, which is a syntax error.
 */
import * as monaco from 'monaco-editor/editor/editor.api.js'
import { scanSql, trimBlanks } from '../../shared/tokens'

const CLOSED_BY: Record<string, string> = { '(': ')', '[': ']', '{': '}', "'": "'", '"': '"' }
const OPENS = new Set(['(', '[', '{'])
const CLOSES = new Set([')', ']', '}'])

/**
 * Whether `closer`, typed after `text`, closes the bracket or quote that `text` starts with: not one that was opened
 * after it, and not where it would be a part of a string or a comment.
 */
export function closesFirst(text: string, closer: string): boolean {
  if (!CLOSES.has(closer)) return text.startsWith(closer) && scanSql(text).open && !scanSql(text + closer).open
  const { tokens, open } = scanSql(text + closer)
  if (open || tokens.at(-1) !== closer) return false
  let depth = 0
  for (const [index, token] of tokens.entries()) {
    if (OPENS.has(token)) depth++
    else if (CLOSES.has(token) && --depth === 0) return index === tokens.length - 1
  }
  return false
}

/** A pair of which the editor wrote the second: the marks on both, which go with the text around them. */
type Pair = [opener: string, closer: string]

const isAt = (range: monaco.IRange | null, { lineNumber, column }: monaco.IPosition): boolean =>
  range !== null && range.startLineNumber === lineNumber && range.startColumn === column && range.endColumn === column + 1

/**
 * Takes what is typed in the editor. A closing bracket or quote takes the place of the one the editor made, also where
 * Enter has moved that to a later line; alone on its line it is put under the line its bracket was opened on.
 */
export function typedBrackets(editor: monaco.editor.IStandaloneCodeEditor): {
  /** Says that a suggestion was taken that wrote a pair of brackets around the cursor: a bracket typed next is that one. */
  wrote(): void
  dispose(): void
} {
  const pairs = new WeakMap<monaco.editor.ITextModel, Pair[]>()
  /** True until the first key after a suggestion wrote the brackets the cursor is in. */
  let justWritten = false
  const forget = (): void => void (justWritten = false)

  /** The pairs that are still there, the last one made first. */
  const kept = (model: monaco.editor.ITextModel): Pair[] => {
    const now: Pair[] = []
    for (const pair of pairs.get(model) ?? []) {
      const [opener, closer] = pair.map((id) => model.getDecorationRange(id))
      if (opener && closer && CLOSED_BY[model.getValueInRange(opener)] === model.getValueInRange(closer)) now.push(pair)
      else model.deltaDecorations(pair, [])
    }
    pairs.set(model, now)
    return now
  }

  /** Remembers the pair around the cursor, of which the second was not typed. */
  const note = (model: monaco.editor.ITextModel, { lineNumber, column }: monaco.IPosition): boolean => {
    const around = new monaco.Range(lineNumber, Math.max(1, column - 1), lineNumber, column + 1)
    const text = model.getValueInRange(around)
    if (text.length !== 2 || CLOSED_BY[text[0]] !== text[1]) return false
    const mark = (from: number): monaco.editor.IModelDeltaDecoration => ({
      range: new monaco.Range(lineNumber, from, lineNumber, from + 1),
      options: { stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges }
    })
    const [opener, closer] = model.deltaDecorations([], [mark(column - 1), mark(column)])
    pairs.set(model, [[opener, closer], ...kept(model)])
    return true
  }

  /** Has what is typed at `at` take the place of the one the editor made on a later line than its pair's first. */
  const closed = (model: monaco.editor.ITextModel, at: monaco.Position, text: string): boolean => {
    for (const pair of kept(model)) {
      const opener = model.getDecorationRange(pair[0])!
      const closer = model.getDecorationRange(pair[1])!
      const made = closer.getStartPosition()
      if (model.getValueInRange(closer) !== text || closer.startLineNumber === opener.startLineNumber) continue
      if (made.isBefore(at) || !opener.getStartPosition().isBefore(at)) continue
      // Blanks in a string are a part of it.
      const between = model.getValueInRange(monaco.Range.fromPositions(at, made))
      if ((CLOSES.has(text) ? trimBlanks(between) : between) !== '') continue
      if (!closesFirst(model.getValueInRange(monaco.Range.fromPositions(opener.getStartPosition(), at)), text)) continue
      const alone = CLOSES.has(text) && at.lineNumber > opener.startLineNumber && at.column <= firstColumn(model, at.lineNumber)
      const indent = alone ? model.getLineContent(opener.startLineNumber).slice(0, firstColumn(model, opener.startLineNumber) - 1) : ''
      const from = alone ? new monaco.Position(at.lineNumber, 1) : at
      const after = new monaco.Position(from.lineNumber, from.column + indent.length + text.length)
      editor.pushUndoStop()
      editor.executeEdits(
        'keyboard',
        [{ range: monaco.Range.fromPositions(from, closer.getEndPosition()), text: indent + text }],
        [monaco.Selection.fromPositions(after)]
      )
      editor.revealPosition(after)
      return true
    }
    return false
  }

  const type = (text: string): void => {
    const model = editor.getModel()
    const selections = editor.getSelections() ?? []
    const at = selections.length === 1 && selections[0].isEmpty() ? selections[0].getPosition() : null
    if (justWritten && text === '(') return forget()
    if (model && at && (CLOSES.has(text) || CLOSED_BY[text] === text) && closed(model, at, text)) return
    const before = model?.getValueLength()
    editor.trigger('keyboard', 'type', { text })
    if (!model || !at || before === undefined) return
    if (CLOSED_BY[text] !== undefined && model.getValueLength() === before + 2) note(model, editor.getPosition()!)
    // Typed over by Monaco itself: it is the user's from then on.
    else if (model.getValueLength() === before) {
      const typed = kept(model).find(([, closer]) => isAt(model.getDecorationRange(closer), at))
      if (typed) {
        model.deltaDecorations(typed, [])
        kept(model)
      }
    }
  }

  const parts = [
    // Monaco has a command for what is typed, and runs the one that was registered last.
    monaco.editor.registerCommand('type', (_accessor, { text }: { text: string }) => type(text)),
    editor.onDidChangeCursorPosition(forget),
    editor.onDidChangeModelContent(forget),
    editor.onDidChangeModel(forget),
    editor.onDidBlurEditorText(forget),
    editor.onKeyDown(({ browserEvent: { key } }) => {
      // Shift comes before the bracket it makes.
      if (key !== '(' && !['Shift', 'AltGraph', 'Alt', 'Control', 'Dead'].includes(key)) forget()
    })
  ]
  return {
    wrote() {
      const model = editor.getModel()
      const at = editor.getSelections()?.length === 1 ? editor.getPosition() : null
      justWritten = model !== null && at !== null && note(model, at)
    },
    dispose() {
      for (const part of parts) part.dispose()
    }
  }
}

/** The column of the first character of a line that is not blank, or the one after its last. */
function firstColumn(model: monaco.editor.ITextModel, line: number): number {
  const first = model.getLineFirstNonWhitespaceColumn(line)
  return first === 0 ? model.getLineMaxColumn(line) : first
}
