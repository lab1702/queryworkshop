import * as monaco from 'monaco-editor/editor/editor.api.js'
import type { CompletionContext } from '../../shared/completion'
import { callHelp, nameHelp } from '../../shared/sqlHelp'

/**
 * Has the editor show the parameters of a function while its arguments are typed, and what a name is while the mouse
 * rests on it. `context` gives what there is to know names from, as it is then.
 */
export function registerSqlHelp(editor: monaco.editor.ICodeEditor, context: () => CompletionContext): monaco.IDisposable[] {
  return [
    monaco.languages.registerSignatureHelpProvider('sql', {
      signatureHelpTriggerCharacters: ['(', ','],
      provideSignatureHelp(model, position, _token, { activeSignatureHelp }) {
        // Only the window being typed in has a current database to go by.
        if (model !== editor.getModel()) return null
        const before = activeSignatureHelp
        let help = callHelp(model.getValue(), model.getOffsetAt(position), context())
        if (!help) return null
        // The one the user has paged to stays, while the hint is of the same function.
        const same = before && before.signatures.length === help.signatures.length && nameOf(before) === nameOf(help)
        if (same) help = callHelp(model.getValue(), model.getOffsetAt(position), context(), before.activeSignature) ?? help
        const brief = listCovers(editor, model, position)
        return {
          value: {
            activeSignature: help.active,
            activeParameter: help.signatures[help.active].active,
            signatures: help.signatures.map(({ label, documentation, parameters, active }) => ({
              label,
              documentation: brief ? undefined : { value: documentation },
              activeParameter: active,
              parameters: parameters.map(({ start, end, documentation: takes }) => ({ label: [start, end], documentation: brief ? '' : takes }))
            }))
          },
          dispose: () => undefined
        }
      }
    }),
    monaco.languages.registerHoverProvider('sql', {
      provideHover(model, position) {
        if (model !== editor.getModel()) return null
        const help = nameHelp(model.getValue(), model.getOffsetAt(position), context())
        if (!help) return null
        const range = monaco.Range.fromPositions(model.getPositionAt(help.from), model.getPositionAt(help.to))
        return { range, contents: [{ value: help.text }] }
      }
    })
  ]
}

/** The most room Monaco leaves free between the hint and the top of the page. */
const PAGE_MARGIN = 22

/**
 * Whether the list of suggestions could cover the whole hint. It opens under the line, where the hint goes as well when
 * there is no room for it above. So on the first lines the hint is the call alone, which has room above any line, while
 * a name is typed; what the function does is back with the next argument.
 */
function listCovers(editor: monaco.editor.ICodeEditor, model: monaco.editor.ITextModel, position: monaco.Position): boolean {
  const typed = model.getLineContent(position.lineNumber).slice(0, position.column - 1)
  if (!/(?:^|[^\p{L}\p{N}_])[\p{L}_][\p{L}\p{N}_]*$|\.$/u.test(typed)) return false
  const line = editor.getScrolledVisiblePosition(position)
  const top = editor.getDomNode()?.getBoundingClientRect().top
  // As high as Monaco lets the hint be.
  const height = Math.max(editor.getLayoutInfo().height / 4, 250)
  return line !== null && top !== undefined && top + line.top - PAGE_MARGIN < height
}

/** The function a hint is of. */
function nameOf({ signatures }: { signatures: { label: string }[] }): string {
  return signatures[0].label.split('(')[0]
}
