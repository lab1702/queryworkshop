import { useEffect, useImperativeHandle, useRef } from 'react'
import type { Ref } from 'react'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import 'monaco-editor/features/register.all.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import { complete, describeItem, enterTakes, filterText, givingWay, offeredUnasked, sortText } from '../../../shared/completion'
import type { Completion, CompletionContext, CompletionItem, CompletionKind } from '../../../shared/completion'
import type { FileColumns } from '../../../shared/fileSources'
import type { AppCommand, CatalogDatabase, CatalogObject, FormatProblem, FormatResult, PieceLine, ScriptPlace, Vocabulary } from '../../../shared/protocol'
import { statementAt } from '../../../shared/statementAt'
import { scanSql } from '../../../shared/tokens'
import { leftByComment, withCommentMarks } from '../commentSelections'
import { editorView, onEditorView, setEditorView } from '../editorView'
import { errorMarks } from '../errorMarks'
import type { PlacedError } from '../errorMarks'
import { EDIT_EVENT, SELECT_ALL_EVENT } from '../keys'
import type { EditCommand, EditorCommand } from '../keys'
import { addErrorMarks, clearErrorMarks, nextErrorMark } from '../modelMarks'
import { placeNow } from '../places'
import { keepUnkeptSql, loadSql, saveSql, stageSql, unstageSql } from '../state/storage'
import { registerSqlHelp } from '../sqlHelp'
import { ONLY_SHOWN, keyNumber, paletteCommands, takenKeys, tidyCommands } from '../paletteCommands'
import type { PaletteAction } from '../paletteCommands'
import { suggestionKeys } from '../suggestionKeys'
import { setCursorPlace } from '../cursorPlace'
import { duckdbConfiguration, duckdbLanguage } from '../sqlLanguage'
import { changeBetween } from '../textChange'
import type { TextChange } from '../textChange'
import { loadPlaces, savePlaces, viewIn, viewNow } from '../lastPlaces'
import type { ScriptView } from '../lastPlaces'
import { acceptTextDrops } from '../textDrops'
import { typedBrackets } from '../typedBrackets'
import { CONTRAST_COLOURS, EDITOR_COLOURS, currentTheme, editorTheme, onForcedColorsChange, onThemeChange } from '../theme'

self.MonacoEnvironment = {
  getWorker: () => new EditorWorker()
}

/** What is said of a suggestion beside the list, for those there is something to say of. */
function documented(item: CompletionItem): monaco.IMarkdownString | undefined {
  const value = describeItem(item)
  return value === undefined ? undefined : { value }
}

/** What F5 runs: `pieces` says where in the script the pieces of `sql` are from, and is absent for the whole script. */
export interface RunText {
  sql: string
  pieces?: PieceLine[]
  /** The whole script it is from. */
  script?: string
  /** Where in the script `sql` is, when it is the one statement the cursor is in. */
  statement?: monaco.IRange
  /**
   * Set, with nothing to run, where nothing is selected because a reload of the script's file let go of what was: see
   * `EditorHandle.replaceText`. The user may not have seen that, and F5 would run all of the script in place of the part
   * they had selected. Said once: F5 again, or any move of the cursor, runs as usual.
   */
  unselected?: true
}

export interface EditorHandle {
  /**
   * The selected text, or the whole script when nothing is selected (as F5 does
   * in SSMS). Several selections, as a column block is, give all of their text. With
   * `statement`, only the statement the cursor is in when nothing is selected.
   */
  getRunText(statement?: boolean): RunText
  /**
   * Told that a run of `text` starts, or an estimate of its plan. Closes the list of suggestions, which would stay open
   * over the script and take the next arrow key and Tab. When only the statement the cursor is in is run, which nothing
   * selected says, that is shown for a moment.
   */
  runStarts(text: RunText): void
  /**
   * Reformats the lines the selections are on, those next to each other as one piece, or the
   * whole script when nothing is selected.
   */
  format(): void
  focus(): void
  /** Does what the Edit or View menu asks for, in the script, which gets the keyboard first. */
  command(id: EditorCommand): void
  /**
   * Puts the cursor at a place in the script, for the user to go on from. `script` is the text the place
   * was in, where that is known: the text may have changed since.
   */
  goTo(place: ScriptPlace, script: string | undefined): void
  /**
   * Underlines where errors are in a tab's text, beside those that are marked already, each until the text there is
   * edited. `script` is the text they were made in. With null, no error is marked any more.
   */
  markErrors(tabId: string, made: { script: string; errors: PlacedError[] } | null): void
  /**
   * A tab's text as it is now, and a mark for `markSaved` to say that this is what was saved. With `toSave`, what is
   * typed from here on is a step of its own for Undo, which then goes back to the text as it was saved.
   */
  snapshot(tabId: string, toSave?: boolean): { text: string; version: number | null }
  /** Where the cursor and the view are in a tab's text, for `showAt`; null for a tab that has never been shown. */
  viewOf(tabId: string): object | null
  /** Has a tab that is about to be opened shown there: `view` is what `viewOf` gave for the text it had. */
  showAt(tabId: string, view: object): void
  /** Says the text `snapshot` returned is now what the tab's file holds. */
  markSaved(tabId: string, version: number | null): void
  /**
   * Says the tab's file holds none of the tab's texts any more, as after a save that left it
   * incomplete or once the file is gone or emptied: the tab has changes until it is saved, also when they are
   * all undone. Gives the version of the text the file held, for `markSaved` should it prove to hold
   * that after all, or null where there is none or the tab has not been shown.
   */
  markUnsaved(tabId: string): number | null
  /**
   * Replaces a tab's text with what its file holds now, as if it had just been
   * opened. Does nothing, and returns false, for a tab with unsaved changes.
   */
  reload(tabId: string, text: string): boolean
  /**
   * Puts a newer text of the tab's file in, as one edit that Undo takes back, and with the cursor
   * and what is in view where they were. The tab has no unsaved changes then, and has them again
   * once it is undone. Does nothing for a tab with unsaved changes, nor for one with text selected
   * that the new text would change, as F5 would then run what the user did not select, unless
   * `force` says that the user chose the file's text over them: then such a selection is let go,
   * to a cursor, and the next F5 runs nothing but says so (`RunText.unselected`).
   * `undone` is told when Undo takes the tab back to before the new text (true), and Redo forward
   * to it again (false).
   */
  replaceText(tabId: string, text: string, force?: boolean, undone?: (back: boolean) => void): Replacement
  /** Keeps every tab's text for the next launch now, without waiting for a pause in typing. */
  flushSaves(): void
}

/**
 * What came of `replaceText`: the text was put in, also where that let go of a selection over what changed
 * ('unselected'), or it was not, as the tab has unsaved changes (or is not one of the editor's), or as text selected in
 * it would change.
 */
export type Replacement = 'replaced' | 'unselected' | 'changed' | 'selected'

/** How a format request went. */
export interface FormatOutcome {
  changed: boolean
  problems: FormatProblem[]
  /** The whole script as it was before it, which the places of the problems are in. */
  script?: string
  /** The query window it was of, which need not be in front any more. */
  tabId?: string
}

interface Props {
  ref: Ref<EditorHandle>
  tabIds: string[]
  /** The name of the active tab as its tab shows it, and whether that has the mark of unsaved changes: a screen reader says both. */
  name: string
  unsaved: boolean
  activeId: string
  /** Reformats SQL, `pieces` being where in the script it is from. The editor applies the result as one undoable edit. */
  formatSql(sql: string, pieces?: PieceLine[]): Promise<FormatResult>
  /** Called once a format request has been applied (or found to need no change). `script` is the text as it was, where a problem has a place in it. */
  onFormatted(outcome: FormatOutcome): void
  /** What the editor suggests names from: the attached databases, the active tab's database, DuckDB's own words. */
  catalog: CatalogDatabase[]
  database: string
  /** The active tab's current schema where that is not main, and its own temporary tables and views. */
  schema?: string
  temporary?: CatalogObject[]
  /** The columns of the files the active tab has read. */
  files?: FileColumns
  vocabulary: Vocabulary
  /** Whether a tab had unsaved changes when the app was last closed. Asked once, when its text is first shown. */
  startsDirty(tabId: string): boolean
  /** Called when a tab starts or stops differing from what was last saved. */
  onDirty(tabId: string, dirty: boolean): void
  /** Called when Tab starts or stops moving the keyboard out of the editor, which Ctrl+Shift+M switches. */
  onTabMovesFocus?(on: boolean): void
  /** Called when an error was to be gone to and none is marked. */
  onNoError?(): void
  /** Runs the script as F5 does, for Execute on the right-click menu and in the command palette. */
  onExecute?(): void
  /** Does another of the app's commands, for those of `paletteCommands`, which the command palette then has as well. */
  onAppCommand?(command: AppCommand): void
}

const SUGGESTION_KINDS: Record<CompletionKind, monaco.languages.CompletionItemKind> = {
  column: monaco.languages.CompletionItemKind.Field,
  table: monaco.languages.CompletionItemKind.Class,
  view: monaco.languages.CompletionItemKind.Interface,
  schema: monaco.languages.CompletionItemKind.Module,
  database: monaco.languages.CompletionItemKind.Struct,
  function: monaco.languages.CompletionItemKind.Function,
  keyword: monaco.languages.CompletionItemKind.Keyword,
  alias: monaco.languages.CompletionItemKind.Variable,
  setting: monaco.languages.CompletionItemKind.Property
}

const SAVE_DELAY_MS = 400

/** How long the statement that is run by itself is marked. */
const RAN_MS = 800

/** What has the keyboard when the editor's text does: one element or the other, by the browser's abilities. */
const TEXT_INPUT = '.native-edit-context, .ime-text-area, .inputarea'

/** Format SQL as a command of the editor's, for a key chord to be bound to. */
const FORMAT_COMMAND = 'queryworkshop.format'

/** Tells what the name at the cursor is, as Monaco's own command does, once the list of suggestions is out of its way. */
const HOVER_COMMAND = 'queryworkshop.showHover'

/**
 * What follows a suggestion that wrote the brackets of a function, or a name whose first quote the user typed, given
 * which of the two characters `(` and `"` that is: what goes in brackets is shown as if they had been typed.
 */
const WRITTEN_COMMAND = 'queryworkshop.suggestionWritten'
const whenTaken = (written: string): monaco.languages.Command | undefined =>
  written === '' ? undefined : { id: WRITTEN_COMMAND, title: '', arguments: [written] }

/** Goes to the database dropdown. */
const DATABASE_COMMAND = 'queryworkshop.goToDatabase'

/** Monaco's own commands for those of the menus. */
const EDITOR_COMMANDS: Record<EditorCommand, string> = {
  find: 'actions.find',
  replace: 'editor.action.startFindReplaceAction',
  goToLine: 'editor.action.gotoLine',
  toggleComment: 'editor.action.commentLine',
  upperCase: 'editor.action.transformToUppercase',
  lowerCase: 'editor.action.transformToLowercase',
  toggleTabFocus: 'editor.action.toggleTabFocusMode'
}

function modelUri(tabId: string): monaco.Uri {
  return monaco.Uri.parse(`inmemory://query/${tabId}.sql`)
}

/** The query window a text is of. */
function tabOf(model: monaco.editor.ITextModel): string {
  return model.uri.path.slice(1, -'.sql'.length)
}

/** What formatting reads of a query window's text. */
type FormatModel = Pick<monaco.editor.ITextModel, 'getLineMaxColumn' | 'getValue' | 'getValueInRange' | 'isDisposed'>

/** Formats SQL, and hears how a format request went. */
interface Formatter {
  formatSql(sql: string, pieces?: PieceLine[]): Promise<FormatResult>
  onFormatted(outcome: FormatOutcome): void
}

const LF = monaco.editor.EndOfLinePreference.LF

/**
 * The text of the selections that have any, in the order they are in the script and each on lines
 * of its own, or the whole script when none has.
 */
export function selectedText(
  model: Pick<monaco.editor.ITextModel, 'getValue' | 'getValueInRange' | 'getEOL'>,
  selections: readonly monaco.IRange[]
): RunText {
  // Every selection, not only the first: a column block, made with Alt and the mouse, or a second selection, made with
  // Ctrl or Cmd held, is highlighted like the rest, and running a part of it would be a surprise.
  const ranges = selections
    .filter((range) => range.startLineNumber !== range.endLineNumber || range.startColumn !== range.endColumn)
    .sort((a, b) => a.startLineNumber - b.startLineNumber || a.startColumn - b.startColumn)
  if (ranges.length === 0) return { sql: model.getValue() }
  let line = 1
  const pieces = ranges.map((range) => {
    const piece = { line, script: range.startLineNumber, ...(range.startColumn > 1 ? { column: range.startColumn } : {}) }
    line += range.endLineNumber - range.startLineNumber + 1
    return piece
  })
  return { sql: ranges.map((range) => model.getValueInRange(range)).join(model.getEOL()), pieces }
}

/**
 * Formats each of `ranges` as one piece, and says how the request went once, for all of them
 * together: said for each piece, the last would hide what happened to the others.
 * `selection` says whether the ranges are selected lines, which must not start or end inside a
 * string or comment.
 */
async function formatPieces(
  model: FormatModel,
  ranges: monaco.IRange[],
  selection: boolean,
  token: { readonly isCancellationRequested: boolean },
  formatter: Formatter
): Promise<monaco.languages.TextEdit[]> {
  const edits: monaco.languages.TextEdit[] = []
  const problems: FormatProblem[] = []
  for (const range of ranges) {
    // Of several pieces, each problem says which lines it is about.
    const where =
      ranges.length === 1
        ? ''
        : range.startLineNumber === range.endLineNumber
          ? `Line ${range.startLineNumber}: `
          : `Lines ${range.startLineNumber} to ${range.endLineNumber}: `
    const original = model.getValueInRange(range, LF)
    if (selection) {
      const before = model.getValueInRange({ startLineNumber: 1, startColumn: 1, endLineNumber: range.startLineNumber, endColumn: 1 }, LF)
      if (scanSql(before).open || scanSql(before + original).open) {
        problems.push({ where, text: 'The selection starts or ends inside a string or comment.' })
        continue
      }
    }
    // A problem names a line, which is to be the script's and not the piece's.
    const result = await formatter.formatSql(original, selection ? [{ line: 1, script: range.startLineNumber }] : undefined)
    // Monaco drops the edits if the text or cursor moved meanwhile; then nothing was formatted.
    if (token.isCancellationRequested || model.isDisposed()) return []
    problems.push(...result.problems.map((problem) => ({ ...problem, where: where + (problem.where ?? '') })))
    if (result.sql !== original) edits.push({ range, text: result.sql })
  }
  const placed = problems.some(({ place }) => place !== undefined)
  formatter.onFormatted({ changed: edits.length > 0, problems, ...(placed ? { script: model.getValue() } : {}) })
  return edits
}

/**
 * Formats the whole lines the selections are on, never a piece of a line. Selections on lines
 * next to each other are one piece, as a column block is, so that a statement written over
 * several lines is formatted as the statement it is and not line by line. Selections apart
 * from each other are formatted each on its own.
 */
export function formatSelections(
  model: FormatModel,
  selections: readonly monaco.IRange[],
  token: { readonly isCancellationRequested: boolean },
  formatter: Formatter
): Promise<monaco.languages.TextEdit[]> {
  const spans = selections
    .map((selection) => ({
      first: selection.startLineNumber,
      // A selection that ends at the start of a line does not include that line.
      last:
        selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber
          ? selection.endLineNumber - 1
          : selection.endLineNumber
    }))
    .sort((a, b) => a.first - b.first)
  const pieces: { first: number; last: number }[] = []
  for (const span of spans) {
    const previous = pieces[pieces.length - 1]
    if (previous && span.first <= previous.last + 1) previous.last = Math.max(previous.last, span.last)
    else pieces.push({ ...span })
  }
  const ranges = pieces.map(({ first, last }) => ({
    startLineNumber: first,
    startColumn: 1,
    endLineNumber: last,
    endColumn: model.getLineMaxColumn(last)
  }))
  return formatPieces(model, ranges, true, token, formatter)
}

/**
 * Which Format does with the selections a window has: formats those that have text in them, as
 * F5 runs them all, or the whole script when none has. A cursor beside them is no selection; but
 * an empty one between them, on lines that are all selected, is a part of a column block drawn
 * over a blank line, which keeps the block one piece.
 */
export function formatTarget<T extends monaco.IRange>(selections: readonly T[]): T[] | 'document' {
  const empty = (selection: T): boolean =>
    selection.startLineNumber === selection.endLineNumber && selection.startColumn === selection.endColumn
  if (selections.every(empty)) return 'document'
  // Runs of selections on lines next to each other, as formatSelections joins them, each with the
  // lines from its first selection that has text to its last.
  const runs: { first: number; last: number; text?: { first: number; last: number } }[] = []
  for (const selection of [...selections].sort((a, b) => a.startLineNumber - b.startLineNumber)) {
    const first = selection.startLineNumber
    const last = selection.endColumn === 1 && selection.endLineNumber > first ? selection.endLineNumber - 1 : selection.endLineNumber
    let run = runs[runs.length - 1]
    if (run && first <= run.last + 1) run.last = Math.max(run.last, last)
    else runs.push((run = { first, last }))
    if (!empty(selection)) run.text = { first: Math.min(run.text?.first ?? first, first), last: Math.max(run.text?.last ?? last, last) }
  }
  const between = (line: number): boolean => runs.some(({ text }) => text !== undefined && text.first < line && line < text.last)
  return selections.filter((selection) => !empty(selection) || between(selection.startLineNumber))
}

/** What makes `text` the model's: the change, in lines ended by a line feed alone, and the line ends it gives the model. */
interface Into {
  change: TextChange | null
  lines: string
  eol: string
}

function changeInto(model: monaco.editor.ITextModel, text: string): Into {
  // Monaco finds the line ends, and evens out a file that mixes them, as it does for a tab that is opened.
  const read = monaco.editor.createModel(text, 'plaintext')
  const lines = read.getValue(LF)
  const eol = read.getLineCount() > 1 ? read.getEOL() : model.getEOL()
  read.dispose()
  return { change: changeBetween(model.getValue(LF), lines), lines, eol }
}

/**
 * Makes the text `changeInto` was given the model's in one step of Undo, by an edit of no more than what differs, so that
 * what is marked and selected elsewhere in it stays. Its line ends become the text's own.
 */
function editInto(model: monaco.editor.ITextModel, { change, lines, eol }: Into): void {
  model.pushStackElement()
  if (eol !== model.getEOL()) {
    // Monaco keeps where an edit was by characters, counted in the line ends of the moment, and Undo and Redo count them
    // in the line ends they find. So the whole text is replaced while its lines end in CRLF, which counts the most,
    // with the line ends changed in the same step: whichever way Undo and Redo go they then reach the end of the text,
    // as Monaco takes a place past it for the end. A step of its own for the line ends would let a save between the
    // two write a mix of the texts.
    const crlf = eol === '\r\n'
    if (crlf) model.pushEOL(monaco.editor.EndOfLineSequence.CRLF)
    model.pushEditOperations(null, [{ range: model.getFullModelRange(), text: lines.replaceAll('\n', model.getEOL()) }], () => null)
    if (!crlf) model.pushEOL(monaco.editor.EndOfLineSequence.LF)
    model.pushStackElement()
    return
  }
  if (!change) return
  const range = new monaco.Range(change.start.line, change.start.column, change.end.line, change.end.column)
  model.pushEditOperations(null, [{ range, text: change.text }], () => null)
  model.pushStackElement()
}

/** Whether a selection that holds text reaches a change, or only touches its edge: what it holds may be another text then. */
function touches(selection: monaco.Selection, { start, end }: TextChange): boolean {
  if (selection.isEmpty()) return false
  const before = selection.getEndPosition().isBefore(new monaco.Position(start.line, start.column))
  const after = new monaco.Position(end.line, end.column).isBefore(selection.getStartPosition())
  return !before && !after
}

/** Where a place in the text before a change is after it, for one outside it; null for one inside it. */
function across(change: TextChange | null, place: monaco.IPosition): monaco.Position | null {
  const at = monaco.Position.lift(place)
  if (!change) return at
  const { start, end, text } = change
  if (at.isBeforeOrEqual(new monaco.Position(start.line, start.column))) return at
  if (at.isBefore(new monaco.Position(end.line, end.column))) return null
  const added = text.split('\n')
  const line = start.line + added.length - 1
  const column = (added.length === 1 ? start.column : 1) + added[added.length - 1].length
  return at.lineNumber === end.line
    ? new monaco.Position(line, column + at.column - end.column)
    : new monaco.Position(at.lineNumber + line - end.line, at.column)
}

/** One Monaco editor showing the active tab; each tab keeps its own model and scroll position. */
export function Editor(props: Props) {
  const { ref, tabIds, activeId, formatSql, onFormatted, catalog, database, schema, temporary, files, vocabulary } = props
  const dirtyRef = useRef({ startsDirty: props.startsDirty, onDirty: props.onDirty })
  dirtyRef.current = { startsDirty: props.startsDirty, onDirty: props.onDirty }
  const tabFocusRef = useRef(props.onTabMovesFocus)
  tabFocusRef.current = props.onTabMovesFocus
  const noErrorRef = useRef(props.onNoError)
  noErrorRef.current = props.onNoError
  const commandRef = useRef({ onExecute: props.onExecute, onAppCommand: props.onAppCommand })
  commandRef.current = { onExecute: props.onExecute, onAppCommand: props.onAppCommand }
  /**
   * Per tab, the version of the text that was last saved. Undoing back to that
   * version makes the tab clean again. -1 for text that was never saved as it is.
   */
  const savedVersions = useRef(new Map<string, number>())
  /** The tabs whose selection a reload let go of, until the cursor moves or F5 has said so: see `RunText.unselected`. */
  const unselected = useRef(new Set<string>())
  /** The texts whose selection a comment command left, or Undo or Redo: see `withCommentMarks`. */
  const commented = useRef(new WeakSet<monaco.editor.ITextModel>())
  const reportDirty = (tabId: string, model: monaco.editor.ITextModel): void =>
    dirtyRef.current.onDirty(tabId, model.getAlternativeVersionId() !== savedVersions.current.get(tabId))
  const completionRef = useRef<CompletionContext>({ catalog, database, schema, temporary, files, vocabulary })
  completionRef.current = { catalog, database, schema, temporary, files, vocabulary }
  const formatRef = useRef({ formatSql, onFormatted })
  formatRef.current = { formatSql, onFormatted }
  const hostRef = useRef<HTMLDivElement>(null)
  const announcedRef = useRef<HTMLSpanElement>(null)
  const nameRef = useRef('')
  nameRef.current = props.name + (props.unsaved ? ', unsaved changes' : '')
  /** Has a screen reader say which query window this is, and the ways out of the editor, as the keyboard comes here. */
  const describe = (): void => {
    const key = window.queryWorkshop.platform === 'darwin' ? 'Control' : 'Ctrl'
    editorRef.current?.updateOptions({
      ariaLabel: `${nameRef.current}. Query text. Press ${key}+Shift+M to make Tab move out of the editor, or F6 to go to the next pane.`
    })
  }
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const viewStates = useRef(new Map<string, monaco.editor.ICodeEditorViewState | null>())
  const shownTab = useRef<string | null>(null)
  const suggestingRef = useRef<ReturnType<typeof suggestionKeys> | null>(null)
  /** The mark on the statement that was just run by itself, and when it goes. */
  const ran = useRef<{ mark: monaco.editor.IEditorDecorationsCollection; timer: number } | null>(null)
  /** Where the last session left the query windows that have not been shown since. */
  const lastPlaces = useRef<Map<string, ScriptView> | null>(null)
  lastPlaces.current ??= loadPlaces()
  /** Where the cursor is in a query window as the editor keeps it, and what is at the top. */
  const viewOf = (state: monaco.editor.ICodeEditorViewState | null | undefined): ScriptView | undefined => {
    const at = state?.cursorState[0]?.position
    return at && { line: at.lineNumber, column: at.column, top: state.viewState.firstPosition.lineNumber }
  }
  /** Keeps for the next launch where each query window is. */
  const keepPlaces = (): void => {
    const places = new Map(lastPlaces.current)
    const shown = shownTab.current
    for (const [tabId, state] of [...viewStates.current, ...(shown ? [[shown, editorRef.current?.saveViewState()] as const] : [])]) {
      const view = viewOf(state)
      if (view) places.set(tabId, view)
    }
    savePlaces(places)
  }
  /** Goes to where the shown query window was left, unless its script is now one that does not go as far. */
  const goToView = (editor: monaco.editor.IStandaloneCodeEditor, view: ScriptView | undefined): void => {
    const model = editor.getModel()!
    const at = viewIn(view, model.getLineCount())
    if (!at) return
    editor.setPosition(model.validatePosition({ lineNumber: at.line, column: at.column }))
    editor.setScrollTop(editor.getTopForLineNumber(at.top), monaco.editor.ScrollType.Immediate)
  }
  const pendingSaves = useRef(new Map<string, number>())
  /** Text that did not fit when it was last to be kept may fit now, as once another window is closed. */
  const keepUnkept = (): void => keepUnkeptSql((tabId) => monaco.editor.getModel(modelUri(tabId))?.getValue())
  const flushSaves = (): void => {
    const saves = pendingSaves.current
    for (const [tabId, timer] of saves) {
      clearTimeout(timer)
      const model = monaco.editor.getModel(modelUri(tabId))
      if (model) saveSql(tabId, model.getValue())
    }
    saves.clear()
    keepUnkept()
    keepPlaces()
  }
  /** A tab's model, made from its kept text on first use. */
  const modelOf = (tabId: string): monaco.editor.ITextModel => {
    const existing = monaco.editor.getModel(modelUri(tabId))
    if (existing) return existing
    const created = monaco.editor.createModel(loadSql(tabId), 'sql', modelUri(tabId))
    unstageSql(tabId)
    savedVersions.current.set(tabId, dirtyRef.current.startsDirty(tabId) ? -1 : created.getAlternativeVersionId())
    created.onDidChangeContent(() => {
      reportDirty(tabId, created)
      const saves = pendingSaves.current
      clearTimeout(saves.get(tabId))
      saves.set(
        tabId,
        window.setTimeout(() => {
          saves.delete(tabId)
          if (created.isDisposed()) return
          saveSql(tabId, created.getValue())
          keepPlaces()
        }, SAVE_DELAY_MS)
      )
    })
    return created
  }
  /** Keeps a tab's text for the next launch now, as what its file holds. */
  const keepAsSaved = (tabId: string, model: monaco.editor.ITextModel): void => {
    savedVersions.current.set(tabId, model.getAlternativeVersionId())
    reportDirty(tabId, model)
    clearTimeout(pendingSaves.current.get(tabId))
    pendingSaves.current.delete(tabId)
    saveSql(tabId, model.getValue())
  }
  const format = (): void => {
    const editor = editorRef.current
    if (!editor) return
    const all = editor.getSelections() ?? []
    const target = formatTarget(all)
    if (target === 'document') {
      void editor.getAction('editor.action.formatDocument')?.run()
      return
    }
    // Monaco's Format Selection would format the line of each empty cursor too, as a piece of its
    // own. Only what is highlighted is formatted, as only that is run: the cursors beside it are let go first.
    if (target.length < all.length) editor.setSelections(target)
    void editor.getAction('editor.action.formatSelection')?.run()
  }

  /** Goes to the next error that is marked in the script, or the one before, round its ends, and shows what it says. */
  const goToError = (editor: monaco.editor.IStandaloneCodeEditor, step: 1 | -1): void => {
    const model = editor.getModel()
    const at = editor.getPosition()
    if (!model || !at) return
    const place = nextErrorMark(model, at, step)
    if (!place) return noErrorRef.current?.()
    editor.setPosition(place)
    editor.revealPositionInCenterIfOutsideViewport(place)
    editor.focus()
    editor.trigger('keyboard', 'editor.action.showHover', { focus: 'noAutoFocus' })
  }

  useImperativeHandle(ref, () => ({
    getRunText(statement = false) {
      const editor = editorRef.current
      const model = editor?.getModel()
      if (!editor || !model) return { sql: '' }
      const selections = editor.getSelections() ?? []
      const chosen = commented.current.has(model)
        ? selections.map((selection) => withCommentMarks(selection, (line) => model.getLineContent(line)))
        : selections
      const run = { ...selectedText(model, chosen), script: model.getValue() }
      const tabId = shownTab.current
      if (tabId !== null && unselected.current.delete(tabId) && !run.pieces) return { sql: '', unselected: true }
      if (!statement || run.pieces) return run
      const span = statementAt(run.script, model.getOffsetAt(editor.getPosition()!))
      if (!span) return run
      const range = monaco.Range.fromPositions(model.getPositionAt(span.start), model.getPositionAt(span.end))
      return { ...selectedText(model, [range]), script: run.script, statement: range }
    },
    runStarts({ statement }) {
      suggestingRef.current?.close()
      if (ran.current) {
        clearTimeout(ran.current.timer)
        ran.current.mark.clear()
        ran.current = null
      }
      if (!statement) return
      const mark = editorRef.current!.createDecorationsCollection([{ range: statement, options: { className: 'ran-statement' } }])
      ran.current = { mark, timer: window.setTimeout(() => mark.clear(), RAN_MS) }
    },
    format,
    focus() {
      editorRef.current?.focus()
    },
    command(id) {
      const editor = editorRef.current
      if (!editor) return
      editor.focus()
      editor.trigger('menu', EDITOR_COMMANDS[id], null)
    },
    goTo(place, script) {
      const editor = editorRef.current
      const model = editor?.getModel()
      if (!editor || !model) return
      const { line, column } = script === undefined ? place : placeNow(place, script, model.getValue())
      const position = model.validatePosition({ lineNumber: line, column })
      // Nothing is selected: F5 would then run the one word the error is at.
      editor.setPosition(position)
      editor.revealPositionInCenterIfOutsideViewport(position)
      editor.focus()
    },
    markErrors(tabId, made) {
      const model = monaco.editor.getModel(modelUri(tabId))
      if (!made) {
        if (model) clearErrorMarks(model)
        return
      }
      if (!tabIds.includes(tabId)) return
      // One that ran without ever being shown has its text now.
      const text = model ?? modelOf(tabId)
      const now = text.getValue()
      addErrorMarks(text, errorMarks(made.errors, made.script, now))
    },
    snapshot(tabId, toSave = false) {
      const model = monaco.editor.getModel(modelUri(tabId))
      if (toSave) model?.pushStackElement()
      // A tab that has not been shown since the app started has its text only where it is saved.
      return model ? { text: model.getValue(), version: model.getAlternativeVersionId() } : { text: loadSql(tabId), version: null }
    },
    viewOf(tabId) {
      if (tabId === shownTab.current) return editorRef.current?.saveViewState() ?? null
      // One not shown since the app started is where the last session left it.
      return viewStates.current.get(tabId) ?? lastPlaces.current?.get(tabId) ?? null
    },
    showAt(tabId, view) {
      if ('cursorState' in view) viewStates.current.set(tabId, view as monaco.editor.ICodeEditorViewState)
      else lastPlaces.current?.set(tabId, view as ScriptView)
    },
    markSaved(tabId, version) {
      const model = monaco.editor.getModel(modelUri(tabId))
      if (!model) return dirtyRef.current.onDirty(tabId, false)
      savedVersions.current.set(tabId, version ?? model.getAlternativeVersionId())
      reportDirty(tabId, model)
    },
    markUnsaved(tabId) {
      // -1 is no version of the text, so no undo can make the tab match it. A tab that has not
      // been shown yet starts that way when it is, being changed.
      const held = monaco.editor.getModel(modelUri(tabId)) ? (savedVersions.current.get(tabId) ?? -1) : -1
      if (held !== -1) savedVersions.current.set(tabId, -1)
      dirtyRef.current.onDirty(tabId, true)
      return held === -1 ? null : held
    },
    reload(tabId, text) {
      const model = monaco.editor.getModel(modelUri(tabId))
      // A tab that has not been shown yet gets the text when it is.
      if (!model) {
        const view = lastPlaces.current?.get(tabId)
        if (view) lastPlaces.current?.set(tabId, viewNow(view, loadSql(tabId), text))
        stageSql(tabId, text)
        return true
      }
      if (model.getAlternativeVersionId() !== savedVersions.current.get(tabId)) return false
      const before = model.getValue()
      if (before !== text) {
        const editor = editorRef.current
        const view = editor?.getModel() === model ? viewOf(editor.saveViewState()) : undefined
        model.setValue(text)
        if (view) goToView(editor!, viewNow(view, before, text))
      }
      keepAsSaved(tabId, model)
      return true
    },
    replaceText(tabId, text, force = false, undone) {
      if (!tabIds.includes(tabId)) return 'changed'
      const model = modelOf(tabId)
      if (!force && model.getAlternativeVersionId() !== savedVersions.current.get(tabId)) return 'changed'
      const editor = editorRef.current
      const shown = editor !== null && editor.getModel() === model
      const kept = shown ? undefined : viewStates.current.get(tabId)
      const selections = shown
        ? (editor.getSelections() ?? [])
        : (kept?.cursorState ?? []).map(({ selectionStart, position }) => monaco.Selection.fromPositions(selectionStart, position))
      const edit = changeInto(model, text)
      const { change } = edit
      if (!force && change && selections.some((selection) => touches(selection, change))) return 'selected'
      const before = model.getValue()
      const was = model.getAlternativeVersionId()
      /** Where a place in the old text is in the new one, by its line where it is in what changed. */
      const now = ({ lineNumber, column }: monaco.IPosition): monaco.Position => {
        const place = placeNow({ line: lineNumber, column }, before, model.getValue())
        return model.validatePosition({ lineNumber: place.line, column: place.column })
      }
      /**
       * Where a selection is in the new text. One that holds text that did not change holds the same text; one that
       * held text that did is let go, as it would hold another, so that F5 does not run what was not selected.
       */
      const moved = (selection: monaco.Selection): monaco.Selection => {
        const start = across(change, selection.getSelectionStart())
        const end = across(change, selection.getPosition())
        if (selection.isEmpty() || !start || !end || (change && touches(selection, change))) {
          const at = end ? model.validatePosition(end) : now(selection.getPosition())
          return monaco.Selection.fromPositions(at, at)
        }
        return monaco.Selection.fromPositions(model.validatePosition(start), model.validatePosition(end))
      }
      if (shown) {
        const top = editor.getVisibleRanges()[0]?.startLineNumber ?? 1
        const inLine = editor.getScrollTop() - editor.getTopForLineNumber(top)
        editInto(model, edit)
        if (selections.length > 0) editor.setSelections(selections.map(moved))
        const line = now({ lineNumber: top, column: 1 }).lineNumber
        editor.setScrollTop(editor.getTopForLineNumber(line) + inLine, monaco.editor.ScrollType.Immediate)
      } else {
        editInto(model, edit)
        if (kept) {
          viewStates.current.set(tabId, {
            ...kept,
            cursorState: selections.map(moved).map((selection) => ({
              inSelectionMode: !selection.isEmpty(),
              selectionStart: selection.getSelectionStart(),
              position: selection.getPosition()
            })),
            viewState: { ...kept.viewState, firstPosition: now(kept.viewState.firstPosition) }
          })
        }
      }
      keepAsSaved(tabId, model)
      // Only once the text and the cursor are in place, as putting them there moves the cursor too.
      const letGo = change !== null && selections.some((selection) => touches(selection, change))
      if (letGo) unselected.current.add(tabId)
      const after = model.getAlternativeVersionId()
      if (undone && after !== was) {
        // Undo of the new text gives the version from before it again, and Redo the one after it. Once the text
        // from before it is typed in, the new one cannot come back.
        let back = false
        const listening = model.onDidChangeContent(({ isUndoing, isRedoing, isEolChange }) => {
          const version = model.getAlternativeVersionId()
          if (back && version === after) {
            back = false
            undone(false)
          } else if (!back && isUndoing && version === was) {
            back = true
            undone(true)
          } else if (back && !isUndoing && !isRedoing && !isEolChange) {
            listening.dispose()
          }
        })
      }
      return letGo ? 'unselected' : 'replaced'
    },
    flushSaves
  }))

  useEffect(() => {
    const mac = window.queryWorkshop.platform === 'darwin'
    for (const theme of ['light', 'dark'] as const) {
      monaco.editor.defineTheme(editorTheme(theme, false), { ...EDITOR_COLOURS[theme], inherit: true })
      monaco.editor.defineTheme(editorTheme(theme, true), { ...CONTRAST_COLOURS[theme], inherit: true })
    }
    // Not by Monaco's own module for SQL, which gives the language its brackets and quotes only once it has loaded them,
    // and so over those said below.
    monaco.languages.register({ id: 'sql', extensions: ['.sql'], aliases: ['SQL'] })
    const editor = monaco.editor.create(hostRef.current!, {
      model: null,
      language: 'sql',
      theme: editorTheme(currentTheme()),
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 13,
      // Ctrl and the wheel, or Cmd on macOS, as they do a plan.
      mouseWheelZoom: true,
      wordWrap: editorView().wordWrap ? 'on' : 'off',
      fontFamily: "Consolas, 'Cascadia Mono', Menlo, 'DejaVu Sans Mono', monospace",
      scrollBeyondLastLine: false,
      renderLineHighlight: 'line',
      // A double-click selects the word it is on. Monaco would otherwise take all there is in the brackets or quotes when
      // it lands beside one, as on the first letter of the first argument of a function.
      doubleClickSelectsBlock: false,
      // Alt and the mouse select a column block, as in SSMS. A second cursor is made with Ctrl+click, or Cmd+click.
      multiCursorModifier: 'ctrlCmd',
      // Suggestions come from the catalog, not from words that happen to be in the script.
      wordBasedSuggestions: 'off',
      // Monaco counts a name in double quotes as a string. In one in single quotes there is nothing to suggest.
      quickSuggestions: { other: true, comments: false, strings: true },
      // Tab takes a suggestion, and Enter starts a new line: a short alias at the end of a line
      // ("FROM orders ord") would otherwise turn into whatever matched it. Only once the user has
      // gone to a suggestion with the arrow keys does Enter take it: see suggestionKeys.
      acceptSuggestionOnEnter: 'off',
      // Down pages through the ways to call a function while they show. After the last it closes them, and goes to the
      // next line again, where it would otherwise start over and never leave them.
      parameterHints: { enabled: true, cycle: false },
      // The app does this itself: see acceptTextDrops.
      dropIntoEditor: { enabled: false },
      // U+2028 and U+2029 are kept as the characters they are, as the file and the engine keep
      // them. Monaco would otherwise offer to remove them all, from string literals too, in a
      // dialog that names the editor's own model and not the file.
      unusualLineTerminators: 'off',
      fixedOverflowWidgets: true
    })
    editorRef.current = editor
    // Monaco has one size for all its editors, which the wheel and the commands of its own change too.
    monaco.editor.EditorZoom.setZoomLevel(editorView().textZoom)
    const viewing: monaco.IDisposable[] = [
      monaco.editor.EditorZoom.onDidChangeZoomLevel((textZoom) => setEditorView({ textZoom })),
      {
        dispose: onEditorView(({ wordWrap, textZoom }) => {
          editor.updateOptions({ wordWrap: wordWrap ? 'on' : 'off' })
          monaco.editor.EditorZoom.setZoomLevel(textZoom)
        })
      },
      {
        // By itself Monaco does not know of a screen reader, and has no text for one. 'auto' and not 'off' without one:
        // that has it say that the editor cannot be used with a screen reader.
        dispose: window.queryWorkshop.onScreenReader((on) => editor.updateOptions({ accessibilitySupport: on ? 'on' : 'auto' }))
      },
      // The mark of unsaved changes comes and goes as one types, and would be said in the middle of that.
      editor.onDidBlurEditorText(describe)
    ]
    // Said in the status bar once the editor is drawn, and not for each key of several: typing must not wait for it.
    let saying = 0
    const sayPlace = (): void => {
      saying = 0
      const model = editor.getModel()
      const at = editor.getPosition()
      if (!model || !at) return setCursorPlace(null)
      const selected = (editor.getSelections() ?? []).reduce((sum, range) => sum + model.getValueLengthInRange(range, LF), 0)
      setCursorPlace({ line: at.lineNumber, column: at.column, selected })
    }
    const placeMoved = (): void => void (saying ||= requestAnimationFrame(sayPlace))
    viewing.push(editor.onDidChangeCursorSelection(placeMoved), editor.onDidChangeModel(placeMoved), {
      dispose() {
        cancelAnimationFrame(saying)
        setCursorPlace(null)
      }
    })
    // The user has seen where the cursor is once they move it, or anything else does but the text it is in.
    editor.onDidChangeCursorSelection(({ source }) => {
      const tabId = shownTab.current
      if (tabId !== null && source !== 'modelChange' && source !== 'restoreState') unselected.current.delete(tabId)
    })
    // Kept while another window is shown: only the user's own selection, or another edit, ends it.
    editor.onDidChangeCursorSelection(({ source, reason }) => {
      const model = editor.getModel()
      if (!model) return
      const { Undo, Redo } = monaco.editor.CursorChangeReason
      if (leftByComment(source) || reason === Undo || reason === Redo) commented.current.add(model)
      else if (source !== 'modelChange' && source !== 'restoreState') commented.current.delete(model)
    })
    // Nothing in the editor shows that Tab now leaves it, so the window is told and can say so.
    editor.onDidChangeConfiguration((event) => {
      const option = monaco.editor.EditorOption.tabFocusMode
      if (event.hasChanged(option)) tabFocusRef.current?.(editor.getOption(option))
    })

    // Formatting goes through Monaco's own commands, Format Document and
    // Format Selection, so that it is undone in one step.
    const formatterOf = (model: monaco.editor.ITextModel): Formatter => ({
      formatSql: (sql, pieces) => formatRef.current.formatSql(sql, pieces),
      onFormatted: (outcome) => formatRef.current.onFormatted({ ...outcome, tabId: tabOf(model) })
    })
    // What the list that is open was made of, and where the word it is for starts, for whether Enter takes from it.
    let offered: { completion: Completion; model: monaco.editor.ITextModel; from: number } | null = null
    const suggesting = suggestionKeys(editor, mac, () => {
      const model = editor.getModel()
      const position = editor.getPosition()
      if (!offered || offered.model !== model || !model || !position) return false
      const typed = model.getValueInRange(monaco.Range.fromPositions(model.getPositionAt(offered.from), position))
      return enterTakes(offered.completion, typed)
    })
    suggestingRef.current = suggesting
    const completion = monaco.languages.registerCompletionItemProvider('sql', {
      triggerCharacters: ['.', '"'],
      provideCompletionItems(model, position, { triggerCharacter }) {
        // Only the window being typed in has a current database to go by.
        if (model !== editor.getModel()) return { suggestions: [] }
        const text = model.getValue()
        const offset = model.getOffsetAt(position)
        const result = complete(text, offset, completionRef.current)
        // The second quote ends a name, which is no reason for a list.
        if (triggerCharacter === '"' && !result.quoted) return { suggestions: [] }
        // Monaco ranks a match in the same letter case above one in another, ahead
        // of the order asked for here. Matching in the case being typed keeps
        // "Name" the column above "nan" the function when "na" is typed.
        const typed = text.slice(result.from, offset)
        const lower = typed === typed.toLowerCase()
        const items = suggesting.asked() ? result.items : offeredUnasked(result, typed)
        offered = { completion: { ...result, items }, model, from: result.from }
        const giving = givingWay(items)
        const range = monaco.Range.fromPositions(model.getPositionAt(result.from), model.getPositionAt(result.to))
        return {
          incomplete: result.startsOnly,
          suggestions: items.map((item) => ({
            label: item.label,
            kind: SUGGESTION_KINDS[item.kind],
            insertText: item.insertText,
            insertTextRules: item.snippet ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
            detail: item.detail,
            documentation: documented(item),
            command: whenTaken((result.quoted ? '"' : '') + (item.snippet ? '(' : '')),
            filterText: lower ? filterText(item, typed, giving).toLowerCase() : filterText(item, typed, giving).toUpperCase(),
            // What fits the place best first: see `RANK`.
            sortText: sortText(item, typed),
            range
          }))
        }
      }
    })
    const shifted = monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift
    const brackets = typedBrackets(editor)
    const formatters: monaco.IDisposable[] = [
      suggesting,
      brackets,
      monaco.editor.registerCommand(WRITTEN_COMMAND, (_accessor, written: string) => {
        brackets.wrote(written)
        if (written.endsWith('(')) editor.trigger('keyboard', 'editor.action.triggerParameterHints', null)
      }),
      completion,
      ...registerSqlHelp(editor, () => completionRef.current),
      // In place of the SQL Monaco comes with, which knows the words of SQL Server.
      monaco.languages.setMonarchTokensProvider('sql', duckdbLanguage),
      monaco.languages.setLanguageConfiguration('sql', duckdbConfiguration),
      monaco.languages.registerDocumentFormattingEditProvider('sql', {
        displayName: 'DuckDB',
        provideDocumentFormattingEdits: (model, _options, token) =>
          formatPieces(model, [model.getFullModelRange()], false, token, formatterOf(model))
      }),
      monaco.languages.registerDocumentRangeFormattingEditProvider('sql', {
        displayName: 'DuckDB',
        provideDocumentRangeFormattingEdits: (model, range, _options, token) => formatSelections(model, [range], token, formatterOf(model)),
        // All the selections in one request, as a column block has one on each line. Given one at
        // a time, Monaco would have each line formatted as if it were a statement of its own.
        provideDocumentRangesFormattingEdits: (model, ranges, _options, token) => formatSelections(model, ranges, token, formatterOf(model))
      }),
      // Visual Studio's Format Document chord, next to Shift+Alt+F. Like that one it
      // formats the selection when there is one, which Monaco's Format Document would not.
      monaco.editor.registerCommand(FORMAT_COMMAND, format),
      monaco.editor.addKeybindingRule({
        keybinding: monaco.KeyMod.chord(
          monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK,
          monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyD
        ),
        command: FORMAT_COMMAND,
        when: 'editorTextFocus'
      }),
      ...takenKeys(mac).map(([key, command]) => monaco.editor.addKeybindingRule({ keybinding: keyNumber(key, mac), command: `-${command}` })),
      // Enter does the same, but only in the box of Find. Of several keys Monaco shows the last.
      monaco.editor.addKeybindingRules([
        { keybinding: keyNumber(mac ? 'Cmd+G' : 'F3', mac), command: 'editor.action.nextMatchFindAction', when: 'editorFocus' },
        { keybinding: keyNumber(mac ? 'Cmd+Shift+G' : 'Shift+F3', mac), command: 'editor.action.previousMatchFindAction', when: 'editorFocus' }
      ]),
      // As in SSMS. Monaco has no keys for these, and has Ctrl+Shift+L for selecting every place a word is at.
      monaco.editor.addKeybindingRules([
        { keybinding: shifted | monaco.KeyCode.KeyU, command: EDITOR_COMMANDS.upperCase, when: 'editorTextFocus' },
        { keybinding: shifted | monaco.KeyCode.KeyL, command: EDITOR_COMMANDS.lowerCase, when: 'editorTextFocus' }
      ]),
      // What the name at the cursor is, in place of the list of suggestions and not on top of it.
      monaco.editor.registerCommand(HOVER_COMMAND, () => {
        suggesting.close()
        editor.trigger('keyboard', 'editor.action.showHover', null)
      }),
      monaco.editor.addKeybindingRule({
        keybinding: monaco.KeyMod.chord(
          monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK,
          monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyI
        ),
        command: HOVER_COMMAND,
        when: 'editorTextFocus && suggestWidgetVisible'
      })
    ]
    // Monaco's key for letting Tab leave the editor is Ctrl+M on Windows and Linux, which
    // here is Include Actual Execution Plan. It gets the key Monaco gives it on macOS,
    // Ctrl+Shift+M, so the keyboard alone can still reach the rest of the window.
    if (!mac) {
      formatters.push(
        // Here and not by the page, which would take the second key of Ctrl+K Ctrl+U. Monaco undoes a move of the cursor
        // with this one, which F1 still has.
        monaco.editor.registerCommand(DATABASE_COMMAND, () => commandRef.current.onAppCommand?.('chooseDatabase')),
        monaco.editor.addKeybindingRules([
          { keybinding: monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyU, command: '-cursorUndo' },
          { keybinding: monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyU, command: DATABASE_COMMAND }
        ]),
        monaco.editor.addKeybindingRule({
          keybinding: monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyM,
          command: 'editor.action.toggleTabFocusMode'
        })
      )
    }

    // Execute in the command palette among the app's other commands, and at the top of the right-click menu by the name
    // it has there, with Execute Statement under it. The keys are the page's, which runs what they are pressed for before
    // the editor hears of it: said here, each is shown beside both. Both are the one action, as Monaco shows a key
    // beside one action only. In the boxes of Find and Replace the keys are for those.
    const addRun = (name: string, label: string, keybinding: number, contextMenuOrder: number, run: () => void, contextMenuGroupId = 'navigation'): void => {
      const keybindingContext = keybinding === monaco.KeyCode.F5 ? undefined : 'editorTextFocus'
      formatters.push(editor.addAction({ id: name, label: `Query Workshop: ${label}`, keybindings: [keybinding], keybindingContext, run }))
      // The menu's item, under the id Monaco gave the action, whose key it then shows. An action of Monaco's as a
      // whole, which its command palette does not have, or Execute would be there twice.
      const id = editor.getAction(name)?.id
      if (id !== undefined) {
        formatters.push(monaco.editor.addEditorAction({ id, label, contextMenuGroupId, contextMenuOrder, run }))
      }
    }
    if (commandRef.current.onExecute) {
      addRun('queryworkshop.execute', 'Execute', monaco.KeyCode.F5, 0, () => commandRef.current.onExecute?.())
    }
    if (commandRef.current.onAppCommand) {
      const key = monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter
      addRun('queryworkshop.executeStatement', 'Execute Statement', key, 0.1, () => commandRef.current.onAppCommand?.('executeStatement'))
      const inScript = (run: () => void) => (): void => {
        editor.focus()
        run()
      }
      const actions: Record<PaletteAction, () => void> = {
        undo: inScript(() => editor.trigger('menu', 'undo', null)),
        redo: inScript(() => editor.trigger('menu', 'redo', null)),
        selectAll: inScript(() => editor.setSelection(editor.getModel()!.getFullModelRange())),
        documentation: () => window.queryWorkshop.openHelp('documentation'),
        comingFromSqlServer: () => window.queryWorkshop.openHelp('comingFromSqlServer'),
        reportProblem: () => window.queryWorkshop.openHelp('reportProblem'),
        logFolder: () => window.queryWorkshop.openHelp('logFolder'),
        downloads: () => window.queryWorkshop.openHelp('downloads'),
        toggleDarkMode: () => window.queryWorkshop.setTheme(currentTheme() === 'dark' ? 'light' : 'dark'),
        zoomIn: () => window.queryWorkshop.zoomWindow('in'),
        zoomOut: () => window.queryWorkshop.zoomWindow('out'),
        resetZoom: () => window.queryWorkshop.zoomWindow('reset'),
        nextError: () => goToError(editor, 1),
        previousError: () => goToError(editor, -1)
      }
      const isAction = (command: string): command is PaletteAction => command in actions
      for (const { command, label, key: shown } of paletteCommands(window.queryWorkshop.platform)) {
        formatters.push(
          editor.addAction({
            id: `queryworkshop.${command}`,
            label: `Query Workshop: ${label}`,
            ...(shown ? { keybindings: [keyNumber(shown, mac)], keybindingContext: ONLY_SHOWN } : {}),
            run: () => (isAction(command) ? actions[command]() : commandRef.current.onAppCommand?.(command))
          })
        )
      }
      for (const [command, label, keybinding] of [
        ['nextError', 'Go to Next Error', monaco.KeyCode.F8],
        ['previousError', 'Go to Previous Error', monaco.KeyMod.Shift | monaco.KeyCode.F8]
      ] as const) {
        const id = `queryworkshop.${command}`
        formatters.push(editor.addAction({ id, label, keybindings: [keybinding], keybindingContext: 'editorFocus', run: actions[command] }))
      }
    }
    addRun('queryworkshop.formatSql', 'Format SQL', keyNumber('Shift+Alt+F', mac), 1.3, format, '1_modification')
    tidyCommands(editor)

    // Edit > Select All: the browser's own does not reach the editor's text. Only when the text has
    // the keyboard, and not a box of the editor's such as Find's, whose own text it is for then.
    const onSelectAll = (event: Event): void => {
      const model = editor.getModel()
      if (!model || !(event.target as Element).matches(TEXT_INPUT)) return
      event.preventDefault()
      editor.setSelection(model.getFullModelRange())
    }
    // Edit > Undo, Redo and Delete, for the same text: Monaco hears of these only by their keys.
    const onEdit = (event: Event): void => {
      if (!editor.getModel() || !(event.target as Element).matches(TEXT_INPUT)) return
      event.preventDefault()
      const command = (event as CustomEvent<EditCommand>).detail
      if (command !== 'delete') {
        editor.trigger('menu', command, null)
        return
      }
      const selected = (editor.getSelections() ?? []).filter((selection) => !selection.isEmpty())
      if (selected.length === 0) return
      editor.pushUndoStop()
      editor.executeEdits('menu', selected.map((range) => ({ range, text: '' })))
      editor.pushUndoStop()
      // As the Delete key does: where a long selection began may be out of view.
      editor.revealPosition(editor.getPosition()!)
    }
    const host = hostRef.current!
    host.addEventListener(SELECT_ALL_EVENT, onSelectAll)
    host.addEventListener(EDIT_EVENT, onEdit)
    const stopDrops = acceptTextDrops(editor, host, TEXT_INPUT)

    window.addEventListener('beforeunload', flushSaves)
    // Monaco has one theme for all its editors, so it is set as a whole when the window's changes,
    // or when a contrast theme is turned on or off.
    const stopTheme = onThemeChange((theme) => monaco.editor.setTheme(editorTheme(theme)))
    const stopForced = onForcedColorsChange(() => monaco.editor.setTheme(editorTheme(currentTheme())))

    return () => {
      stopTheme()
      stopForced()
      stopDrops()
      host.removeEventListener(SELECT_ALL_EVENT, onSelectAll)
      host.removeEventListener(EDIT_EVENT, onEdit)
      window.removeEventListener('beforeunload', flushSaves)
      flushSaves()
      clearTimeout(ran.current?.timer)
      suggestingRef.current = null
      for (const formatter of [...formatters, ...viewing]) formatter.dispose()
      editor.dispose()
      editorRef.current = null
      shownTab.current = null
      for (const model of monaco.editor.getModels()) model.dispose()
    }
  }, [])

  // Show the active tab's model, creating it from saved text on first use.
  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    if (shownTab.current) viewStates.current.set(shownTab.current, editor.saveViewState())
    // With the keyboard in the text before and after, as with Ctrl+Tab, nothing is read out by itself.
    announcedRef.current!.textContent = shownTab.current && editor.hasTextFocus() ? nameRef.current : ''
    describe()

    editor.setModel(modelOf(activeId))
    const viewState = viewStates.current.get(activeId)
    if (viewState) editor.restoreViewState(viewState)
    else goToView(editor, lastPlaces.current?.get(activeId))
    lastPlaces.current?.delete(activeId)
    shownTab.current = activeId
    keepPlaces()
    editor.focus()
  }, [activeId])

  // Renamed, or saved under a name.
  useEffect(describe, [props.name])

  // Dispose the models of closed tabs.
  useEffect(() => {
    const open = new Set(tabIds.map((id) => modelUri(id).toString()))
    for (const model of monaco.editor.getModels()) {
      if (!open.has(model.uri.toString())) model.dispose()
    }
    for (const tabId of [...viewStates.current.keys()]) {
      if (!tabIds.includes(tabId)) viewStates.current.delete(tabId)
    }
    for (const tabId of [...lastPlaces.current!.keys()]) {
      if (!tabIds.includes(tabId)) lastPlaces.current!.delete(tabId)
    }
    for (const tabId of [...savedVersions.current.keys()]) {
      if (!tabIds.includes(tabId)) savedVersions.current.delete(tabId)
    }
    for (const [tabId, timer] of pendingSaves.current) {
      if (!tabIds.includes(tabId)) {
        clearTimeout(timer)
        pendingSaves.current.delete(tabId)
      }
    }
    // The text of a closed window is no longer kept, which may leave room for another's.
    keepUnkept()
  }, [tabIds])

  // Monaco gives its colours to elements of this class of its own. Its right-click menu is put here, beside
  // the editor and not in it (`fixedOverflowWidgets`), and without them has no background and black text.
  return (
    <>
      <div className="editor-host monaco-component" ref={hostRef} />
      <span className="editor-announced" role="status" ref={announcedRef} />
    </>
  )
}
