// @vitest-environment happy-dom
// The list of commands (F1): it has those of the menus by the same names and keys, and shows no key that does something else.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SHORTCUTS } from '../src/shared/shortcutList'

afterEach(() => {
  vi.doUnmock('electron')
  vi.unstubAllGlobals()
  vi.resetModules()
})

const platforms = ['win32', 'linux', 'darwin']

interface Item {
  label?: string
  accelerator?: string
  submenu?: Item[]
  click?: () => void
}

/** The menu's items that send the page a command, by the command, and those of the Help menu that open something. */
async function menuItems(): Promise<{ items: Map<string, Item>; opens: string[] }> {
  let menu: Item[] = []
  vi.doMock('electron', () => ({
    app: { getVersion: () => '1.2.3' },
    BrowserWindow: { getFocusedWindow: () => ({}) },
    Menu: { buildFromTemplate: (template: Item[]) => template, setApplicationMenu: (built: Item[]) => (menu = built) },
    shell: { openExternal: async () => void (opened = true) }
  }))
  const { installMenu } = await import('../src/main/menu')
  const found = new Map<string, Item>()
  const opens: string[] = []
  let sent: string | null = null
  let opened = false
  const setDark = (): void => void (sent = 'toggleDarkMode')
  installMenu((_channel, value) => void (sent = value), { recent: ['a.sql'], actualPlan: false, dark: false, tabMovesFocus: false, wordWrap: false }, setDark, () => void (opened = true))
  const look = (items: Item[]): void => {
    for (const item of items) {
      if (item.submenu) look(item.submenu)
      sent = null
      opened = false
      ;(item.click as ((item: Item) => void) | undefined)?.(item)
      if (sent !== null && sent !== 'a.sql') found.set(sent, item)
      if (opened) opens.push(item.label!.replace('&', ''))
    }
  }
  look(menu)
  return { items: found, opens }
}

const on = (platform: string): void => {
  // Both the menu and Monaco take the system from the process.
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }))
}

describe.each(platforms)('the list of commands, on %s', (platform) => {
  const mac = platform === 'darwin'

  it('has every command of the menus, by the name and the key it has there', async () => {
    on(platform)
    const { items, opens } = await menuItems()
    const { paletteCommands } = await import('../src/renderer/src/paletteCommands')
    const listed = new Map(paletteCommands(platform).map((each) => [each.command as string, each]))
    // Monaco has these of the Edit menu itself, but for Delete, and the editor adds the next three to the list.
    const others = ['delete', 'find', 'replace', 'goToLine', 'toggleComment', 'upperCase', 'lowerCase']
    const added = ['execute', 'executeStatement', 'format']
    expect(items.size).toBeGreaterThan(25)
    for (const [command, item] of items) {
      if (others.includes(command) || added.includes(command)) continue
      const { label, key } = listed.get(command) ?? {}
      const name = item.label!.replace('&', '')
      expect(label?.replace('Query Text Size: ', ''), command).toBe(name)
      expect(key, command).toBe(item.accelerator)
    }
    expect(opens).toHaveLength(5)
    expect([...listed.values()].map(({ label }) => label)).toEqual(expect.arrayContaining(opens))
  }, 60_000)

  it('shows for each of its keys what the page does with it, and has none of Monaco’s that the page takes', async () => {
    on(platform)
    await import('monaco-editor/features/register.all.js')
    const { KeybindingsRegistry } = await import('monaco-editor/platform/keybinding/common/keybindingsRegistry.js' as string)
    const { KeyCodeUtils } = await import('monaco-editor/base/common/keyCodes.js' as string)
    const { decodeKeybinding } = await import('monaco-editor/base/common/keybindings.js' as string)
    const { keyNumber, paletteCommands, takenKeys } = await import('../src/renderer/src/paletteCommands')
    const { commandForKey } = await import('../src/renderer/src/commandKeys')
    interface Pressed { ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean; keyCode: number }
    // Pressed in the script, where some keys are left to the editor.
    const target = { closest: (selector: string) => (selector === '.monaco-editor' ? {} : null) }
    const does = ({ keyCode, ...held }: Pressed): string | null => {
      const name = KeyCodeUtils.toString(keyCode) as string
      const key = name.length === 1 ? name.toLowerCase() : name
      return commandForKey({ key, code: /^[A-Z]$/.test(name) ? `Key${name}` : name, target, ...held } as unknown as KeyboardEvent, mac)
    }
    const chordsOf = (key: string): Pressed[] => decodeKeybinding(keyNumber(key, mac), mac ? 2 : 1).chords

    // The menu takes these on a Mac, and Electron's own items take the two of the zoom. The editor itself has Ctrl+U, and
    // the keys for Undo, Redo and Select All.
    const elsewhere = ['undo', 'redo', 'selectAll', 'resetZoom', 'zoomOut', 'toggleTabFocus', mac ? 'closeQuery' : 'chooseDatabase']
    for (const { command, key } of paletteCommands(platform)) {
      if (key && !elsewhere.includes(command)) expect(does(chordsOf(key)[0]), key).toBe(command)
    }

    const same = (one: Pressed[], other: Pressed[]): boolean =>
      one.length === other.length &&
      one.every((part, at) => (['ctrlKey', 'shiftKey', 'altKey', 'metaKey', 'keyCode'] as const).every((name) => part[name] === other[at][name]))
    const taken = takenKeys(mac).map(([key, command]) => ({ chords: chordsOf(key), command }))
    // For what the app does not have, or, as Replace All, for a box in which the page leaves the key to it. Tab Moves
    // Focus, whose Ctrl+M is also Include Actual Execution Plan, is in the list by the key the app gives it.
    const rest = [
      'openReferenceToSide',
      'acceptRenameInputWithPreview',
      'previewSelectedCodeAction',
      'quickInput.accept',
      'editor.action.replaceAll',
      'editor.action.toggleTabFocusMode'
    ]
    const all = KeybindingsRegistry.getDefaultKeybindings() as { command: string; keybinding: { chords: Pressed[] } | null }[]
    const shown = all.filter(
      ({ command, keybinding }) =>
        keybinding?.chords.some((chord) => does(chord) !== null) &&
        !rest.includes(command) &&
        !taken.some((each) => each.command === command && same(each.chords, keybinding.chords))
    )
    expect(shown.map(({ command }) => command)).toEqual([])
  }, 60_000)
})

it('goes from one marked error to the next and back, round the ends of the script', async () => {
  const monaco = await import('monaco-editor/editor/editor.api.js')
  const { addErrorMarks, nextErrorMark } = await import('../src/renderer/src/modelMarks')
  const model = monaco.editor.createModel('select a;\nselect b;\nselect c;', 'sql')
  const go = (line: number, column: number, step: 1 | -1): number[] | null => {
    const place = nextErrorMark(model, new monaco.Position(line, column), step)
    return place && [place.lineNumber, place.column]
  }
  expect(go(1, 1, 1)).toBeNull()
  addErrorMarks(model, [{ line: 3, column: 8, end: 9, text: 'c' }, { line: 1, column: 8, end: 9, text: 'a' }])
  expect(go(1, 1, 1)).toEqual([1, 8])
  expect(go(1, 8, 1)).toEqual([3, 8])
  expect(go(3, 8, 1)).toEqual([1, 8])
  expect(go(3, 8, -1)).toEqual([1, 8])
  expect(go(1, 8, -1)).toEqual([3, 8])
  model.dispose()
}, 60_000)

it('has the keys for errors in the list of shortcuts', () => {
  expect(SHORTCUTS.filter(({ action }) => action.includes('error')).map(({ keys }) => keys)).toEqual([['F8'], ['Shift+F8']])
})
