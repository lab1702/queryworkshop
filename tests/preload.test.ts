// The bridge between the page and the main process: what each call of the page's asks, and what it is told.
import { EventEmitter } from 'node:events'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { QueryWorkshopApi } from '../src/shared/protocol'

const electron = vi.hoisted(() => ({
  invoked: [] as unknown[][],
  sent: [] as unknown[][],
  answer: null as unknown,
  renderer: null as unknown as EventEmitter,
  exposed: {} as Record<string, unknown>
}))
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  electron.renderer = new EventEmitter()
  return {
    contextBridge: { exposeInMainWorld: (key: string, api: unknown) => void (electron.exposed[key] = api) },
    ipcRenderer: Object.assign(electron.renderer, {
      invoke: async (...args: unknown[]) => {
        electron.invoked.push(args)
        if (electron.answer instanceof Error) throw electron.answer
        return electron.answer
      },
      send: (...args: unknown[]) => void electron.sent.push(args)
    }),
    webUtils: { getPathForFile: () => '' }
  }
})

let api: QueryWorkshopApi
beforeAll(async () => {
  await import('../src/preload/index')
  api = electron.exposed.queryWorkshop as QueryWorkshopApi
})
afterAll(() => vi.doUnmock('electron'))
beforeEach(() => {
  electron.invoked.length = 0
  electron.sent.length = 0
  electron.answer = null
})
const tell = (channel: string, ...args: unknown[]): boolean => electron.renderer.emit(channel, {}, ...args)

describe('what the page asks', () => {
  it('about a file that has changed is answered with what to do, and says whether a save did not finish', async () => {
    electron.answer = 'reload'
    await expect(api.confirmOverwrite('a.sql')).resolves.toBe('reload')
    await api.confirmOverwrite('a.sql', true)
    expect(electron.invoked).toEqual([['dialog:confirmOverwrite', 'a.sql', false], ['dialog:confirmOverwrite', 'a.sql', true]])
  })

  it('before a window with changes closes says whether an earlier save left the file incomplete', async () => {
    await api.confirmSave('a.sql', true)
    await api.confirmSave('a.sql')
    await api.confirmSave('a.sql', false, 'gone')
    await api.confirmSave('a.sql', false, 'emptied')
    expect(electron.invoked).toEqual([
      ['dialog:confirmSave', 'a.sql', true, undefined],
      ['dialog:confirmSave', 'a.sql', false, undefined],
      ['dialog:confirmSave', 'a.sql', false, 'gone'],
      ['dialog:confirmSave', 'a.sql', false, 'emptied']
    ])
  })

  it('and is refused comes back with only what went wrong', async () => {
    electron.answer = new Error("Error invoking remote method 'file:read': Error: The file is 80 MB.")
    await expect(api.readTextFile('a.sql')).rejects.toThrow(/^The file is 80 MB\.$/)
  })
})

it('the page says when Tab moves out of the editor, for the tick in the menu', () => {
  api.setTabMovesFocus(true)
  api.setTabMovesFocus(false)
  expect(electron.sent).toEqual([['menu:tabMovesFocus', true], ['menu:tabMovesFocus', false]])
})

it('the page asks for all of the window to be larger or smaller', () => {
  api.zoomWindow('in')
  expect(electron.sent).toEqual([['window:zoom', 'in']])
})

it('the page asks for what the Help menu opens', () => {
  api.openHelp('documentation')
  expect(electron.sent).toEqual([['help:open', 'documentation']])
})

it('the page says whether the editor wraps long lines, for the tick in the menu', () => {
  api.setWordWrap(true)
  expect(electron.sent).toEqual([['menu:wordWrap', true]])
})

describe('what the page is told', () => {
  it('has whether a screen reader is in use, asked for at once, until it stops listening', () => {
    const heard: boolean[] = []
    const stop = api.onScreenReader((on) => void heard.push(on))
    expect(electron.sent).toEqual([['screenReader:ask']])
    tell('app:screenReader', false)
    tell('app:screenReader', true)
    stop()
    tell('app:screenReader', false)
    expect(heard).toEqual([false, true])
  })

  it('has how the engine ended', () => {
    const heard: unknown[][] = []
    api.onEngineExited((...args) => void heard.push(args))
    tell('engine:exited', 'exit code 3221225477 (0xC0000005)')
    tell('engine:exited', 'exit code 1', 'asked')
    expect(heard).toEqual([['exit code 3221225477 (0xC0000005)', undefined], ['exit code 1', 'asked']])
  })

  it('tells a file the app was given to open from one picked from File > Open Recent', () => {
    const heard: unknown[][] = []
    const stop = api.onOpenRecent((...args) => void heard.push(args))
    tell('app:openRecent', 'a.duckdb')
    tell('app:openLaunched', 'b.duckdb')
    // A database that was read-only is opened so again only from the list.
    expect(heard).toEqual([['a.duckdb', false], ['b.duckdb', true]])
    stop()
    tell('app:openLaunched', 'c.duckdb')
    expect(heard).toHaveLength(2)
  })

  it('has why text did not get on the clipboard, and that it then did', () => {
    const heard: (string | null)[] = []
    const stop = api.onCopyProblem((why) => void heard.push(why))
    tell('clipboard:problem', 'held')
    tell('clipboard:problem', null)
    stop()
    tell('clipboard:problem', 'held')
    expect(heard).toEqual(['held', null])
  })

  it('has the commands of the menu, until it stops listening', () => {
    const heard: string[] = []
    const stop = api.onCommand((command) => void heard.push(command))
    tell('app:command', 'find')
    stop()
    tell('app:command', 'replace')
    expect(heard).toEqual(['find'])
  })
})

describe('the question of what closing would lose', () => {
  it('is always answered: with nothing known while the page starts, then with what it says', () => {
    tell('app:closing', 1)
    const risks = { running: 0, exporting: 0, transactions: 0, unsaved: ['big.sql'], transactionsUnknown: true as const }
    api.onCloseRequested(() => risks)
    tell('app:closing', 2)
    api.onCloseRequested(() => {
      throw new Error('broken')
    })
    tell('app:closing', 3)
    expect(electron.sent).toEqual([['app:closeRisks', 1, null], ['app:closeRisks', 2, risks], ['app:closeRisks', 3, null]])
  })
})
