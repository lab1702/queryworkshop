import { useEffect, useImperativeHandle, useRef } from 'react'
import type { Ref } from 'react'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import 'monaco-editor/features/register.all.js'
import 'monaco-editor/languages/definitions/sql/register.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import { complete } from '../../../shared/completion'
import type { CompletionKind } from '../../../shared/completion'
import type { CatalogDatabase, FormatResult, PieceLine, ScriptPlace, Vocabulary } from '../../../shared/protocol'
import { scanSql } from '../../../shared/tokens'
import { EDIT_EVENT, SELECT_ALL_EVENT } from '../keys'
import type { EditCommand } from '../keys'
import { placeNow } from '../places'
import { keepUnkeptSql, loadSql, saveSql, stageSql, unstageSql } from '../state'
import { currentTheme, editorTheme, onForcedColorsChange, onThemeChange } from '../theme'

self.MonacoEnvironment = {
  getWorker: () => new EditorWorker()
}

/** What F5 runs: `pieces` says where in the script the pieces of `sql` are from, and is absent for the whole script. */
export interface RunText {
  sql: string
  pieces?: PieceLine[]
  /** The whole script it is from. */
  script?: string
}

export interface EditorHandle {
  /**
   * The selected text, or the whole script when nothing is selected (as F5 does
   * in SSMS). Several selections, as a column block is, give all of their text.
   */
  getRunText(): RunText
  /**
   * Reformats the lines the selections are on, those next to each other as one piece, or the
   * whole script when nothing is selected.
   */
  format(): void
  focus(): void
  /**
   * Puts the cursor at a place in the script, for the user to go on from. `script` is the text the place
   * was in, where that is known: the text may have changed since.
   */
  goTo(place: ScriptPlace, script: string | undefined): void
  /** A tab's text as it is now, and a mark for `markSaved` to say that this is what was saved. */
  snapshot(tabId: string): { text: string; version: number | null }
  /** Says the text `snapshot` returned is now what the tab's file holds. */
  markSaved(tabId: string, version: number | null): void
  /**
   * Says the tab's file holds none of the tab's texts any more, as after a save that left it
   * incomplete: the tab has changes until it is saved, also when they are all undone.
   */
  markUnsaved(tabId: string): void
  /**
   * Replaces a tab's text with what its file holds now, as if it had just been
   * opened. Does nothing, and returns false, for a tab with unsaved changes.
   */
  reload(tabId: string, text: string): boolean
  /** Keeps every tab's text for the next launch now, without waiting for a pause in typing. */
  flushSaves(): void
}

interface Props {
  ref: Ref<EditorHandle>
  tabIds: string[]
  activeId: string
  /** Reformats SQL, `pieces` being where in the script it is from. The editor applies the result as one undoable edit. */
  formatSql(sql: string, pieces?: PieceLine[]): Promise<FormatResult>
  /** Called once a format request has been applied (or found to need no change). */
  onFormatted(outcome: { changed: boolean; problems: string[] }): void
  /** What the editor suggests names from: the attached databases, the active tab's database, DuckDB's own words. */
  catalog: CatalogDatabase[]
  database: string
  vocabulary: Vocabulary
  /** Whether a tab had unsaved changes when the app was last closed. Asked once, when its text is first shown. */
  startsDirty(tabId: string): boolean
  /** Called when a tab starts or stops differing from what was last saved. */
  onDirty(tabId: string, dirty: boolean): void
  /** Called when Tab starts or stops moving the keyboard out of the editor, which Ctrl+Shift+M switches. */
  onTabMovesFocus?(on: boolean): void
}

const SUGGESTION_KINDS: Record<CompletionKind, monaco.languages.CompletionItemKind> = {
  column: monaco.languages.CompletionItemKind.Field,
  table: monaco.languages.CompletionItemKind.Class,
  view: monaco.languages.CompletionItemKind.Interface,
  schema: monaco.languages.CompletionItemKind.Module,
  database: monaco.languages.CompletionItemKind.Struct,
  function: monaco.languages.CompletionItemKind.Function,
  keyword: monaco.languages.CompletionItemKind.Keyword,
  alias: monaco.languages.CompletionItemKind.Variable
}

const SAVE_DELAY_MS = 400

/** What has the keyboard when the editor's text does: one element or the other, by the browser's abilities. */
const TEXT_INPUT = '.native-edit-context, .ime-text-area, .inputarea'

/** Format SQL as a command of the editor's, for a key chord to be bound to. */
const FORMAT_COMMAND = 'queryworkshop.format'

function modelUri(tabId: string): monaco.Uri {
  return monaco.Uri.parse(`inmemory://query/${tabId}.sql`)
}

/** What formatting reads of a query window's text. */
type FormatModel = Pick<monaco.editor.ITextModel, 'getLineMaxColumn' | 'getValueInRange' | 'isDisposed'>

/** Formats SQL, and hears how a format request went. */
interface Formatter {
  formatSql(sql: string, pieces?: PieceLine[]): Promise<FormatResult>
  onFormatted(outcome: { changed: boolean; problems: string[] }): void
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
  // Every selection, not only the first: a column block or a second selection made with
  // Alt+click is highlighted like the rest, and running a part of it would be a surprise.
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
  const problems: string[] = []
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
        problems.push(`${where}The selection starts or ends inside a string or comment.`)
        continue
      }
    }
    // A problem names a line, which is to be the script's and not the piece's.
    const result = await formatter.formatSql(original, selection ? [{ line: 1, script: range.startLineNumber }] : undefined)
    // Monaco drops the edits if the text or cursor moved meanwhile; then nothing was formatted.
    if (token.isCancellationRequested || model.isDisposed()) return []
    problems.push(...result.problems.map((problem) => `${where}${problem}`))
    if (result.sql !== original) edits.push({ range, text: result.sql })
  }
  formatter.onFormatted({ changed: edits.length > 0, problems })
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

/** One Monaco editor showing the active tab; each tab keeps its own model and scroll position. */
export function Editor(props: Props) {
  const { ref, tabIds, activeId, formatSql, onFormatted, catalog, database, vocabulary } = props
  const dirtyRef = useRef({ startsDirty: props.startsDirty, onDirty: props.onDirty })
  dirtyRef.current = { startsDirty: props.startsDirty, onDirty: props.onDirty }
  const tabFocusRef = useRef(props.onTabMovesFocus)
  tabFocusRef.current = props.onTabMovesFocus
  /**
   * Per tab, the version of the text that was last saved. Undoing back to that
   * version makes the tab clean again. -1 for text that was never saved as it is.
   */
  const savedVersions = useRef(new Map<string, number>())
  const reportDirty = (tabId: string, model: monaco.editor.ITextModel): void =>
    dirtyRef.current.onDirty(tabId, model.getAlternativeVersionId() !== savedVersions.current.get(tabId))
  const completionRef = useRef({ catalog, database, vocabulary })
  completionRef.current = { catalog, database, vocabulary }
  const formatRef = useRef({ formatSql, onFormatted })
  formatRef.current = { formatSql, onFormatted }
  const hostRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const viewStates = useRef(new Map<string, monaco.editor.ICodeEditorViewState | null>())
  const shownTab = useRef<string | null>(null)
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

  useImperativeHandle(ref, () => ({
    getRunText() {
      const editor = editorRef.current
      const model = editor?.getModel()
      return editor && model ? { ...selectedText(model, editor.getSelections() ?? []), script: model.getValue() } : { sql: '' }
    },
    format,
    focus() {
      editorRef.current?.focus()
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
    snapshot(tabId) {
      const model = monaco.editor.getModel(modelUri(tabId))
      // A tab that has not been shown since the app started has its text only where it is saved.
      return model ? { text: model.getValue(), version: model.getAlternativeVersionId() } : { text: loadSql(tabId), version: null }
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
      if (monaco.editor.getModel(modelUri(tabId))) savedVersions.current.set(tabId, -1)
      dirtyRef.current.onDirty(tabId, true)
    },
    reload(tabId, text) {
      const model = monaco.editor.getModel(modelUri(tabId))
      // A tab that has not been shown yet gets the text when it is.
      if (!model) {
        stageSql(tabId, text)
        return true
      }
      if (model.getAlternativeVersionId() !== savedVersions.current.get(tabId)) return false
      if (model.getValue() !== text) model.setValue(text)
      savedVersions.current.set(tabId, model.getAlternativeVersionId())
      reportDirty(tabId, model)
      clearTimeout(pendingSaves.current.get(tabId))
      pendingSaves.current.delete(tabId)
      saveSql(tabId, text)
      return true
    },
    flushSaves
  }))

  useEffect(() => {
    const editor = monaco.editor.create(hostRef.current!, {
      model: null,
      language: 'sql',
      theme: editorTheme(currentTheme()),
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 13,
      fontFamily: "Consolas, 'Cascadia Mono', Menlo, 'DejaVu Sans Mono', monospace",
      scrollBeyondLastLine: false,
      renderLineHighlight: 'line',
      // Suggestions come from the catalog, not from words that happen to be in the script.
      wordBasedSuggestions: 'off',
      // Enter always starts a new line; Tab takes a suggestion. A short alias at the
      // end of a line ("FROM orders o") would otherwise turn into whatever matched it.
      acceptSuggestionOnEnter: 'off',
      // U+2028 and U+2029 are kept as the characters they are, as the file and the engine keep
      // them. Monaco would otherwise offer to remove them all, from string literals too, in a
      // dialog that names the editor's own model and not the file.
      unusualLineTerminators: 'off',
      fixedOverflowWidgets: true
    })
    editorRef.current = editor
    // Nothing in the editor shows that Tab now leaves it, so the window is told and can say so.
    editor.onDidChangeConfiguration((event) => {
      const option = monaco.editor.EditorOption.tabFocusMode
      if (event.hasChanged(option)) tabFocusRef.current?.(editor.getOption(option))
    })

    // Formatting goes through Monaco's own commands, so Format Document and
    // Format Selection work from the context menu and undo in one step.
    const formatter: Formatter = {
      formatSql: (sql, pieces) => formatRef.current.formatSql(sql, pieces),
      onFormatted: (outcome) => formatRef.current.onFormatted(outcome)
    }
    const completion = monaco.languages.registerCompletionItemProvider('sql', {
      triggerCharacters: ['.'],
      provideCompletionItems(model, position) {
        // Only the window being typed in has a current database to go by.
        if (model !== editor.getModel()) return { suggestions: [] }
        const text = model.getValue()
        const offset = model.getOffsetAt(position)
        const result = complete(text, offset, completionRef.current)
        // Monaco ranks a match in the same letter case above one in another, ahead
        // of the order asked for here. Matching in the case being typed keeps
        // "Name" the column above "nan" the function when "na" is typed.
        const typed = text.slice(result.from, offset)
        const lower = typed === typed.toLowerCase()
        const range = monaco.Range.fromPositions(model.getPositionAt(result.from), model.getPositionAt(result.to))
        return {
          suggestions: result.items.map((item) => ({
            label: item.label,
            kind: SUGGESTION_KINDS[item.kind],
            insertText: item.insertText,
            insertTextRules: item.snippet ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
            detail: item.detail,
            filterText: lower ? item.label.toLowerCase() : item.label.toUpperCase(),
            // What fits the place best first: see `RANK`.
            sortText: `${item.rank}${item.label.toLowerCase()}`,
            range
          }))
        }
      }
    })
    const formatters = [
      completion,
      monaco.languages.registerDocumentFormattingEditProvider('sql', {
        displayName: 'DuckDB',
        provideDocumentFormattingEdits: (model, _options, token) =>
          formatPieces(model, [model.getFullModelRange()], false, token, formatter)
      }),
      monaco.languages.registerDocumentRangeFormattingEditProvider('sql', {
        displayName: 'DuckDB',
        provideDocumentRangeFormattingEdits: (model, range, _options, token) => formatSelections(model, [range], token, formatter),
        // All the selections in one request, as a column block has one on each line. Given one at
        // a time, Monaco would have each line formatted as if it were a statement of its own.
        provideDocumentRangesFormattingEdits: (model, ranges, _options, token) => formatSelections(model, ranges, token, formatter)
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
      })
    ]
    // Monaco's key for letting Tab leave the editor is Ctrl+M on Windows and Linux, which
    // here is Include Actual Execution Plan. It gets the key Monaco gives it on macOS,
    // Ctrl+Shift+M, so the keyboard alone can still reach the rest of the window.
    if (window.queryWorkshop.platform !== 'darwin') {
      formatters.push(
        monaco.editor.addKeybindingRule({
          keybinding: monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyM,
          command: 'editor.action.toggleTabFocusMode'
        })
      )
    }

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

    window.addEventListener('beforeunload', flushSaves)
    // Monaco has one theme for all its editors, so it is set as a whole when the window's changes,
    // or when a contrast theme is turned on or off.
    const stopTheme = onThemeChange((theme) => monaco.editor.setTheme(editorTheme(theme)))
    const stopForced = onForcedColorsChange(() => monaco.editor.setTheme(editorTheme(currentTheme())))

    return () => {
      stopTheme()
      stopForced()
      host.removeEventListener(SELECT_ALL_EVENT, onSelectAll)
      host.removeEventListener(EDIT_EVENT, onEdit)
      window.removeEventListener('beforeunload', flushSaves)
      flushSaves()
      for (const formatter of formatters) formatter.dispose()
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

    let model = monaco.editor.getModel(modelUri(activeId))
    if (!model) {
      model = monaco.editor.createModel(loadSql(activeId), 'sql', modelUri(activeId))
      unstageSql(activeId)
      const created = model
      savedVersions.current.set(activeId, dirtyRef.current.startsDirty(activeId) ? -1 : created.getAlternativeVersionId())
      created.onDidChangeContent(() => {
        reportDirty(activeId, created)
        const saves = pendingSaves.current
        clearTimeout(saves.get(activeId))
        saves.set(
          activeId,
          window.setTimeout(() => {
            saves.delete(activeId)
            if (!created.isDisposed()) saveSql(activeId, created.getValue())
          }, SAVE_DELAY_MS)
        )
      })
    }
    editor.setModel(model)
    const viewState = viewStates.current.get(activeId)
    if (viewState) editor.restoreViewState(viewState)
    shownTab.current = activeId
    editor.focus()
  }, [activeId])

  // Dispose the models of closed tabs.
  useEffect(() => {
    const open = new Set(tabIds.map((id) => modelUri(id).toString()))
    for (const model of monaco.editor.getModels()) {
      if (!open.has(model.uri.toString())) model.dispose()
    }
    for (const tabId of [...viewStates.current.keys()]) {
      if (!tabIds.includes(tabId)) viewStates.current.delete(tabId)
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
  return <div className="editor-host monaco-component" ref={hostRef} />
}
