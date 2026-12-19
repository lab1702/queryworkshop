import { useEffect, useImperativeHandle, useRef } from 'react'
import type { Ref } from 'react'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import 'monaco-editor/features/register.all.js'
import 'monaco-editor/languages/definitions/sql/register.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import { loadSql, saveSql } from '../state'

self.MonacoEnvironment = {
  getWorker: () => new EditorWorker()
}

export interface EditorHandle {
  /** The selected text, or the whole script when nothing is selected (as F5 does in SSMS). */
  getRunText(): string
  focus(): void
}

interface Props {
  ref: Ref<EditorHandle>
  tabIds: string[]
  activeId: string
}

const SAVE_DELAY_MS = 400

function modelUri(tabId: string): monaco.Uri {
  return monaco.Uri.parse(`inmemory://query/${tabId}.sql`)
}

/** One Monaco editor showing the active tab; each tab keeps its own model and scroll position. */
export function Editor({ ref, tabIds, activeId }: Props) {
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
      wordBasedSuggestions: 'currentDocument',
      fixedOverflowWidgets: true
    })
    editorRef.current = editor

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
