import { useEffect, useImperativeHandle, useRef } from 'react'
import type { Ref } from 'react'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import 'monaco-editor/features/register.all.js'
import 'monaco-editor/languages/definitions/sql/register.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import { complete } from '../../../shared/completion'
import type { CompletionKind } from '../../../shared/completion'
import type { CatalogDatabase, FormatResult, Vocabulary } from '../../../shared/protocol'
import { scanSql } from '../../../shared/tokens'
import { loadSql, saveSql } from '../state'

self.MonacoEnvironment = {
  getWorker: () => new EditorWorker()
}

export interface EditorHandle {
  /** The selected text, or the whole script when nothing is selected (as F5 does in SSMS). */
  getRunText(): string
  /** Reformats the selection, or the whole script when nothing is selected. */
  format(): void
  focus(): void
}

interface Props {
  ref: Ref<EditorHandle>
  tabIds: string[]
  activeId: string
  /** Reformats SQL. The editor applies the result as one undoable edit. */
  formatSql(sql: string): Promise<FormatResult>
  /** Called once a format request has been applied (or found to need no change). */
  onFormatted(outcome: { changed: boolean; problems: string[] }): void
  /** What the editor suggests names from: the attached databases, the active tab's database, DuckDB's own words. */
  catalog: CatalogDatabase[]
  database: string
  vocabulary: Vocabulary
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

function modelUri(tabId: string): monaco.Uri {
  return monaco.Uri.parse(`inmemory://query/${tabId}.sql`)
}

/** One Monaco editor showing the active tab; each tab keeps its own model and scroll position. */
export function Editor({ ref, tabIds, activeId, formatSql, onFormatted, catalog, database, vocabulary }: Props) {
  const completionRef = useRef({ catalog, database, vocabulary })
  completionRef.current = { catalog, database, vocabulary }
  const formatRef = useRef({ formatSql, onFormatted })
  formatRef.current = { formatSql, onFormatted }
  const hostRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const viewStates = useRef(new Map<string, monaco.editor.ICodeEditorViewState | null>())
  const shownTab = useRef<string | null>(null)
  const pendingSaves = useRef(new Map<string, number>())

  useImperativeHandle(ref, () => ({
    getRunText() {
      const editor = editorRef.current
      const model = editor?.getModel()
      if (!editor || !model) return ''
      const selection = editor.getSelection()
      return selection && !selection.isEmpty() ? model.getValueInRange(selection) : model.getValue()
    },
    format() {
      const editor = editorRef.current
      if (!editor) return
      const selection = editor.getSelection()
      const action = selection && !selection.isEmpty() ? 'editor.action.formatSelection' : 'editor.action.formatDocument'
      void editor.getAction(action)?.run()
    },
    focus() {
      editorRef.current?.focus()
    }
  }))

  useEffect(() => {
    const saves = pendingSaves.current
    const editor = monaco.editor.create(hostRef.current!, {
      model: null,
      language: 'sql',
      theme: 'vs',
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
      fixedOverflowWidgets: true
    })
    editorRef.current = editor

    // Formatting goes through Monaco's own commands, so Format Document and
    // Format Selection work from the context menu and undo in one step.
    const LF = monaco.editor.EndOfLinePreference.LF
    const formatRange = async (
      model: monaco.editor.ITextModel,
      range: monaco.Range,
      token: monaco.CancellationToken
    ): Promise<monaco.languages.TextEdit[]> => {
      const original = model.getValueInRange(range, LF)
      const result = await formatRef.current.formatSql(original)
      // Monaco drops the edit if the text or cursor moved meanwhile; then nothing was formatted.
      if (token.isCancellationRequested || model.isDisposed()) return []
      const changed = result.sql !== original
      formatRef.current.onFormatted({ changed, problems: result.problems })
      return changed ? [{ range, text: result.sql }] : []
    }
    /** Formats whole lines only, and never a piece of a string or comment. */
    const formatSelection = (
      model: monaco.editor.ITextModel,
      selection: monaco.IRange,
      token: monaco.CancellationToken
    ): Promise<monaco.languages.TextEdit[]> => {
      // A selection that ends at the start of a line does not include that line.
      const lastLine =
        selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber
          ? selection.endLineNumber - 1
          : selection.endLineNumber
      const range = new monaco.Range(selection.startLineNumber, 1, lastLine, model.getLineMaxColumn(lastLine))
      const before = model.getValueInRange(new monaco.Range(1, 1, range.startLineNumber, 1), LF)
      const selected = model.getValueInRange(range, LF)
      if (scanSql(before).open || scanSql(before + selected).open) {
        formatRef.current.onFormatted({
          changed: false,
          problems: ['The selection starts or ends inside a string or comment.']
        })
        return Promise.resolve([])
      }
      return formatRange(model, range, token)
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
            // Columns of the tables in the query first, keywords last.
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
        provideDocumentFormattingEdits: (model, _options, token) => formatRange(model, model.getFullModelRange(), token)
      }),
      monaco.languages.registerDocumentRangeFormattingEditProvider('sql', {
        displayName: 'DuckDB',
        provideDocumentRangeFormattingEdits: (model, range, _options, token) => formatSelection(model, range, token)
      }),
      // Visual Studio's Format Document chord, next to Monaco's own Shift+Alt+F.
      monaco.editor.addKeybindingRule({
        keybinding: monaco.KeyMod.chord(
          monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK,
          monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyD
        ),
        command: 'editor.action.formatDocument',
        when: 'editorTextFocus'
      })
    ]

    const flushSaves = (): void => {
      for (const [tabId, timer] of saves) {
        clearTimeout(timer)
        const model = monaco.editor.getModel(modelUri(tabId))
        if (model) saveSql(tabId, model.getValue())
      }
      saves.clear()
    }
    window.addEventListener('beforeunload', flushSaves)

    return () => {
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
      const created = model
      created.onDidChangeContent(() => {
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
    for (const [tabId, timer] of pendingSaves.current) {
      if (!tabIds.includes(tabId)) {
        clearTimeout(timer)
        pendingSaves.current.delete(tabId)
      }
    }
  }, [tabIds])

  return <div className="editor-host" ref={hostRef} />
}
