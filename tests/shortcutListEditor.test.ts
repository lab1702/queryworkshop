// @vitest-environment happy-dom
// The keys that Help > Keyboard Shortcuts lists for the editor are those Monaco has for its commands.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SHORTCUTS } from '../src/shared/shortcutList'

/** Keys pressed together, whatever order they are written in. */
const chord = (keys: string): string => keys.split('+').sort().join('+')

afterEach(() => vi.unstubAllGlobals())

describe('the keys of the editor', () => {
  const COMMANDS: { [action: string]: string } = {
    'Show suggestions': 'editor.action.triggerSuggest',
    'Take the highlighted suggestion': 'acceptSelectedSuggestion',
    "Show a function's parameters": 'editor.action.triggerParameterHints',
    'Tell what the name at the cursor is': 'editor.action.showHover',
    'Format SQL': 'editor.action.formatDocument',
    'Toggle comment': 'editor.action.commentLine',
    'Comment lines': 'editor.action.addCommentLine',
    'Uncomment lines': 'editor.action.removeCommentLine',
    Find: 'actions.find',
    Replace: 'editor.action.startFindReplaceAction',
    'Next match': 'editor.action.nextMatchFindAction',
    'Previous match': 'editor.action.previousMatchFindAction',
    'Go to line': 'editor.action.gotoLine',
    Undo: 'undo',
    Redo: 'redo',
    'Add the next occurrence to the selection': 'editor.action.addSelectionToNextFindMatch',
    'Delete lines': 'editor.action.deleteLines',
    'All commands of the editor': 'editor.action.quickCommand'
  }
  /** Keys of the app's own: Format SQL's, one of which Monaco has for something else on Linux. */
  const OWN = new Set(['Ctrl+K Ctrl+D', 'Cmd+K Cmd+D', 'Shift+Alt+F'])
  const NAMES: { [name: string]: string } = { UpArrow: 'Up', DownArrow: 'Down' }

  interface Pressed { ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean; keyCode: number }
  interface Bound { command: string; keybinding: { chords: Pressed[] } | null }

  /** The keys Monaco has for each of its commands. It asks for the system as it loads. */
  async function bound(platform: string): Promise<(command: string) => string[]> {
    vi.resetModules()
    // Monaco takes the system from the process, where there is one.
    vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }))
    await import('monaco-editor/features/register.all.js')
    const { KeybindingsRegistry } = await import('monaco-editor/platform/keybinding/common/keybindingsRegistry.js' as string)
    const { KeyCodeUtils } = await import('monaco-editor/base/common/keyCodes.js' as string)
    const mac = platform === 'darwin'
    const all = KeybindingsRegistry.getDefaultKeybindings() as Bound[]
    const nameOf = (code: number): string => {
      const name = KeyCodeUtils.toString(code) as string
      return NAMES[name] ?? name
    }
    return (command) =>
      all
        .filter((each) => each.command === command && each.keybinding)
        .map((each) =>
          each.keybinding!.chords
            .map((part) =>
              [part.ctrlKey && 'Ctrl', part.shiftKey && 'Shift', part.altKey && (mac ? 'Option' : 'Alt'), part.metaKey && 'Cmd', nameOf(part.keyCode)]
                .filter(Boolean)
                .sort()
                .join('+')
            )
            .join(' ')
        )
  }

  it.each(['win32', 'linux', 'darwin'])('are those Monaco has, on %s', async (platform) => {
    const keysOf = await bound(platform)
    const written = (keys: string): string => keys.split(' ').map(chord).join(' ')
    for (const [action, command] of Object.entries(COMMANDS)) {
      const row = SHORTCUTS.find((each) => each.group === 'Editing' && each.action === action)
      expect(row, action).toBeDefined()
      for (const keys of platform === 'darwin' ? row!.macKeys : row!.keys) {
        if (!OWN.has(keys)) expect(keysOf(command), `${action}: ${keys}`).toContain(written(keys))
      }
    }
    const lines = SHORTCUTS.find((each) => each.action === 'Move lines up or down')!
    const [up, down] = platform === 'darwin' ? lines.macKeys : lines.keys
    expect(keysOf('editor.action.moveLinesUpAction')).toContain(chord(up))
    expect(keysOf('editor.action.moveLinesDownAction')).toContain(chord(down))
  }, 60_000)
})
