// What the app does as its window closes, or the page in it crashes or is loaded again.
import { beforeEach, describe, expect, it } from 'vitest'
import { watchWindow } from '../src/main/windowEvents'
import { fakeEvent, FakeWindow } from './mainFakes'

let window: FakeWindow
let current: boolean
let done: string[]
let logged: string[]

beforeEach(() => {
  window = new FakeWindow()
  current = true
  done = []
  logged = []
  const note =
    (what: string) =>
    async (): Promise<void> =>
      void done.push(what)
  watchWindow(window.asWindow, {
    flow: {
      windowClosing: note('closing asked'),
      sessionMayEnd: note('session may end'),
      sessionEnds: note('session ends'),
      recoverPage: note('reload offered')
    },
    queue: { pageIsGone: note('messages wait'), windowClosed: note('messages dropped') },
    isCurrent: () => current,
    forget: () => {
      done.push('window forgotten')
      current = false
    },
    pageReplaced: note('page replaced'),
    abandonExports: note('saves ended'),
    stopEngine: note('engine stopped'),
    openExternal: async (url) => void done.push(`browser: ${url}`),
    log: (text) => void logged.push(text)
  })
})

describe('the window', () => {
  it('is shown once its page has something to show', () => {
    expect(window.done).toEqual([])
    window.emit('ready-to-show')
    expect(window.done).toEqual(['show'])
  })

  it('asks before it closes, and passes on what Windows says of its session', () => {
    window.emit('close', fakeEvent())
    window.emit('query-session-end', fakeEvent())
    window.emit('session-end')
    expect(done).toEqual(['closing asked', 'session may end', 'session ends'])
  })

  it('has the saves of its page ended and the engine stopped once it is closed', () => {
    window.emit('closed')
    expect(done).toEqual(['window forgotten', 'messages dropped', 'saves ended', 'engine stopped'])
  })

  it('that another has taken the place of does not take its messages along', () => {
    current = false
    window.emit('closed')
    expect(done).toEqual(['saves ended', 'engine stopped'])
  })
})

describe('the page', () => {
  it('that crashes is counted as gone, and Reload is offered', () => {
    window.webContents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 5 })
    expect(done).toEqual(['page replaced', 'messages wait', 'saves ended', 'reload offered'])
    expect(logged).toEqual(['The page is gone: oom, exit code 5.'])
  })

  it('that ended as it should has nothing to offer', () => {
    window.webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 })
    expect(done).toEqual(['page replaced', 'messages wait', 'saves ended'])
  })

  it('that is loaded again is another page, but not where only a place in it is gone to', () => {
    window.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    window.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    expect(done).toEqual([])
    window.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(done).toEqual(['page replaced', 'messages wait', 'saves ended'])
  })

  it('cannot go anywhere else, and opens web pages in the browser and nothing at all otherwise', () => {
    const away = fakeEvent()
    window.webContents.emit('will-navigate', away, 'https://example.com/')
    expect(away.prevented).toBe(true)
    const again = fakeEvent()
    window.webContents.emit('will-navigate', again, window.webContents.getURL())
    expect(again.prevented).toBe(false)
    for (const url of ['https://duckdb.org/', 'file:///C:/Windows/notepad.exe']) {
      expect(window.webContents.openHandler({ url })).toEqual({ action: 'deny' })
    }
    expect(done).toEqual(['browser: https://duckdb.org/'])
  })
})

it('that hangs is noted, and that it goes on again', () => {
  window.emit('unresponsive')
  window.emit('responsive')
  expect(logged).toEqual(['The window does not respond.', 'The window responds again.'])
})
