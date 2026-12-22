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
        return {
          value: {
            activeSignature: help.active,
            activeParameter: help.signatures[help.active].active,
            signatures: help.signatures.map(({ label, documentation, parameters, active }) => ({
              label,
              documentation: { value: documentation },
              activeParameter: active,
              parameters: parameters.map(({ start, end, documentation: takes }) => ({ label: [start, end], documentation: takes }))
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

/** The function a hint is of. */
function nameOf({ signatures }: { signatures: { label: string }[] }): string {
  return signatures[0].label.split('(')[0]
}
