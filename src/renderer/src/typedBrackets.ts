/**
 * What is typed at the brackets and quotes the editor writes by itself. Monaco types over one of those only while it is
 * on the line it was made on, and never over the opening bracket or the quotes a suggestion wrote; those who always type
 * these themselves, as SSMS has them do, would be left with one too many, which is a syntax error.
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

/** Where the two of a pair are of which the editor wrote the second, in characters from the start of the script. */
export type Pair = readonly [opener: number, closer: number]

/** Where a pair is after a change of the text, or null where one of the two was in what changed. */
export function pairAfter(
  pair: Pair,
  changes: readonly Pick<monaco.editor.IModelContentChange, 'rangeOffset' | 'rangeLength' | 'text'>[]
): Pair | null {
  let [opener, closer] = pair
  for (const { rangeOffset, rangeLength, text } of changes) {
    const end = rangeOffset + rangeLength
    const by = text.length - rangeLength
    for (const at of [opener, closer]) if (rangeOffset <= at && end > at) return null
    if (end <= opener) opener += by
    if (end <= closer) closer += by
  }
  return [opener, closer]
}

/** What is known of the pairs in a script. */
interface Known {
  /** The version of the text the pairs are in. */
  version: number
  /** Those a cursor is in, the last one made first. */
  pairs: Pair[]
  /** By version of the text, the pairs there were when it was made, and those that were left at the end: for Redo and Undo. */
  versions: Map<number, { made: Pair[]; left: Pair[] }>
}

/** How many versions of a text have their pairs kept: as far as anyone goes back with Undo to type a bracket again. */
const MOST_VERSIONS = 1000

/** The class Monaco gives a bracket or quote it has written and still types over by itself. */
const MONACO_CLOSED = 'auto-closed-character'

/**
 * Takes what is typed in the editor. A closing bracket or quote takes the place of the one the editor made, also where
 * Enter has moved that to a later line; alone on its line it is put under the line its bracket was opened on.
 *
 * As Monaco does with its own, a pair is forgotten once no cursor is in it any more, and with several cursors each has to
 * be at one of its own: what is typed there otherwise is for something else. Unlike there, Undo and Redo bring back the
 * pairs that the text they go to had.
 */
export function typedBrackets(editor: monaco.editor.IStandaloneCodeEditor): {
  /**
   * Says that a suggestion was taken that wrote `characters` of the kind the user may go on to type: a `(` with the
   * cursor behind it, the `"` at the end of a name, or both. Typed next, they are those.
   */
  wrote(characters: string): void
  dispose(): void
} {
  const scripts = new WeakMap<monaco.editor.ITextModel, Known>()
  /** What a suggestion wrote that has still to be typed, until any other key. */
  let written = ''
  const forget = (): void => void (written = '')

  /** Keeps which pairs this version of the text has, for when Undo or Redo comes back to it. */
  const keep = ({ version, versions, pairs }: Known, isMade = false): void => {
    const before = versions.get(version)
    if (pairs.length === 0 && !before) return
    versions.set(version, { made: before && !isMade ? before.made : pairs, left: pairs })
    if (versions.size > MOST_VERSIONS) versions.delete(versions.keys().next().value!)
  }

  /** Forgets the pairs no cursor is in. */
  const leave = (model: monaco.editor.ITextModel, known: Known): void => {
    const selected = (editor.getSelections() ?? []).map((selection) => [
      model.getOffsetAt(selection.getStartPosition()),
      model.getOffsetAt(selection.getEndPosition())
    ])
    known.pairs = known.pairs.filter(([opener, closer]) => selected.some(([from, to]) => opener < from && to <= closer))
    keep(known)
  }

  // Not by marks in the text, as Monaco has its own: it tells of the cursor in the middle of changing those, when no
  // others may be changed.
  const knownOf = (model: monaco.editor.ITextModel): Known => {
    const before = scripts.get(model)
    if (before) return before
    const known: Known = { version: model.getAlternativeVersionId(), pairs: [], versions: new Map() }
    scripts.set(model, known)
    // For as long as the script is there, also while another is shown. The editor's own event for this comes before an
    // Undo has given the text its version.
    model.onDidChangeContent(({ changes, isUndoing, isRedoing }) => {
      known.version = model.getAlternativeVersionId()
      // Only Undo and Redo come to a version there was before.
      const then = known.versions.get(known.version)
      if (then) known.pairs = isRedoing ? then.made : then.left
      else known.pairs = known.pairs.map((pair) => pairAfter(pair, changes)).filter((pair) => pair !== null)
      keep(known)
      // These have moved the cursor by now. Anything else moves it once the text has changed, which `onMove` is told of.
      if ((isUndoing || isRedoing) && editor.getModel() === model) leave(model, known)
    })
    return known
  }

  const onMove = (): void => {
    forget()
    const model = editor.getModel()
    const known = model && scripts.get(model)
    if (known && known.version === model.getAlternativeVersionId()) leave(model, known)
  }

  /** Whether a place is between the two of a pair, with nothing else there. */
  const isInPair = (model: monaco.editor.ITextModel, { lineNumber, column }: monaco.IPosition): boolean => {
    if (column === 1) return false
    const text = model.getValueInRange(new monaco.Range(lineNumber, column - 1, lineNumber, column + 1))
    return text.length === 2 && CLOSED_BY[text[0]] === text[1]
  }
  /** Remembers the pair around each cursor, of which the second was not typed. */
  const note = (model: monaco.editor.ITextModel): void => {
    const places = (editor.getSelections() ?? []).map((selection) => selection.getPosition()).filter((at) => isInPair(model, at))
    if (places.length === 0) return
    const known = knownOf(model)
    const made = places.map((at) => model.getOffsetAt(at)).map((offset): Pair => [offset - 1, offset])
    known.pairs = [...made, ...known.pairs]
    keep(known, true)
  }

  /**
   * Whether Monaco types over the one at a place by itself, which it does not after a backslash: that is no escape in SQL.
   * Its mark has to start there. A suggestion that wrote the closing one anew leaves the mark behind that, with nothing
   * in it, also after an Undo.
   */
  const isMonacos = (model: monaco.editor.ITextModel, { lineNumber, column }: monaco.Position, text: string): boolean => {
    if (!CLOSES.has(text) && model.getLineContent(lineNumber)[column - 2] === '\\') return false
    const closer = new monaco.Range(lineNumber, column, lineNumber, column + 1)
    return model.getDecorationsInRange(closer).some(({ range, options }) => options.inlineClassName === MONACO_CLOSED && range.startColumn === column)
  }

  /** What `text`, typed at `at`, has to replace to take the place of the one the editor made; null where it closes none. */
  const closing = (
    model: monaco.editor.ITextModel,
    at: monaco.Position,
    text: string
  ): { range: monaco.Range; text: string; oneLine: boolean } | null => {
    for (const [opener, closer] of knownOf(model).pairs) {
      const [start, made, end] = [opener, closer, closer + 1].map((offset) => model.getPositionAt(offset))
      if (model.getValueInRange(monaco.Range.fromPositions(made, end)) !== text) continue
      const oneLine = start.lineNumber === made.lineNumber
      // As Monaco has it, only right before it, where it is on the line of its opener.
      if (oneLine && !made.equals(at)) continue
      // Blanks in a string are a part of it.
      const between = model.getValueInRange(monaco.Range.fromPositions(at, made))
      if ((CLOSES.has(text) ? trimBlanks(between) : between) !== '') continue
      if (!closesFirst(model.getValueInRange(monaco.Range.fromPositions(start, at)), text)) continue
      const alone = CLOSES.has(text) && at.lineNumber > start.lineNumber && at.column <= firstColumn(model, at.lineNumber)
      const indent = alone ? model.getLineContent(start.lineNumber).slice(0, firstColumn(model, start.lineNumber) - 1) : ''
      const from = alone ? new monaco.Position(at.lineNumber, 1) : at
      return { range: monaco.Range.fromPositions(from, end), text: indent + text, oneLine }
    }
    return null
  }

  /** Has what is typed at each cursor take the place of the one the editor made, where Monaco does not do that by itself. */
  const closed = (model: monaco.editor.ITextModel, cursors: monaco.Position[], text: string): boolean => {
    const edits = cursors.map((at) => closing(model, at, text)).filter((edit) => edit !== null)
    // Two cursors before the same one are not both at one of their own.
    const ends = new Set(edits.map(({ range }) => range.getEndPosition().toString()))
    if (ends.size < cursors.length || cursors.every((at) => isMonacos(model, at, text))) return false
    // On one line nothing changes to be seen, and Undo has no step for it.
    if (!edits.every(({ oneLine }) => oneLine)) {
      editor.pushUndoStop()
      upToDate(model, Math.max(...edits.map(({ range }) => range.endLineNumber)))
    }
    editor.executeEdits('keyboard', edits, (undone) => undone.map(({ range }) => monaco.Selection.fromPositions(range.getEndPosition())))
    editor.revealPosition(editor.getPosition()!)
    return true
  }

  const type = (text: string): void => {
    const model = editor.getModel()
    const selections = editor.getSelections() ?? []
    const cursors = selections.every((selection) => selection.isEmpty()) ? selections.map((selection) => selection.getPosition()) : []
    if (text.length === 1 && written.includes(text)) {
      written = written.slice(written.indexOf(text) + 1)
      return
    }
    if (model && cursors.length > 0 && (CLOSES.has(text) || CLOSED_BY[text] === text) && closed(model, cursors, text)) return
    const before = model?.getValueLength()
    editor.trigger('keyboard', 'type', { text })
    if (!model || cursors.length === 0 || before === undefined || CLOSED_BY[text] === undefined) return
    if (model.getValueLength() === before + 2 * cursors.length) note(model)
  }

  const parts = [
    // Monaco has a command for what is typed, and runs the one that was registered last.
    monaco.editor.registerCommand('type', (_accessor, { text }: { text: string }) => type(text)),
    editor.onDidChangeModelContent(forget),
    editor.onDidChangeCursorSelection(onMove),
    editor.onDidChangeModel(forget),
    editor.onDidBlurEditorText(forget),
    editor.onKeyDown(({ browserEvent: { key } }) => {
      // Shift comes before the bracket it makes.
      if (!written.includes(key) && !['Shift', 'AltGraph', 'Alt', 'Control', 'Dead'].includes(key)) forget()
    })
  ]
  return {
    wrote(characters) {
      const model = editor.getModel()
      const selections = editor.getSelections() ?? []
      const isThere = (at: monaco.Position): boolean =>
        characters.endsWith('(')
          ? isInPair(model!, at)
          : at.column > 1 && model!.getLineContent(at.lineNumber)[at.column - 2] === characters.at(-1)
      if (!model || !selections.every((selection) => selection.isEmpty() && isThere(selection.getPosition()))) return
      if (characters.endsWith('(')) note(model)
      written = characters
    },
    dispose() {
      for (const part of parts) part.dispose()
    }
  }
}

/**
 * Has Monaco know the tokens as far as `line`, which it finds out a moment after the text has changed. Where an edit takes
 * out lines before that, it reads the brackets with the tokens of other lines, and throws an error.
 */
function upToDate(model: monaco.editor.ITextModel, line: number): void {
  const { tokenization } = model as unknown as { tokenization?: { forceTokenization?(line: number): void } }
  tokenization?.forceTokenization?.(line)
}

/** The column of the first character of a line that is not blank, or the one after its last. */
function firstColumn(model: monaco.editor.ITextModel, line: number): number {
  const first = model.getLineFirstNonWhitespaceColumn(line)
  return first === 0 ? model.getLineMaxColumn(line) : first
}
