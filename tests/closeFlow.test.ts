// Closing the window and quitting: what is asked, what is waited for, and in which order.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CLOSE_ANSWER_MS, createCloseFlow, drivesHoldTheEnd, MEMORY_CHECKBOX, NO_ANSWER_WARNING, NO_ENGINE_ANSWER_WARNING } from '../src/main/closeFlow'
import type { CloseFlow, CloseFlowParts } from '../src/main/closeFlow'
import { NO_RISKS } from '../src/shared/closing'
import type { CloseRisks } from '../src/shared/closing'
import { ENGINE_CLOSE_RISKS, ENGINE_CLOSE_RISKS_ANSWER } from '../src/shared/protocol'
import { EventEmitter } from 'node:events'
import { FakeDialogs, fakeEvent, FakeIpc, FakeWindow } from './mainFakes'

/** The engine: answers what closing would lose with `risks`, or not at all while that is null. */
class FakeEngine extends EventEmitter {
  risks: Partial<CloseRisks> | null = {}
  databases = 0
  memoryTables: CloseRisks['memoryTables'] = []
  asked = 0
  postMessage(message: unknown): void {
    const { type, id, quick } = message as { type: string; id: number; quick?: boolean }
    if (type !== ENGINE_CLOSE_RISKS) return
    if (!quick) this.asked++
    const { risks, databases, memoryTables } = this
    if (risks === null) return
    queueMicrotask(() => this.emit('message', { type: ENGINE_CLOSE_RISKS_ANSWER, id, ...(quick ? { databases, memoryTables } : risks) }))
  }
}

let done: string[]
/** Whether the user still wants to be asked about tables in memory. */
let asksAboutMemory: boolean
let window: FakeWindow | null
let engine: FakeEngine | null
let stopping: boolean
let ipc: FakeIpc
/** The buttons of the question before closing, in its order. */
const [CLOSE_ANYWAY, CANCEL] = [0, 1]

let dialogs: FakeDialogs
let flow: CloseFlow
/** What the page answers when asked; null is a page that is still starting, undefined one that hangs. */
let pageAnswer: Partial<CloseRisks> | null | undefined
let busy: { exports: boolean; parts: boolean; saves: boolean; open: number }
/** What is waited for while quitting, by name; each is over at once unless a test says otherwise. */
let waits: Record<'engine' | 'saves' | 'exports' | 'parts' | 'log', Promise<void>>

function make(platform: NodeJS.Platform = 'win32', changes: Partial<CloseFlowParts> = {}): CloseFlow {
  const wait = (what: keyof typeof waits) => (): Promise<void> => {
    done.push(`${what}: started`)
    return waits[what].then(() => void done.push(`${what}: over`))
  }
  return createCloseFlow({
    platform,
    window: () => window?.asWindow ?? null,
    showMessageBox: (_window, options) => dialogs.showMessageBox(_window, options),
    memoryQuestion: { asks: () => asksAboutMemory, stop: () => void (asksAboutMemory = false) },
    answers: ipc.asIpc,
    engine: { current: () => engine, stopping: () => stopping, stop: wait('engine'), hurry: () => void done.push('engine: hurried') },
    exports: {
      exportsOpenCount: () => busy.open,
      exportsBusy: () => busy.exports,
      exportsAbandoned: wait('exports'),
      removingEngineParts: () => busy.parts,
      enginePartsRemoved: wait('parts'),
      removeUnfinishedNow: () => void done.push('unfinished removed')
    },
    saves: { savesBusy: () => busy.saves, savesEnded: wait('saves') },
    flushStorage: () => void done.push('storage flushed'),
    log: { write: () => undefined, flushed: wait('log') },
    quit: () => void done.push('quit'),
    ...changes
  })
}

const settle = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  done = []
  asksAboutMemory = true
  window = new FakeWindow((what) => void done.push(what))
  engine = new FakeEngine()
  stopping = false
  ipc = new FakeIpc()
  dialogs = new FakeDialogs()
  dialogs.response = CANCEL
  pageAnswer = {}
  busy = { exports: false, parts: false, saves: false, open: 0 }
  const over = Promise.resolve()
  waits = { engine: over, saves: over, exports: over, parts: over, log: over }
  const page = window.webContents
  page.send = (...message) => {
    page.sent.push(message)
    if (pageAnswer !== undefined) queueMicrotask(() => ipc.emit('app:closeRisks', { sender: page }, message[1], pageAnswer))
  }
  flow = make()
})
afterEach(() => void vi.useRealTimers())

/** What the user was asked, line by line, each time. */
const asked = (): string[][] => dialogs.boxes.map((box) => box.detail!.split('\n'))
const RUNNING = '1 query window is running a query. It will be cancelled.'
const TRANSACTION = '1 query window has an open transaction. It will be rolled back.'

describe('what is asked before the app closes', () => {
  it('is nothing when nothing would be lost', async () => {
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(dialogs.boxes).toEqual([])
    expect(done.at(-1)).toBe('quit')
    expect(flow.quitting()).toBe(true)
  })

  it('is what the page says would be lost, and Cancel keeps the app as it was', async () => {
    pageAnswer = { ...NO_RISKS, running: 1 }
    const event = fakeEvent()
    flow.beforeQuit(event)
    await settle()
    expect(event.prevented).toBe(true)
    expect(asked()).toEqual([[RUNNING]])
    expect(dialogs.boxes[0]).toMatchObject({ buttons: ['Close Anyway', 'Cancel'], defaultId: 1, cancelId: 1 })
    expect(done).toEqual([])
    expect(flow.leaving()).toBe(false)

    // Asked again the next time, and Close Anyway goes on without asking twice.
    dialogs.response = CLOSE_ANYWAY
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(asked()).toHaveLength(2)
    expect(done.at(-1)).toBe('quit')
  })

  it('is whether the tables in memory can go, until the user says not to ask about them again', async () => {
    engine!.memoryTables = [{ database: 'memory', tables: 2 }]
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(asked()[0][0]).toMatch(/^The memory database has 2 tables, which are lost/)
    expect(dialogs.boxes[0].checkboxLabel).toBe(MEMORY_CHECKBOX)
    expect(done).toEqual([])
    // Ticked, but the app stays open: the user may be going to save them.
    dialogs.checked = true
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(asksAboutMemory).toBe(true)
    dialogs.response = CLOSE_ANYWAY
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(asksAboutMemory).toBe(false)
    expect(done.at(-1)).toBe('quit')

    flow = make()
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(dialogs.boxes).toHaveLength(3)
    // What else would be lost is still asked about, with no box to tick.
    pageAnswer = { ...NO_RISKS, running: 1 }
    flow = make()
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(asked()[3]).toEqual([RUNNING])
    expect(dialogs.boxes[3].checkboxLabel).toBeUndefined()
  })

  it('is asked once however often closing is tried while the question is up', async () => {
    pageAnswer = { ...NO_RISKS, running: 1 }
    let answer = (_response: number): void => undefined
    flow = make('win32', {
      showMessageBox: (_window, options) => {
        dialogs.boxes.push(options)
        return new Promise((resolve) => (answer = (response) => resolve({ response })))
      }
    })
    flow.beforeQuit(fakeEvent())
    await settle()
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(dialogs.boxes).toHaveLength(1)
    answer(CLOSE_ANYWAY)
    await settle()
    expect(done.filter((what) => what === 'quit')).toHaveLength(1)
  })

  it('counts the results that go to a file through the main process, and the databases only the engine knows of', async () => {
    busy.open = 1
    engine!.databases = 1
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(asked()).toEqual([
      [
        'Results are being saved to a file. The file will not be written.',
        'A database file is being opened or closed. Query Workshop cannot stop that part-way, so it finishes it before it quits, which can take a while.'
      ]
    ])
  })

  it('brings a minimized window back to ask in it', async () => {
    window!.minimized = true
    pageAnswer = { ...NO_RISKS, transactions: 1 }
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(window!.done).toEqual(['restore'])
    expect(asked()).toEqual([[TRANSACTION]])
  })

  it('does not take a page that does not answer in time for one with nothing at risk', async () => {
    pageAnswer = undefined
    flow.beforeQuit(fakeEvent())
    await settle(CLOSE_ANSWER_MS - 1)
    expect(dialogs.boxes).toEqual([])
    await settle(1)
    expect(asked()).toEqual([[NO_ANSWER_WARNING]])
    // Nothing is left listening for the answer.
    expect(ipc.listenerCount('app:closeRisks')).toBe(0)
    expect(window!.webContents.eventNames()).toEqual([])
  })

  it('takes only the answer of its own page to its own question', async () => {
    pageAnswer = undefined
    flow.beforeQuit(fakeEvent())
    await settle()
    const [[, question]] = window!.webContents.sent as [string, number][]
    ipc.emit('app:closeRisks', { sender: {} }, question, NO_RISKS)
    ipc.emit('app:closeRisks', { sender: window!.webContents }, question + 1, NO_RISKS)
    await settle()
    expect(done).toEqual([])
    ipc.emit('app:closeRisks', { sender: window!.webContents }, question, NO_RISKS)
    await settle()
    expect(done.at(-1)).toBe('quit')
  })
})

describe('what the engine is asked where the page cannot say what closing would lose', () => {
  beforeEach(() => void (engine!.risks = { transactions: 1 }))

  it.each([
    ['has crashed', () => void (window!.webContents.crashed = true)],
    ['is loading', () => void (window!.webContents.loading = true)],
    ['is still starting, and answers that it does not know', () => void (pageAnswer = null)]
  ])('is everything when the page %s', async (_what, set) => {
    set()
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(engine!.asked).toBe(1)
    expect(asked()[0]).toEqual([TRANSACTION])
  })

  it('is everything when the page crashes while it is asked', async () => {
    pageAnswer = undefined
    flow.beforeQuit(fakeEvent())
    await settle()
    window!.webContents.emit('render-process-gone')
    await settle()
    expect(asked()).toEqual([[TRANSACTION]])
  })

  it('is the transactions when the page does not know them yet, and what else the page has is said too', async () => {
    pageAnswer = { ...NO_RISKS, unsaved: ['big.sql'], transactionsUnknown: true }
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(asked()).toEqual([
      [TRANSACTION, 'Changes that are too large to keep between sessions will be lost: big.sql. Save them to a file first.']
    ])
  })

  it('is not asked when the page can say', async () => {
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(engine!.asked).toBe(0)
    expect(dialogs.boxes).toEqual([])
  })

  it('is said not to be known when the engine does not answer either', async () => {
    engine!.risks = null
    pageAnswer = { ...NO_RISKS, transactionsUnknown: true }
    flow.beforeQuit(fakeEvent())
    await settle(CLOSE_ANSWER_MS)
    expect(asked()).toEqual([[NO_ENGINE_ANSWER_WARNING]])
  })

  it('is nothing when no engine runs, or it is shutting down already', async () => {
    window!.webContents.crashed = true
    stopping = true
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(dialogs.boxes).toEqual([])
    expect(done.at(-1)).toBe('quit')
  })
})

describe('quitting', () => {
  it.each(['engine', 'saves', 'exports'] as const)('hides the window at once, and ends only when all is done, the %s last', async (last) => {
    const release: Record<string, () => void> = {}
    for (const what of ['engine', 'saves', 'exports', 'parts', 'log'] as const) {
      waits[what] = new Promise((resolve) => (release[what] = resolve))
    }
    flow.beforeQuit(fakeEvent())
    expect(flow.leaving()).toBe(false)
    await settle()
    // The window is hidden, and the engine told, without waiting for a drive that may never answer.
    expect(done).toEqual(['exports: started', 'saves: started', 'storage flushed', 'hide', 'engine: started'])
    expect(flow.leaving()).toBe(true)
    expect(flow.quitting()).toBe(false)
    for (const what of ['engine', 'saves', 'exports'] as const) if (what !== last) release[what]()
    await settle()
    expect(done).not.toContain('parts: started')
    release[last]()
    await settle()
    // The engine has let go of the file it was writing by now.
    expect(done).toContain('parts: started')
    release.parts()
    await settle()
    expect(done).not.toContain('quit')
    release.log()
    await settle()
    expect(done.at(-1)).toBe('quit')
    expect(flow.quitting()).toBe(true)

    // The app's own quit comes back here, and goes through.
    const event = fakeEvent()
    flow.beforeQuit(event)
    expect(event.prevented).toBe(false)
  })

  it('waits for the saves only once the user has had the chance to say no', async () => {
    pageAnswer = { ...NO_RISKS, running: 1 }
    flow.beforeQuit(fakeEvent())
    await settle()
    // Cancel: no save was refused, and the engine goes on.
    expect(done).toEqual([])
  })

  it('goes through at once with no window, no engine and nothing under way', () => {
    window = null
    engine = null
    const event = fakeEvent()
    flow.beforeQuit(event)
    expect(event.prevented).toBe(false)
    expect(flow.quitting()).toBe(true)
  })

  it.each(['exports', 'parts', 'saves'] as const)('waits with no window and no engine too while there are %s under way', async (what) => {
    window = null
    engine = null
    busy[what] = true
    const event = fakeEvent()
    flow.beforeQuit(event)
    expect(event.prevented).toBe(true)
    await settle()
    expect(done.at(-1)).toBe('quit')
  })

  it('ends the app whatever goes wrong on the way', async () => {
    waits.engine = Promise.reject(new Error('broken'))
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(done.at(-1)).toBe('quit')
    expect(flow.quitting()).toBe(true)
  })

  it('ends the process outright where a file system call still waits for a drive, but for Windows, which does not wait', () => {
    expect(drivesHoldTheEnd('linux', ['Timeout', 'FSReqPromise'])).toBe(true)
    expect(drivesHoldTheEnd('darwin', ['FSReqCallback'])).toBe(true)
    expect(drivesHoldTheEnd('linux', ['Timeout'])).toBe(false)
    expect(drivesHoldTheEnd('win32', ['FSReqPromise'])).toBe(false)
  })
})

describe('closing the window', () => {
  it.each<NodeJS.Platform>(['win32', 'linux'])('quits the app on %s, and the window stays until then', async (platform) => {
    flow = make(platform)
    const event = fakeEvent()
    flow.windowClosing(window!.asWindow, event)
    expect(event.prevented).toBe(true)
    expect(done).toEqual(['quit'])
  })

  it('closes only the window on macOS, once nothing is at risk or the user has said so', async () => {
    flow = make('darwin')
    pageAnswer = { ...NO_RISKS, running: 1 }
    const event = fakeEvent()
    flow.windowClosing(window!.asWindow, event)
    await settle()
    expect(event.prevented).toBe(true)
    expect(done).toEqual([])

    dialogs.response = CLOSE_ANYWAY
    flow.windowClosing(window!.asWindow, fakeEvent())
    await settle()
    expect(done).toEqual(['close'])
    // Closed by the app itself, it goes.
    const again = fakeEvent()
    flow.windowClosing(window!.asWindow, again)
    expect(again.prevented).toBe(false)
    expect(dialogs.boxes).toHaveLength(2)

    // The next window is asked about for itself.
    flow.windowMade()
    const next = fakeEvent()
    flow.windowClosing(window!.asWindow, next)
    expect(next.prevented).toBe(true)
  })

  it('is let through once the app is quitting', async () => {
    flow.beforeQuit(fakeEvent())
    await settle()
    const event = fakeEvent()
    flow.windowClosing(window!.asWindow, event)
    expect(event.prevented).toBe(false)
  })
})

describe('a page that has crashed', () => {
  beforeEach(() => {
    window!.webContents.crashed = true
    // Reload, the first button of the offer.
    dialogs.response = 0
  })

  it('is loaded again on Reload, and its window closed on Close', async () => {
    await flow.recoverPage(window!.asWindow)
    expect(dialogs.boxes[0]).toMatchObject({ buttons: ['Reload', 'Close'], defaultId: 0, cancelId: 1 })
    expect(window!.webContents.reloads).toBe(1)
    dialogs.response = 1
    await flow.recoverPage(window!.asWindow)
    expect(window!.done).toEqual(['close'])
  })

  it('has one offer up at a time', async () => {
    dialogs.meanwhile = () => void flow.recoverPage(window!.asWindow)
    await flow.recoverPage(window!.asWindow)
    expect(dialogs.boxes).toHaveLength(1)
    // Another crash is offered again.
    dialogs.meanwhile = () => undefined
    await flow.recoverPage(window!.asWindow)
    expect(dialogs.boxes).toHaveLength(2)
  })

  it('is offered Reload again when closing is called off, so that the transaction can still be reached', async () => {
    engine!.risks = { transactions: 1 }
    // The first question is whether to close, and the second the offer.
    dialogs.meanwhile = () => void (dialogs.response = dialogs.boxes.length === 1 ? CANCEL : 0)
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(dialogs.boxes.map((box) => box.message)).toEqual([
      'Close Query Workshop?',
      'The Query Workshop window stopped working.'
    ])
    expect(window!.webContents.reloads).toBe(1)
  })

  it('is left alone once the app is quitting', async () => {
    flow.beforeQuit(fakeEvent())
    await settle()
    await flow.recoverPage(window!.asWindow)
    expect(dialogs.boxes).toEqual([])
  })
})

describe('a Windows session that ends', () => {
  it('is held back while the app quits as it always does', () => {
    const event = fakeEvent()
    flow.sessionMayEnd(event)
    expect(event.prevented).toBe(true)
    expect(done).toEqual(['quit'])
  })

  it('has the engine told and hurried before the files are removed, and asks nothing', async () => {
    pageAnswer = { ...NO_RISKS, running: 1 }
    flow.sessionEnds()
    // On a drive that has stopped answering, removing the files does not return.
    expect(done.filter((what) => what !== 'engine: over')).toEqual(['engine: started', 'engine: hurried', 'unfinished removed', 'quit'])
    expect(flow.leaving()).toBe(true)
    flow.beforeQuit(fakeEvent())
    await settle()
    expect(dialogs.boxes).toEqual([])
    expect(done.at(-1)).toBe('quit')
  })
})
