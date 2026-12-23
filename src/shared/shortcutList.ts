/**
 * The keys of Query Workshop, as Help > Keyboard Shortcuts lists them. The keys themselves are handled in several
 * places: the page's commands, the menu, the editor (most of whose keys are Monaco's own), the grid, Object
 * Explorer and the plans. Whoever changes a key there changes it here too; tests press the ones they can.
 */

export type ShortcutGroup =
  | 'Running queries'
  | 'Editing'
  | 'Query windows and files'
  | 'Results'
  | 'Moving around'
  | 'Plans'

/** In the order they are shown. */
export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  'Running queries',
  'Editing',
  'Query windows and files',
  'Results',
  'Moving around',
  'Plans'
]

export interface Shortcut {
  group: ShortcutGroup
  /** What the keys do. */
  action: string
  /**
   * The keys that do it on Windows and Linux: any one of these. Keys pressed together are joined with +, and
   * those pressed one after the other have a space between them.
   */
  keys: string[]
  /** The keys on a Mac; none when only the menu or the toolbar does it there, and it is not listed. */
  macKeys: string[]
}

/** The rows of one group. */
const group = (name: ShortcutGroup, rows: [action: string, keys: string[], macKeys?: string[]][]): Shortcut[] =>
  rows.map(([action, keys, macKeys]) => ({ group: name, action, keys, macKeys: macKeys ?? keys }))

export const SHORTCUTS: Shortcut[] = [
  ...group('Running queries', [
    ['Execute the selection, or the whole script', ['F5', 'Ctrl+E'], ['F5', 'Cmd+E']],
    ['Execute the selection, or the statement the cursor is in', ['Ctrl+Enter'], ['Cmd+Enter']],
    // A Mac keyboard has no Break key.
    ['Cancel the executing query', ['Alt+Break'], []],
    ['Display the estimated execution plan', ['Ctrl+L'], ['Cmd+L']],
    ['Include the actual execution plan', ['Ctrl+M'], ['Cmd+Shift+M']]
  ]),
  ...group('Editing', [
    ['Show suggestions', ['Ctrl+Space'], ['Ctrl+Space', 'Cmd+I']],
    ['Take the highlighted suggestion', ['Tab']],
    ['Take a suggestion moved to with the arrow keys', ['Enter']],
    ["Show a function's parameters", ['Ctrl+Shift+Space'], ['Cmd+Shift+Space']],
    ['Tell what the name at the cursor is', ['Ctrl+K Ctrl+I'], ['Cmd+K Cmd+I']],
    ['Format SQL', ['Shift+Alt+F', 'Ctrl+K Ctrl+D'], ['Shift+Option+F', 'Cmd+K Cmd+D']],
    ['Toggle comment', ['Ctrl+/'], ['Cmd+/']],
    ['Comment lines', ['Ctrl+K Ctrl+C'], ['Cmd+K Cmd+C']],
    ['Uncomment lines', ['Ctrl+K Ctrl+U'], ['Cmd+K Cmd+U']],
    ['Make the selection, or the word at the cursor, upper case', ['Ctrl+Shift+U'], ['Cmd+Shift+U']],
    ['Make the selection, or the word at the cursor, lower case', ['Ctrl+Shift+L'], ['Cmd+Shift+L']],
    ['Find', ['Ctrl+F'], ['Cmd+F']],
    ['Replace', ['Ctrl+H'], ['Cmd+Option+F']],
    ['Next match', ['F3'], ['Cmd+G', 'F3']],
    ['Previous match', ['Shift+F3'], ['Cmd+Shift+G', 'Shift+F3']],
    ['Go to line', ['Ctrl+G']],
    ['Go to the next error underlined in the script', ['F8']],
    ['Go to the previous error underlined in the script', ['Shift+F8']],
    ['Undo', ['Ctrl+Z'], ['Cmd+Z']],
    ['Redo', ['Ctrl+Y', 'Ctrl+Shift+Z'], ['Cmd+Shift+Z']],
    ['Select all', ['Ctrl+A'], ['Cmd+A']],
    ['Select a column block', ['Alt+drag'], ['Option+drag']],
    ['Add a cursor', ['Ctrl+click'], ['Cmd+click']],
    ['Add the next occurrence to the selection', ['Ctrl+D'], ['Cmd+D']],
    ['Move lines up or down', ['Alt+Up', 'Alt+Down'], ['Option+Up', 'Option+Down']],
    ['Delete lines', ['Ctrl+Shift+K'], ['Cmd+Shift+K']],
    ['Wrap long lines, or not', ['Alt+Z'], []],
    ['Larger or smaller query text', ['Ctrl+mouse wheel'], ['Cmd+mouse wheel']],
    ['All commands of the editor', ['F1']]
  ]),
  ...group('Query windows and files', [
    ['New query', ['Ctrl+N'], ['Cmd+N']],
    ['Open a script, data file or database', ['Ctrl+O'], ['Cmd+O']],
    ['Save', ['Ctrl+S'], ['Cmd+S']],
    ['Save as', ['Ctrl+Shift+S'], ['Cmd+Shift+S']],
    ['Close the query', ['Ctrl+F4', 'Ctrl+W'], ['Cmd+W']],
    ['Reopen the query closed last', ['Ctrl+Shift+T'], ['Cmd+Shift+T']],
    ['Next query', ['Ctrl+Tab']],
    ['Previous query', ['Ctrl+Shift+Tab']],
    ['On the query tabs: go to another', ['Left', 'Right', 'Home', 'End']],
    ['On the query tabs: close', ['Delete'], ['Delete', 'Backspace']],
    ['On the query tabs: move the tab', ['Alt+Left', 'Alt+Right'], ['Option+Left', 'Option+Right']],
    ['On the query tabs: rename a query without a file', ['F2']]
  ]),
  ...group('Results', [
    ['Show or hide the results pane', ['Ctrl+R'], ['Cmd+R']],
    ['Copy', ['Ctrl+C'], ['Cmd+C']],
    ['Copy with headers', ['Ctrl+Shift+C'], ['Cmd+Shift+C']],
    ['Select all', ['Ctrl+A'], ['Cmd+A']],
    ['View the whole value of a cell', ['Enter']],
    ['On the corner of the value viewer: size it', ['Arrow keys']],
    ['Go to the edge of the grid', ['Ctrl+arrow keys'], ['Cmd+arrow keys']],
    ['Go to the first or last column', ['Home', 'End']],
    ['Go to the first or last cell', ['Ctrl+Home', 'Ctrl+End'], ['Cmd+Home', 'Cmd+End']],
    ['Select more cells', ['Shift+arrow keys']],
    ['Select the whole row', ['Shift+Space']],
    // On a Mac the system may take this one for switching between keyboards.
    ['Select the whole column', ['Ctrl+Space']],
    ['On a row number or a column header: select it too, or no longer', ['Ctrl+click'], ['Cmd+click']],
    ['Make a column narrower or wider', ['Alt+Left', 'Alt+Right'], ['Option+Left', 'Option+Right']],
    ['Fit a column to its values', ['Alt+Enter'], ['Option+Enter']],
    ['Find in the results, when the keyboard is in a grid or on the Results tab', ['Ctrl+F'], ['Cmd+F']],
    ['In Find in Results: next match', ['Enter', 'F3'], ['Enter', 'Cmd+G', 'F3']],
    ['In Find in Results: previous match', ['Shift+Enter', 'Shift+F3'], ['Shift+Enter', 'Cmd+Shift+G', 'Shift+F3']],
    ['In a grid: next match of the text found last', ['F3'], ['Cmd+G', 'F3']],
    ['In a grid: previous match of the text found last', ['Shift+F3'], ['Cmd+Shift+G', 'Shift+F3']],
    ['On the pane’s tabs: go to another', ['Left', 'Right', 'Home', 'End']]
  ]),
  ...group('Moving around', [
    ['Next pane', ['F6']],
    ['Previous pane', ['Shift+F6']],
    ['Go to the database dropdown', ['Ctrl+U'], []],
    ['Let Tab leave the editor, or indent again', ['Ctrl+Shift+M']],
    ['Open the right-click menu', ['Shift+F10', 'Menu'], ['Shift+F10']],
    ['Filter Object Explorer, when the keyboard is in it', ['Ctrl+F'], ['Cmd+F']],
    ['Refresh Object Explorer, when the keyboard is in it', ['F5']],
    ['In Object Explorer: go to a name', ['Type its first letters']],
    ['In Object Explorer: open or close a node', ['Enter', 'Right', 'Left']],
    ['In Object Explorer: copy the name', ['Ctrl+C'], ['Cmd+C']],
    ['On a splitter: move it', ['Arrow keys', 'Home', 'End']],
    ['Larger or smaller text in the whole window', ['Ctrl+Plus', 'Ctrl+=', 'Ctrl+-'], ['Cmd+Plus', 'Cmd+=', 'Cmd+-']],
    ['Text at its normal size', ['Ctrl+0'], ['Cmd+0']],
    ['Full screen', ['F11'], ['Ctrl+Cmd+F']]
  ]),
  ...group('Plans', [
    ['Go to the operator beside, above or below', ['Arrow keys']],
    ['Go to the first or last operator', ['Home', 'End']],
    ['Copy the details of the operator', ['Ctrl+C'], ['Cmd+C']],
    ['Zoom in or out', ['Ctrl+mouse wheel'], ['Cmd+mouse wheel']],
    ['Move the plan', ['Drag its background']]
  ])
]
