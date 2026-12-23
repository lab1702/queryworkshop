import * as monaco from 'monaco-editor/editor/editor.api.js'

/** What Monaco's suggestions tell of themselves, which its types leave out. */
interface SuggestController {
  readonly model?: {
    /** 0 while there is no list, and none is being made. */
    readonly state: number
    onDidTrigger(listener: (event: { auto: boolean }) => void): monaco.IDisposable
    /** `retrigger` is for a list that another takes the place of. */
    onDidCancel(listener: (event: { retrigger: boolean }) => void): monaco.IDisposable
  }
  cancelSuggestWidget?(): void
}

/** Monaco's own part for the list of suggestions of this editor. */
export function suggestController(editor: monaco.editor.ICodeEditor): SuggestController {
  return (editor.getContribution('editor.contrib.suggestController') ?? {}) as unknown as SuggestController
}

/** True once the user has moved the highlight in the list of suggestions that is open. */
const MOVED = 'queryWorkshopSuggestionMoved'

/** What Tab does while the list is open. */
const TAB_COMMAND = 'queryworkshop.tabInSuggestions'

/** The keys that move the highlight, which are Monaco's, and its commands for them. */
function moves(mac: boolean): [string, number[]][] {
  const { KeyMod, KeyCode } = monaco
  const keys = (key: monaco.KeyCode, macKey?: monaco.KeyCode): number[] => [
    key,
    KeyMod.CtrlCmd | key,
    ...(mac && macKey !== undefined ? [KeyMod.WinCtrl | macKey] : [])
  ]
  return [
    ['selectNextSuggestion', keys(KeyCode.DownArrow, KeyCode.KeyN)],
    ['selectPrevSuggestion', keys(KeyCode.UpArrow, KeyCode.KeyP)],
    ['selectNextPageSuggestion', keys(KeyCode.PageDown)],
    ['selectPrevPageSuggestion', keys(KeyCode.PageUp)]
  ]
}

/**
 * Makes Enter take the highlighted suggestion once the user has gone to it with the arrow keys or Page Up and Page
 * Down. In a list nobody has touched it goes on starting a new line: Monaco highlights the first suggestion by itself,
 * and its own key for "a suggestion is highlighted" is true for that one as well.
 *
 * In a list that opened by itself, Down may as well have been meant for the cursor, by someone who has finished the
 * word and goes on to the next line. There Enter takes the suggestion only where `unaskedTakes` says it may, at the
 * time the key is pressed: see `enterTakes`.
 *
 * Tab takes the highlighted suggestion, but in a list that opened by itself and that the user has not moved in it is
 * for the script where `tabPasses` says so, as after a word typed out whole: it then does what it does with no list.
 *
 * Also tells whether the list that is open was asked for, as with Ctrl+Space, or opened by itself, and closes it.
 */
export function suggestionKeys(
  editor: monaco.editor.IStandaloneCodeEditor,
  mac: boolean,
  unaskedTakes: () => boolean,
  tabPasses: () => boolean
): { asked(): boolean; close(): void; dispose(): void } {
  const moved = editor.createContextKey<boolean>(MOVED, false)
  let asked = true
  // Whether a key moved the highlight at all, also where Enter takes nothing for it.
  let touched = false
  const settle = (): void => {
    moved.set(false)
    touched = false
  }
  const controller = suggestController(editor)
  const { model } = controller
  const parts: (monaco.IDisposable | undefined)[] = [
    // Typing narrows the list and highlights the first again.
    editor.onDidChangeModelContent(settle),
    editor.onDidChangeModel(settle),
    model?.onDidTrigger(({ auto }) => {
      asked = !auto
      settle()
    }),
    // However the list closed: by Escape, by a click, or as the keyboard went elsewhere.
    model?.onDidCancel(settle)
  ]
  const rules: monaco.editor.IKeybindingRule[] = []
  for (const [command, keys] of moves(mac)) {
    const own = `queryworkshop.${command}`
    parts.push(
      monaco.editor.registerCommand(own, () => {
        moved.set(asked || unaskedTakes())
        touched = true
        editor.trigger('keyboard', command, null)
      })
    )
    // As Monaco has it, not for a list of one: Down goes to the next line then.
    const when = 'suggestWidgetVisible && textInputFocus && suggestWidgetMultipleSuggestions && suggestWidgetHasFocusedSuggestion'
    for (const keybinding of keys) rules.push({ keybinding, command: own, when })
  }
  rules.push({
    keybinding: monaco.KeyCode.Enter,
    command: 'acceptSelectedSuggestion',
    when: `${MOVED} && suggestWidgetVisible && suggestWidgetHasFocusedSuggestion && textInputFocus`
  })
  parts.push(
    monaco.editor.registerCommand(TAB_COMMAND, () => {
      if (asked || touched || !tabPasses()) return editor.trigger('keyboard', 'acceptSelectedSuggestion', null)
      closeList()
      // Where Tab leaves the editor it does so once the list is closed: a command cannot move the keyboard on.
      if (!editor.getOption(monaco.editor.EditorOption.tabFocusMode)) editor.trigger('keyboard', 'tab', null)
    })
  )
  rules.push({
    keybinding: monaco.KeyCode.Tab,
    command: TAB_COMMAND,
    when: 'suggestWidgetVisible && suggestWidgetHasFocusedSuggestion && textInputFocus'
  })
  parts.push(monaco.editor.addKeybindingRules(rules))
  // Not Monaco's command for it, which does nothing before the list shows: one still being made would then open.
  const closeList = (): void => controller.cancelSuggestWidget?.()
  return {
    asked: () => asked,
    close() {
      closeList()
      editor.trigger('run', 'closeParameterHints', null)
    },
    dispose() {
      for (const part of parts) part?.dispose()
    }
  }
}
