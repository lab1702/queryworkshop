// Which command each shortcut is, on Windows and Linux and on macOS.
import { describe, expect, it } from 'vitest'
import { commandForKey, editorKey, statementKeyInTextBox } from '../src/renderer/src/commandKeys'

const none = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }
/** A key as the browser tells of it: what it makes, where it is, and the number it has had since before either. */
interface Key {
  key: string
  code: string
  keyCode: number
}
/** A key of the US layout, by what it makes. */
const us = (key: string): Key =>
  key === '/'
    ? { key, code: 'Slash', keyCode: 191 }
    : { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, keyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0 }
/** What a key does with the keys held that `held` names: `mod` is Ctrl, or Cmd on a Mac. */
const pressed = (key: string | Key, held: string, mac: boolean, command = commandForKey): string | null => {
  const names = held.split(' ')
  const event = {
    ...none,
    ...(typeof key === 'string' ? us(key) : key),
    shiftKey: names.includes('shift'),
    altKey: names.includes('alt'),
    ctrlKey: names.includes('ctrl') || (names.includes('mod') && !mac),
    metaKey: names.includes('meta') || (names.includes('mod') && mac)
  }
  return command(event as KeyboardEvent, mac)
}

describe('the shortcuts', () => {
  it('are those of SSMS on every platform, with Cmd for Ctrl on macOS', () => {
    for (const mac of [false, true]) {
      expect(pressed('F5', '', mac)).toBe('executeOrRefresh')
      expect(pressed('Enter', 'mod', mac)).toBe('executeStatement')
      expect(pressed('e', 'mod', mac)).toBe('execute')
      expect(pressed('l', 'mod', mac)).toBe('estimatedPlan')
      expect(pressed('r', 'mod', mac)).toBe('toggleResults')
      expect(pressed('n', 'mod', mac)).toBe('newQuery')
      expect(pressed('o', 'mod', mac)).toBe('openFile')
      expect(pressed('s', 'mod', mac)).toBe('saveFile')
      expect(pressed('S', 'mod shift', mac)).toBe('saveFileAs')
      expect(pressed('T', 'mod shift', mac)).toBe('reopenQuery')
      expect(pressed('F4', 'mod', mac)).toBe('closeQuery')
      expect(pressed('F', 'shift alt', mac)).toBe('format')
      expect(pressed('Pause', 'alt', mac)).toBe('cancel')
      expect(pressed('F6', '', mac)).toBe('nextPane')
      expect(pressed('F6', 'shift', mac)).toBe('previousPane')
      // Where the menu does not have them on Cmd, or not at all.
      expect(pressed('w', 'mod', mac)).toBe(mac ? null : 'closeQuery')
      expect(pressed('u', 'mod', mac)).toBe(mac ? null : 'chooseDatabase')
      // Ctrl+Tab is the same key everywhere.
      expect(pressed('Tab', 'ctrl', mac)).toBe('nextQuery')
      expect(pressed('Tab', 'ctrl shift', mac)).toBe('previousQuery')
    }
  })

  it('leave Cmd+M on macOS to the window, which it minimizes, and take Shift with it there', () => {
    expect(pressed('m', 'mod', false)).toBe('toggleActualPlan')
    expect(pressed('m', 'mod', true)).toBeNull()
    expect(pressed('M', 'mod shift', true)).toBe('toggleActualPlan')
    // Elsewhere that is the key of Tab Moves Focus.
    expect(pressed('M', 'mod shift', false)).toBe('toggleTabFocus')
  })

  it('have Alt+Z for Word Wrap, but not for a key that types a character with it, nor on macOS', () => {
    const zKey = (key: string): Key => ({ key, code: 'KeyZ', keyCode: 90 })
    // Greek and Cyrillic have their own letter there without Alt.
    for (const key of ['z', 'Z', 'ζ', 'я', 'ผ']) expect(pressed(zKey(key), 'alt', false), key).toBe('toggleWordWrap')
    for (const held of ['', 'shift alt', 'ctrl alt', 'mod']) expect(pressed('z', held, false), held).not.toBe('toggleWordWrap')
    for (const key of ['ż', 'Ż', 'æ', '«']) expect(pressed(zKey(key), 'alt', false), key).toBeNull()
    const altGr = { ...none, ...zKey('z'), altKey: true, getModifierState: (name: string) => name === 'AltGraph' }
    expect(commandForKey(altGr as unknown as KeyboardEvent, false)).toBeNull()
    // Option+Z is ż on the Polish keyboard, Ω on the US one and ¥ on the German.
    for (const key of ['ż', 'Ω', '¥', 'z']) expect(pressed(zKey(key), 'alt', true), key).toBeNull()
  })

  it('are no others: not a key alone, nor one with the key of the other platform or something more held', () => {
    expect(pressed('n', '', false)).toBeNull()
    expect(pressed('n', 'meta', false)).toBeNull()
    expect(pressed('n', 'ctrl', true)).toBeNull()
    expect(pressed('n', 'mod alt', false)).toBeNull()
    expect(pressed('F5', 'shift', false)).toBeNull()
    expect(pressed('Tab', '', false)).toBeNull()
  })
})

describe('the keys the editor acts on itself', () => {
  it('are known, so that the menu of macOS does not do the same once more', () => {
    const key = (name: string, held: string, mac: boolean): string | null => pressed(name, held, mac, editorKey)
    for (const mac of [false, true]) {
      expect(key('z', 'mod', mac)).toBe('undo')
      expect(key('f', 'mod', mac)).toBe('find')
      expect(key('/', 'mod', mac)).toBe('toggleComment')
      expect(key('U', 'mod shift', mac)).toBe('upperCase')
      expect(key('L', 'mod shift', mac)).toBe('lowerCase')
      expect(key('l', 'mod', mac)).toBeNull()
      expect(key('g', 'ctrl', mac)).toBe('goToLine')
      expect(key('M', 'ctrl shift', mac)).toBe('toggleTabFocus')
      expect(key('f', '', mac)).toBeNull()
      expect(key('F5', '', mac)).toBeNull()
    }
    expect(key('h', 'mod', false)).toBe('replace')
    expect(key('f', 'mod alt', true)).toBe('replace')
    expect(key('h', 'mod', true)).toBeNull()
    expect(key('g', 'meta', true)).toBeNull()
  })
})

describe('Ctrl+Enter', () => {
  it('is left to the boxes the editor opens, such as that of Replace', () => {
    const from = (box: boolean, mac: boolean): string | null => {
      const target = { closest: (selector: string) => (box === selector.includes('.editor-widget') ? {} : null) }
      return pressed('Enter', 'mod', mac, (event, onMac) => commandForKey(Object.assign({}, event, { target }) as KeyboardEvent, onMac))
    }
    for (const mac of [false, true]) expect([from(false, mac), from(true, mac)]).toEqual(['executeStatement', null])
    expect(pressed('Enter', 'mod shift', false)).toBeNull()
    expect(pressed('Enter', '', false)).toBeNull()
  })
})

describe('Ctrl+Enter in a text box of the page', () => {
  /** An element inside those that the selectors name. */
  const inside = (...around: string[]) => ({ closest: (selector: string) => (around.some((each) => selector.split(', ').includes(each)) ? {} : null) })
  const key = <T>(target: object, held: string, mac: boolean, ask: (event: KeyboardEvent, mac: boolean) => T): T => {
    let said: T
    pressed('Enter', held, mac, (event, onMac) => {
      said = ask(Object.assign({}, event, { target }) as KeyboardEvent, onMac)
      return null
    })
    return said!
  }

  it('runs no statement, and is known for the menu of macOS not to either', () => {
    for (const mac of [false, true]) {
      for (const box of [inside('input'), inside('textarea'), inside('textarea', '.monaco-editor', '.monaco-editor .editor-widget')]) {
        expect(key(box, 'mod', mac, commandForKey)).toBeNull()
        expect(key(box, 'mod', mac, statementKeyInTextBox)).toBe(true)
        expect(key(box, '', mac, statementKeyInTextBox)).toBe(false)
      }
      // The script is a text box too, and a grid is none.
      for (const place of [inside('textarea', '.monaco-editor'), inside('.grid')]) {
        expect(key(place, 'mod', mac, commandForKey)).toBe('executeStatement')
        expect(key(place, 'mod', mac, statementKeyInTextBox)).toBe(false)
      }
    }
  })
})

describe('the keys the Edit and View menus show for the editor', () => {
  /** What a key is for when it is pressed on something in the editor, or on something that is not. */
  const at = (inEditor: boolean, name: string | Key, held: string, mac: boolean): string | null => {
    const target = { closest: (selector: string) => (inEditor && selector === '.monaco-editor' ? {} : null) }
    return pressed(name, held, mac, (event, onMac) => commandForKey(Object.assign({}, event, { target }) as KeyboardEvent, onMac))
  }

  it('are for those items wherever else the keyboard is', () => {
    for (const mac of [false, true]) {
      expect(at(false, 'f', 'mod', mac)).toBe('find')
      expect(at(false, '/', 'mod', mac)).toBe('toggleComment')
      expect(at(false, 'U', 'mod shift', mac)).toBe('upperCase')
      expect(at(false, 'L', 'mod shift', mac)).toBe('lowerCase')
      expect(at(false, 'g', 'ctrl', mac)).toBe('goToLine')
      expect(at(false, 'M', 'ctrl shift', mac)).toBe('toggleTabFocus')
    }
    expect(at(false, 'h', 'mod', false)).toBe('replace')
    expect(at(false, 'f', 'mod alt', true)).toBe('replace')
    // Cmd+H hides the app on macOS, and Cmd+G finds the next match.
    expect(at(false, 'h', 'mod', true)).toBeNull()
    expect(at(false, 'g', 'meta', true)).toBeNull()
  })

  it('are left to the editor in it, which does them itself, and so are Undo and Redo everywhere', () => {
    for (const mac of [false, true]) {
      for (const [name, held] of [
        ['f', 'mod'],
        ['/', 'mod'],
        ['g', 'ctrl'],
        ['M', 'ctrl shift'],
        ['h', 'mod'],
        ['U', 'mod shift'],
        ['L', 'mod shift'],
        ['f', 'mod alt']
      ]) {
        expect([name, held, at(true, name, held, mac)]).toEqual([name, held, null])
      }
      expect(at(false, 'z', 'mod', mac)).toBeNull()
      expect(at(false, 'Z', 'mod shift', mac)).toBeNull()
    }
  })
})

describe('a slash that is not the key Monaco comments a line with', () => {
  const NUMBER_PAD = { key: '/', code: 'NumpadDivide', keyCode: 111 }
  /** On a German layout the slash is Shift+7, and Monaco comments with the key that makes # there. */
  const SHIFT_SEVEN = { key: '/', code: 'Digit7', keyCode: 55 }
  const HASH = { key: '#', code: 'Backslash', keyCode: 191 }
  const anywhere = (key: Key, held: string, mac: boolean): (string | null)[] => {
    const target = (inEditor: boolean) => ({ closest: (selector: string) => (inEditor && selector === '.monaco-editor' ? {} : null) })
    return [
      pressed(key, held, mac, editorKey),
      ...[true, false].map((inEditor) =>
        pressed(key, held, mac, (event, onMac) => commandForKey(Object.assign({}, event, { target: target(inEditor) }) as KeyboardEvent, onMac))
      )
    ]
  }

  it('does nothing in the editor, and so nothing out of it either', () => {
    for (const mac of [false, true]) {
      expect(anywhere(NUMBER_PAD, 'mod', mac)).toEqual([null, null, null])
      expect(anywhere(SHIFT_SEVEN, 'mod shift', mac)).toEqual([null, null, null])
      // The key Monaco does comment with is left to it in the editor, and does the same out of it.
      expect(anywhere(HASH, 'mod', mac)).toEqual(['toggleComment', null, 'toggleComment'])
    }
  })
})
