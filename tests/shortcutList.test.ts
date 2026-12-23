// The keys that Help > Keyboard Shortcuts lists are the keys the page has, each of which is pressed here.
// The editor's are tried in shortcutListEditor.test.ts.
import { describe, expect, it } from 'vitest'
import { commandForKey } from '../src/renderer/src/commandKeys'
import type { AppCommand } from '../src/shared/protocol'
import { SHORTCUTS, SHORTCUT_GROUPS } from '../src/shared/shortcutList'


/** The row of the list that says what a command does. A new command with a key needs one here and in the list. */
const ACTIONS: { [command in AppCommand]?: string } = {
  execute: 'Execute the selection, or the whole script',
  // F5 while the keyboard is in Object Explorer has a row of its own.
  executeOrRefresh: 'Execute the selection, or the whole script',
  executeStatement: 'Execute the selection, or the statement the cursor is in',
  cancel: 'Cancel the executing query',
  estimatedPlan: 'Display the estimated execution plan',
  toggleActualPlan: 'Include the actual execution plan',
  format: 'Format SQL',
  toggleComment: 'Toggle comment',
  upperCase: 'Make the selection, or the word at the cursor, upper case',
  lowerCase: 'Make the selection, or the word at the cursor, lower case',
  find: 'Find',
  replace: 'Replace',
  goToLine: 'Go to line',
  undo: 'Undo',
  redo: 'Redo',
  newQuery: 'New query',
  openFile: 'Open a script, data file or database',
  saveFile: 'Save',
  saveFileAs: 'Save as',
  closeQuery: 'Close the query',
  reopenQuery: 'Reopen the query closed last',
  nextQuery: 'Next query',
  previousQuery: 'Previous query',
  toggleResults: 'Show or hide the results pane',
  nextPane: 'Next pane',
  previousPane: 'Previous pane',
  toggleWordWrap: 'Wrap long lines, or not',
  chooseDatabase: 'Go to the database dropdown',
  toggleTabFocus: 'Let Tab leave the editor, or indent again'
}

/** Keys pressed together, whatever order they are written in. */
const chord = (keys: string): string => keys.split('+').sort().join('+')

const KEYS = [
  ...'abcdefghijklmnopqrstuvwxyz0123456789/',
  ...Array.from({ length: 12 }, (_each, index) => `F${index + 1}`),
  ...['Tab', 'Enter', 'Escape', 'Pause', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']
]

/** What every key does with every combination of the modifiers, by the keys as the list writes them. */
function pressAll(platform: string): Map<string, AppCommand> {
  const mac = platform === 'darwin'
  const does = new Map<string, AppCommand>()
  for (const key of KEYS) {
    for (let held = 0; held < 16; held++) {
      const [ctrlKey, shiftKey, altKey, metaKey] = [1, 2, 4, 8].map((bit) => (held & bit) !== 0)
      const code = /^[a-z]$/.test(key) ? `Key${key.toUpperCase()}` : key
      const command = commandForKey({ key, code, ctrlKey, shiftKey, altKey, metaKey } as KeyboardEvent, mac)
      if (!command) continue
      const names = [ctrlKey && 'Ctrl', shiftKey && 'Shift', altKey && (mac ? 'Option' : 'Alt'), metaKey && (mac ? 'Cmd' : 'Win')]
      does.set(chord([...names, key === 'Pause' ? 'Break' : key.length === 1 ? key.toUpperCase() : key].filter(Boolean).join('+')), command)
    }
  }
  return does
}

describe.each(['win32', 'linux', 'darwin'])('the keys of the page, on %s', (platform) => {
  const mac = platform === 'darwin'
  const listed = SHORTCUTS.map(({ action, keys, macKeys }) => ({ action, keys: (mac ? macKeys : keys).map(chord) }))
  /** The Mac's menu has a key of its own for the one, and only the menu has the other. */
  const byMenu = new Set<AppCommand>(mac ? ['closeQuery', 'cancel'] : [])

  it('has a row for every command with a key, with a key that does it', () => {
    const does = pressAll(platform)
    expect(does.size).toBeGreaterThan(10)
    for (const command of new Set(does.values())) {
      expect(ACTIONS[command], `the row of ${command}`).toBeDefined()
      if (byMenu.has(command)) continue
      const row = listed.find(({ action }) => action === ACTIONS[command])
      expect(row?.keys.some((key) => does.get(key) === command), `a key in the row of ${command}`).toBe(true)
    }
  })

  it('lists no key for something else than what it does', () => {
    const does = pressAll(platform)
    for (const [key, command] of does) {
      const rows = listed.filter(({ keys }) => keys.includes(key)).map(({ action }) => action)
      if (rows.length > 0) expect(rows, key).toContain(ACTIONS[command])
    }
  })
})

describe('the list of shortcuts', () => {
  it('says each thing once in a group, and has something in every group', () => {
    const named = SHORTCUTS.map(({ group, action }) => `${group}: ${action}`)
    expect(new Set(named).size).toBe(named.length)
    for (const group of SHORTCUT_GROUPS) expect(SHORTCUTS.some((shortcut) => shortcut.group === group)).toBe(true)
  })

  it('has no key for Word Wrap on macOS', () => {
    expect(SHORTCUTS.find(({ action }) => action === ACTIONS.toggleWordWrap)?.macKeys).toEqual([])
  })

  it('names the keys of the system it is for', () => {
    for (const { action, keys, macKeys } of SHORTCUTS) {
      expect(keys.length, action).toBeGreaterThan(0)
      expect(keys.join(' '), action).not.toMatch(/Cmd|Option/)
      expect(macKeys.join(' '), action).not.toMatch(/Alt/)
    }
  })
})
