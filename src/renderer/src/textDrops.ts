import type * as monaco from 'monaco-editor/editor/editor.api.js'

type Editor = Pick<
  monaco.editor.IStandaloneCodeEditor,
  'createDecorationsCollection' | 'executeEdits' | 'focus' | 'getModel' | 'getTargetAtClientPoint' | 'pushUndoStop' | 'setPosition'
>

/** What the drag can do here, of what its source lets it: the text is copied, unless it can only be moved. */
function effect(allowed: DataTransfer['effectAllowed']): DataTransfer['dropEffect'] {
  if (allowed === 'move' || allowed === 'linkMove') return 'move'
  return allowed === 'link' ? 'link' : 'copy'
}

/** How long the mark of where the text would go stays without word of the drag, which comes several times a second. */
const QUIET_MS = 1000

/**
 * Lets text be dropped in the editor: a name dragged from Object Explorer, or text from the messages or another
 * program. Monaco can do so itself, but by way of its snippets, which without the rest of VS Code leave a `$0` in the
 * script. Files are the page's, which opens them; and a selection dragged within the editor is no drag of the
 * browser's, but Monaco's own. `textInput` finds the element of the editor's that takes what is typed in the script:
 * the text boxes beside it, as Find's is, take a drop as any box does. Returns a function that stops it.
 */
export function acceptTextDrops(editor: Editor, host: HTMLElement, textInput: string): () => void {
  const mark = editor.createDecorationsCollection()
  let quiet: ReturnType<typeof setTimeout> | undefined
  const clear = (): void => {
    clearTimeout(quiet)
    mark.clear()
  }

  /** Where in the script the text would go, or null where this drag is not for the script. */
  const placeOf = (event: DragEvent): monaco.IPosition | null => {
    const types = event.dataTransfer?.types ?? []
    if (!editor.getModel() || types.includes('Files') || !types.includes('text/plain')) return null
    const target = event.target as Element
    if (target.matches('input, textarea') && !target.matches(textInput)) return null
    return editor.getTargetAtClientPoint(event.clientX, event.clientY)?.position ?? null
  }
  // Said on dragenter too: when the pointer has just come over another element, the browser asks with that alone.
  const onDragOver = (event: DragEvent): void => {
    const position = placeOf(event)
    if (!position) return clear()
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer!.dropEffect = effect(event.dataTransfer!.effectAllowed)
    const { lineNumber, column } = position
    // A drag that ends elsewhere is told to the element it was last over. The editor may have drawn itself anew
    // since, with the mark in it, and that element is then no longer in the page to pass it on.
    clearTimeout(quiet)
    quiet = setTimeout(clear, QUIET_MS)
    // The mark Monaco puts where a selection it drags would go.
    mark.set([
      {
        range: { startLineNumber: lineNumber, startColumn: column, endLineNumber: lineNumber, endColumn: column },
        options: { className: 'dnd-target' }
      }
    ])
  }
  const onDragLeave = (event: DragEvent): void => {
    if (!host.contains(event.relatedTarget as Node | null)) clear()
  }
  const onDrop = (event: DragEvent): void => {
    clear()
    const position = placeOf(event)
    if (!position) return
    event.preventDefault()
    event.stopPropagation()
    const text = event.dataTransfer!.getData('text/plain')
    if (text !== '') {
      const { lineNumber, column } = position
      const range = { startLineNumber: lineNumber, startColumn: column, endLineNumber: lineNumber, endColumn: column }
      // First, so that Undo brings the cursor back here. After the text it is not selected: F5 would run it alone.
      editor.setPosition(position)
      editor.pushUndoStop()
      editor.executeEdits('drop', [{ range, text, forceMoveMarkers: true }])
      editor.pushUndoStop()
    }
    editor.focus()
  }
  const listeners = { dragenter: onDragOver, dragover: onDragOver, dragleave: onDragLeave, drop: onDrop }
  const all = Object.entries(listeners) as [keyof typeof listeners, (event: DragEvent) => void][]
  // On the way down, ahead of what Monaco has under the pointer.
  for (const [type, listener] of all) host.addEventListener(type, listener, true)
  return () => {
    clearTimeout(quiet)
    for (const [type, listener] of all) host.removeEventListener(type, listener, true)
  }
}
