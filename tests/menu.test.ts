// The application menu: what each item sends the page, the keys it shows, and the letters it is found by.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MenuState } from '../src/main/menu'

interface Item {
  label?: string
  role?: string
  type?: string
  checked?: boolean
  accelerator?: string
  visible?: boolean
  registerAccelerator?: boolean
  submenu?: Item[]
  click?: (item?: Item, window?: object, event?: { triggeredByAccelerator?: boolean }) => void
}

const platform = process.platform
const platforms = ['win32', 'linux', 'darwin'] as const
/** The window of the app that has the keyboard; none while a system dialog has it. */
let focused: object | null = {}
const opened: string[] = []
/** What a menu of macOS sends to whatever has the keyboard. */
const sentToFirst = vi.fn()
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform })
  vi.doUnmock('electron')
  vi.resetModules()
  focused = {}
  opened.length = 0
  sentToFirst.mockClear()
})

const nothing: MenuState = { recent: [], actualPlan: false, dark: false, tabMovesFocus: false, wordWrap: false }

/** The menu as it is built on a platform, what it sends, and how often the log folder was asked for. */
async function menuOn(on: NodeJS.Platform, state: MenuState = nothing): Promise<{ menu: Item[]; sent: string[]; logs: () => number }> {
  Object.defineProperty(process, 'platform', { value: on })
  let menu: Item[] = []
  vi.resetModules()
  vi.doMock('electron', () => ({
    app: { getVersion: () => '1.2.3' },
    BrowserWindow: { getFocusedWindow: () => focused },
    Menu: {
      buildFromTemplate: (template: Item[]) => template,
      setApplicationMenu: (built: Item[]) => (menu = built),
      sendActionToFirstResponder: sentToFirst
    },
    shell: { openExternal: async (url: string) => void opened.push(url) }
  }))
  const { installMenu } = await import('../src/main/menu')
  const sent: string[] = []
  let logs = 0
  installMenu((_channel, value) => void sent.push(value), state, undefined, () => void logs++)
  return { menu, sent, logs: () => logs }
}

const named = (menu: Item[], name: string): Item[] =>
  menu.find((item) => item.role === name || item.label?.replace('&', '') === name)!.submenu!
const item = (items: Item[], label: string): Item => items.find((each) => each.label?.replace('&', '') === label)!

describe('the Edit menu', () => {
  /** What is in the menu on a platform, and what it sends the page. */
  async function editMenu(on: string): Promise<{ items: Item[]; sent: string[] }> {
    const { menu, sent } = await menuOn(on as NodeJS.Platform)
    return { items: named(menu, 'editMenu'), sent }
  }

  it.each(platforms)('has the commands of the editor, with the keys the editor has them on (%s)', async (on) => {
    const { menu, sent } = await menuOn(on)
    const edit = named(menu, 'editMenu')
    const mac = on === 'darwin'
    const items = [
      ['Find…', 'CmdOrCtrl+F'],
      ['Replace…', mac ? 'Cmd+Alt+F' : 'Ctrl+H'],
      ['Go to Line…', 'Ctrl+G'],
      ['Toggle Line Comment', 'CmdOrCtrl+/'],
      ['Make Uppercase', 'CmdOrCtrl+Shift+U'],
      ['Make Lowercase', 'CmdOrCtrl+Shift+L']
    ]
    for (const [label, accelerator] of items) {
      // The editor listens for the keys itself: taken by the menu, they would do it twice.
      expect(item(edit, label)).toMatchObject({ accelerator, registerAccelerator: false })
      item(edit, label).click!()
    }
    expect(sent).toEqual(['find', 'replace', 'goToLine', 'toggleComment', 'upperCase', 'lowerCase'])
  })

  it('leaves the editor alone while a dialog of macOS has the keyboard, whose keys come to the menu', async () => {
    focused = null
    const { menu, sent } = await menuOn('darwin')
    const edit = named(menu, 'editMenu')
    for (const label of ['Find…', 'Replace…', 'Go to Line…', 'Toggle Line Comment', 'Make Uppercase', 'Make Lowercase']) item(edit, label).click!()
    expect(sent).toEqual([])
    item(edit, 'Find…').click!(undefined, {})
    expect(sent).toEqual(['find'])
  })

  it.each(['win32', 'linux', 'darwin'])('asks the page to select everything, which the system cannot do in a grid (%s)', async (on) => {
    focused = {}
    const { items, sent } = await editMenu(on)
    const selectAll = items.find((item) => item.label === 'Select All')
    // Shown, but left to what has the keyboard: a grid, the editor and a text field each have their own.
    expect(selectAll).toMatchObject({ accelerator: 'CmdOrCtrl+A', registerAccelerator: false })
    selectAll?.click?.()
    expect(sent).toEqual(['selectAll'])
    // The others are the system's own, as before.
    const roles = items.flatMap((item) => (item.role ? [item.role] : []))
    expect(roles).toEqual(
      on === 'darwin'
        ? ['cut', 'copy', 'paste', 'pasteAndMatchStyle']
        : ['cut', 'copy', 'paste']
    )
  })

  it.each(['win32', 'linux', 'darwin'])('asks the page to undo, redo and delete, which the system cannot do in the editor (%s)', async (on) => {
    focused = {}
    const { items, sent } = await editMenu(on)
    const item = (label: string): Item | undefined => items.find((each) => each.label === label)
    expect(item('Undo')).toMatchObject({ accelerator: 'CmdOrCtrl+Z', registerAccelerator: false })
    expect(item('Redo')).toMatchObject({ accelerator: on === 'win32' ? 'Ctrl+Y' : 'CmdOrCtrl+Shift+Z', registerAccelerator: false })
    for (const label of ['Undo', 'Redo', 'Delete']) item(label)?.click?.()
    expect(sent).toEqual(['undo', 'redo', 'delete'])
  })

  it('leaves Cmd+A and Cmd+Z in a macOS dialog to the dialog', async () => {
    focused = null
    const { items, sent } = await editMenu('darwin')
    for (const label of ['Select All', 'Undo', 'Redo', 'Delete']) items.find((item) => item.label === label)?.click?.()
    expect(sentToFirst.mock.calls).toEqual([['selectAll:'], ['undo:'], ['redo:'], ['delete:']])
    expect(sent).toEqual([])
  })
})

describe('Execute in the Query menu', () => {
  it.each(platforms)('says on macOS whether it was its key, which is for Object Explorer while the keyboard is there (%s)', async (on) => {
    const { menu, sent } = await menuOn(on)
    const execute = item(named(menu, 'Query'), 'Execute')
    expect(execute).toMatchObject({ accelerator: 'F5', registerAccelerator: false })
    execute.click!(undefined, {}, { triggeredByAccelerator: true })
    execute.click!(undefined, {}, { triggeredByAccelerator: false })
    execute.click!()
    expect(sent).toEqual([on === 'darwin' ? 'executeOrRefresh' : 'execute', 'execute', 'execute'])
  })
})

describe('the View menu', () => {
  it.each(platforms)('moves the keyboard between the panes, and has Tab leave the editor (%s)', async (on) => {
    const { menu, sent } = await menuOn(on)
    const view = named(menu, 'View')
    expect(item(view, 'Next Pane')).toMatchObject({ accelerator: 'F6', registerAccelerator: false })
    expect(item(view, 'Previous Pane')).toMatchObject({ accelerator: 'Shift+F6', registerAccelerator: false })
    expect(item(view, 'Tab Moves Focus')).toMatchObject({ type: 'checkbox', accelerator: 'Ctrl+Shift+M', registerAccelerator: false })
    for (const label of ['Next Pane', 'Previous Pane', 'Tab Moves Focus']) item(view, label).click!()
    expect(sent).toEqual(['nextPane', 'previousPane', 'toggleTabFocus'])
  })

  it('has Tab Moves Focus ticked as the page says it is', async () => {
    for (const tabMovesFocus of [true, false]) {
      const { menu } = await menuOn('win32', { ...nothing, tabMovesFocus })
      expect(item(named(menu, 'View'), 'Tab Moves Focus').checked).toBe(tabMovesFocus)
    }
  })
})

describe('how the editor shows a script, in the View menu', () => {
  it('has Word Wrap, ticked as the page says it is, and the size of the query text', async () => {
    for (const wordWrap of [true, false]) {
      const { menu, sent } = await menuOn('win32', { ...nothing, wordWrap })
      const view = named(menu, 'View')
      expect(item(view, 'Word Wrap')).toMatchObject({ type: 'checkbox', checked: wordWrap, accelerator: 'Alt+Z', registerAccelerator: false })
      item(view, 'Word Wrap').click!()
      const sizes = item(view, 'Query Text Size').submenu!
      for (const label of ['Larger', 'Smaller', 'Normal']) item(sizes, label).click!()
      expect(sent).toEqual(['toggleWordWrap', 'largerText', 'smallerText', 'normalText'])
    }
  })

  it('gives Word Wrap no key on macOS, where Option+Z types a letter', async () => {
    const wrap = item(named((await menuOn('darwin')).menu, 'View'), 'Word Wrap')
    expect(wrap.type).toBe('checkbox')
    expect(wrap.accelerator).toBeUndefined()
  })

  it('says of the zoom that it is that of the whole window', async () => {
    const view = named((await menuOn('win32')).menu, 'View')
    const zooms = view.filter((each) => /zoom/i.test(each.role ?? '') && each.visible !== false)
    expect(zooms.map((each) => each.label!.replace('&', ''))).toEqual(['Zoom Window In', 'Zoom Window Out', 'Reset Window Zoom'])
  })
})

describe('the zoom of the whole window', () => {
  it.each(platforms)('has the keys of browsers too, on items that are not shown (%s)', async (on) => {
    const view = named((await menuOn(on)).menu, 'View')
    const hidden = view.filter((each) => each.visible === false)
    // Each is registered: the page does nothing with these keys.
    expect(hidden.map(({ role, accelerator, registerAccelerator }) => [role, accelerator, registerAccelerator])).toEqual([
      ['zoomIn', 'CmdOrCtrl+=', undefined],
      ['zoomIn', 'CmdOrCtrl+numadd', undefined],
      ['zoomOut', 'CmdOrCtrl+numsub', undefined],
      ['resetZoom', 'CmdOrCtrl+num0', undefined]
    ])
  })
})

describe('the Query menu', () => {
  it('runs the script, or the statement the cursor is in, by the keys it shows', async () => {
    const { menu, sent } = await menuOn('win32')
    const query = named(menu, 'Query')
    expect(item(query, 'Execute Statement')).toMatchObject({ accelerator: 'CmdOrCtrl+Enter', registerAccelerator: false })
    item(query, 'Execute').click!()
    item(query, 'Execute Statement').click!()
    expect(sent).toEqual(['execute', 'executeStatement'])
  })
})

describe('the Help menu', () => {
  it('has the shortcuts, the documentation and the folder of the log', async () => {
    const { menu, sent, logs } = await menuOn('win32')
    const help = named(menu, 'help')
    item(help, 'Keyboard Shortcuts').click!()
    expect(sent).toEqual(['showShortcuts'])
    item(help, 'Documentation').click!()
    expect(opened).toEqual(['https://github.com/lab1702/queryworkshop/blob/main/docs/guide.md'])
    item(help, 'Coming from SQL Server').click!()
    const [, section] = opened[1].split('#')
    // GitHub's name for a heading: in lower case, with - for the blanks.
    const headings = [...readFileSync(join(__dirname, '../docs/guide.md'), 'utf8').matchAll(/^## (.+?)\r?$/gm)]
    expect(headings.map((heading) => heading[1].toLowerCase().replaceAll(' ', '-'))).toContain(section)
    item(help, 'Open Log Folder').click!()
    expect(logs()).toBe(1)
  })
})

describe('a problem report', () => {
  it('names the version and the system, says where the log is, and has nothing of the user', async () => {
    const { problemReportUrl, systemName } = await import('../src/main/problemReport')
    const url = new URL(problemReportUrl('https://github.com/lab1702/queryworkshop', '1.2.3'))
    expect(url.origin + url.pathname).toBe('https://github.com/lab1702/queryworkshop/issues/new')
    expect([...url.searchParams.keys()]).toEqual(['body'])
    const body = url.searchParams.get('body')!
    expect(body).toContain(`Query Workshop 1.2.3 on ${systemName()}`)
    expect(body).toContain('Help > Open Log Folder')
    expect(systemName()).toMatch(/^(Windows|macOS|Linux) \S+ \((x64|arm64)\)$/)
    const { homedir, hostname, userInfo } = await import('node:os')
    for (const own of [homedir(), userInfo().username, hostname()]) expect(body.toLowerCase()).not.toContain(own.toLowerCase())
  })
})

it('what the page asks the Help menu to open is one of its items, or nothing', async () => {
  await menuOn('win32')
  const { openHelp } = await import('../src/main/menu')
  let logs = 0
  for (const page of ['downloads', 'logFolder', 'https://example.com', 'toString', null, { page: 'downloads' }]) openHelp(page, () => void logs++)
  expect(opened).toEqual(['https://github.com/lab1702/queryworkshop/releases'])
  expect(logs).toBe(1)
})

describe('the letters items are found by', () => {
  /** What the items with a role are called, which Electron names. */
  const roles: Record<string, string> = {
    cut: 'Cut',
    copy: 'Copy',
    paste: 'Paste',
    togglefullscreen: 'Toggle Full Screen',
    toggleDevTools: 'Toggle Developer Tools'
  }
  const marked = (label: string): string | undefined => /(?:^|[^&])(?:&&)*&([^&])/.exec(label)?.[1].toLowerCase()

  // An item with no letter marked is found by its first one, but only while no other has that marked.
  it.each(['win32', 'linux'] as const)('are not taken from an item that has none marked by one that has (%s)', async (on) => {
    const { menu } = await menuOn(on)
    for (const { label, role, submenu } of menu) {
      const labels = submenu!.flatMap((each) => each.label ?? roles[each.role!] ?? [])
      const own = labels.flatMap((each) => marked(each) ?? [])
      const firsts = labels.filter((each) => !marked(each)).map((each) => each[0].toLowerCase())
      expect({ menu: label ?? role, taken: own.filter((letter) => firsts.includes(letter)) }).toEqual({ menu: label ?? role, taken: [] })
    }
  })
})

describe('the menu bar', () => {
  it.each(['win32', 'linux'] as const)('has a letter for each of its menus, so that Alt and the letter open it (%s)', async (on) => {
    const { menu } = await menuOn(on)
    expect(menu.map(({ label }) => label)).toEqual(['&File', '&Edit', '&Query', '&View', '&Help'])
  })
})

describe('the letters of the menus', () => {
  /** The menu as it is built on a platform, with ten files on the recent list. */
  async function menuWithRecent(on: NodeJS.Platform): Promise<Item[]> {
    const recent = Array.from({ length: 10 }, (_, index) => `C:\\scripts\\q&${index}.sql`)
    return (await menuOn(on, { ...nothing, recent })).menu
  }

  /** The letter an & marks in a label, or null. A doubled & is an & and marks nothing. */
  const letterOf = (label: string): string | null => /(?:^|[^&])(?:&&)*&([^&])/.exec(label)?.[1].toLowerCase() ?? null

  /** Every menu whose items have letters, with each item's letter. */
  function letters(items: Item[], name: string, found: Map<string, string[]> = new Map()): Map<string, string[]> {
    found.set(
      name,
      items.flatMap((item) => (item.label && letterOf(item.label) ? [letterOf(item.label)!] : []))
    )
    for (const item of items) if (item.submenu) letters(item.submenu, item.label ?? '?', found)
    return found
  }

  it.each<NodeJS.Platform>(['win32', 'linux', 'darwin'])('give each item of a menu a letter of its own on %s', async (on) => {
    for (const [menu, marked] of letters(await menuWithRecent(on), 'menu bar')) {
      expect({ menu, marked: marked.filter((letter, index) => marked.indexOf(letter) !== index) }).toEqual({ menu, marked: [] })
    }
  })

  it('keep R for Open Recent and give Open Database Read-Only a letter no other File item has', async () => {
    const file = (await menuWithRecent('win32')).find((menu) => menu.label === '&File')!.submenu!
    expect(file.map((item) => item.label).filter(Boolean)).toContain('Open &Recent')
    expect(file.map((item) => item.label)).toContain('Open Database Read-Onl&y…')
  })
})
