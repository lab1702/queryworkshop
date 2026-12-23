import type { AppCommand } from '../../shared/protocol'
import { letterOf, undoKey } from './keys'

/** Maps a key press to a command, using the SSMS shortcuts, as they are on macOS when `mac` is set. */
export function commandForKey(event: KeyboardEvent, mac: boolean): AppCommand | null {
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
  const modOnly = mod && !event.altKey && !event.shiftKey
  if (event.key === 'F5' && plain) return 'executeOrRefresh'
  if (statementKey(event, mac) && !inTextBox(event.target)) return 'executeStatement'
  // As in Windows programs: F6 goes on to the next pane, also out of the editor, where Tab indents.
  if (event.key === 'F6' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    return event.shiftKey ? 'previousPane' : 'nextPane'
  }
  if ((event.key === 'Pause' || event.key === 'Cancel') && event.altKey) return 'cancel'
  if (event.key === 'F4' && modOnly) return 'closeQuery'
  // As in browsers and VS Code; on macOS it is the menu's, on Cmd.
  if (!mac && modOnly && letterOf(event) === 'w') return 'closeQuery'
  // As in SSMS. The editor has it itself, being the second key of Uncomment Lines there.
  if (!mac && modOnly && letterOf(event) === 'u' && !inEditor(event.target)) return 'chooseDatabase'
  // Ctrl+Tab on every platform, as in browsers and SSMS.
  if (event.key === 'Tab' && event.ctrlKey && !event.metaKey && !event.altKey) {
    return event.shiftKey ? 'previousQuery' : 'nextQuery'
  }
  if (event.shiftKey && event.altKey && !event.ctrlKey && !event.metaKey && letterOf(event) === 'f') return 'format'
  // As in VS Code: SSMS has it on two keys one after the other. Not on macOS, where Option types characters: this one
  // is the ż of the Polish keyboard.
  if (!mac && event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey && letterOf(event) === 'z' && !typesCharacter(event)) return 'toggleWordWrap'
  // Ctrl+M as in SSMS; on macOS Cmd+M minimizes the window, so Shift is added there.
  if (mod && !event.altKey && event.shiftKey === mac && letterOf(event) === 'm') return 'toggleActualPlan'
  if (modOnly) {
    const letter = letterOf(event)
    if (letter === 'l') return 'estimatedPlan'
    if (letter === 'e') return 'execute'
    if (letter === 'r') return 'toggleResults'
    if (letter === 'n') return 'newQuery'
    if (letter === 'o') return 'openFile'
    if (letter === 's') return 'saveFile'
  }
  if (mod && event.shiftKey && !event.altKey) {
    if (letterOf(event) === 's') return 'saveFileAs'
    if (letterOf(event) === 't') return 'reopenQuery'
  }
  // The keys the Edit and View menus show for Find, Replace, Go to Line, Toggle Line Comment, Make Uppercase, Make
  // Lowercase and Tab Moves Focus, from a grid, a tree, a tab or a splitter as from the menu. In the editor, its find
  // box and Go to Line among them, it has these keys itself and they are left to it, or they would be done twice.
  const forEditor = editorKey(event, mac)
  if (forEditor && forEditor !== 'undo' && forEditor !== 'redo' && !inEditor(event.target)) return forEditor
  return null
}

/**
 * Whether a key pressed with Alt types a character, which is then what the user wants of it. AltGr can come as Alt, and
 * what it makes is told by being a Latin letter beyond A to Z, or a sign such as «: the letters of Greek or Cyrillic are
 * what such a keyboard has on the key without Alt.
 */
function typesCharacter(event: KeyboardEvent): boolean {
  return event.getModifierState?.('AltGraph') || (event.key.length === 1 && event.key > '\u007f' && /\p{Script=Latin}|[^\p{L}\p{M}]/u.test(event.key))
}

/** Whether a key is pressed in the editor, which includes the boxes it opens for finding and going to a line. */
function inEditor(target: EventTarget | null): boolean {
  return (target as Element | null)?.closest?.('.monaco-editor') != null
}

/**
 * Whether a key is pressed in a text box that is not the script: one of those the editor opens, or one of the page,
 * such as Find in Results.
 */
function inTextBox(target: EventTarget | null): boolean {
  const element = target as Element | null
  if (element?.closest?.('.monaco-editor .editor-widget, .quick-input-widget') != null) return true
  return element?.closest?.('input, textarea') != null && !inEditor(target)
}

function statementKey(event: KeyboardEvent, mac: boolean): boolean {
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  return event.key === 'Enter' && mod && !event.altKey && !event.shiftKey
}

/**
 * Whether a key press is that of Execute Statement in a text box that is not the script. It runs nothing there: Enter
 * alone goes to the next match in such a box, and a statement run by a slip of the hand can change data. Those of Find
 * and Replace in the editor have the key for a new line and, on macOS, for Replace All.
 */
export function statementKeyInTextBox(event: KeyboardEvent, mac: boolean): boolean {
  return statementKey(event, mac) && inTextBox(event.target)
}

/**
 * The command a key press is for the editor itself, which acts on it before the menu, where the same key is shown,
 * can. On macOS the menu hears of it as well, and must not do it a second time.
 */
export function editorKey(event: KeyboardEvent, mac: boolean): AppCommand | null {
  const undone = undoKey(event)
  if (undone) return undone
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  const letter = letterOf(event)
  // These two are on Ctrl on macOS as well.
  if (event.ctrlKey && !event.metaKey && !event.altKey) {
    if (letter === 'g' && !event.shiftKey) return 'goToLine'
    if (letter === 'm' && event.shiftKey) return 'toggleTabFocus'
  }
  if (mod && event.shiftKey && !event.altKey) {
    if (letter === 'u') return 'upperCase'
    if (letter === 'l') return 'lowerCase'
  }
  if (!mod || event.shiftKey) return null
  if (letter === 'f') return event.altKey ? (mac ? 'replace' : null) : 'find'
  if (event.altKey) return null
  if (letter === 'h' && !mac) return 'replace'
  return slashKey(event) ? 'toggleComment' : null
}

/** The number Monaco knows the key by that it toggles a line comment with: see `slashKey`. */
const SLASH_KEY_CODE = 191

/**
 * Whether a key press is of the key Monaco takes for the slash in Ctrl+/. It knows a key by the number the browser
 * gives it, and not by the character it makes, so the slash of the number pad, which makes a '/' too, does nothing
 * there, nor the keys that make a '/' with Shift on some layouts. The same keys must do the same out of the editor
 * as in it.
 */
function slashKey(event: KeyboardEvent): boolean {
  return event.keyCode === SLASH_KEY_CODE
}
