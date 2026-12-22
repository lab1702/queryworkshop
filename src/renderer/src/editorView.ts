/**
 * How the editor shows the scripts, of every query window alike: whether long lines are wrapped, and the size of the
 * text. Kept from one launch to the next.
 */

export interface EditorView {
  wordWrap: boolean
  /** How much larger the text is than usual, in tenths of its usual size; less than 0 for smaller. Monaco counts so. */
  textZoom: number
}

const EDITOR_VIEW_KEY = 'queryworkshop.editorView'
/** From half the usual size to three times that, as far as Monaco goes. */
const MIN_ZOOM = -5
const MAX_ZOOM = 20

function load(): EditorView {
  try {
    const saved = JSON.parse(localStorage.getItem(EDITOR_VIEW_KEY) ?? 'null') as { [Part in keyof EditorView]?: unknown } | null
    const { wordWrap, textZoom } = saved ?? {}
    return { wordWrap: wordWrap === true, textZoom: typeof textZoom === 'number' && Number.isFinite(textZoom) ? textZoom : 0 }
  } catch {
    return { wordWrap: false, textZoom: 0 }
  }
}

let view: EditorView | null = null
const listeners = new Set<(view: EditorView) => void>()

export function editorView(): EditorView {
  return (view ??= load())
}

/** Changes how the editor shows the scripts, now and at the next launch. */
export function setEditorView(change: Partial<EditorView>): void {
  const now = editorView()
  const next = { ...now, ...change }
  next.textZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next.textZoom))
  if (next.wordWrap === now.wordWrap && next.textZoom === now.textZoom) return
  view = next
  try {
    localStorage.setItem(EDITOR_VIEW_KEY, JSON.stringify(next))
  } catch {
    // Not kept for the next launch; it is still right for this one.
  }
  for (const listener of listeners) listener(next)
}

/** Calls `listener` whenever it changes. Returns a function that stops it. */
export function onEditorView(listener: (view: EditorView) => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}
