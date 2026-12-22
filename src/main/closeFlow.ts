/**
 * Closing the window and quitting the app: the page is asked what would be lost, the user is asked
 * once if anything would be, and everything that must happen before the app ends happens in order.
 * What it works on is given to it, so that it can be tested without a window.
 */
import type { BrowserWindow, IpcMainEvent, MessageBoxOptions } from 'electron'
import { closeWarnings, isCloseAnswer, NO_RISKS, readCloseRisks, withDatabases, withEngineRisks } from '../shared/closing'
import type { CloseRisks } from '../shared/closing'
import { askCloseRisks } from './engineStop'
import type { AskableProcess } from './engineStop'

/**
 * How long the page gets to say what is at risk. A page that has not answered by
 * then is not waited for: the user is asked instead, so a page that hangs cannot
 * keep the window open.
 */
export const CLOSE_ANSWER_MS = 2000

/**
 * What is said when the page did not answer in time. A page that is busy for a
 * moment answers late, and may still be running a query or have a transaction open.
 */
export const NO_ANSWER_WARNING =
  'Query Workshop is not responding, so it cannot say what closing would lose. A query that is running will be cancelled, and an open transaction rolled back.'

/**
 * What is said when the page answered but could not count the transactions, as just after a
 * reload, and the engine, which could, did not answer in time.
 */
export const NO_ENGINE_ANSWER_WARNING =
  'The database engine is not responding, so it cannot say which query windows have an open transaction. An open transaction will be rolled back.'

/** The box of the question that has it no longer ask about tables in memory. */
export const MEMORY_CHECKBOX = "Don't ask again about tables in memory"

type AnswerListener = (event: IpcMainEvent, ...args: unknown[]) => void

export interface CloseFlowParts {
  platform: NodeJS.Platform
  /** The window of the app, if it has one. */
  window(): BrowserWindow | null
  showMessageBox(window: BrowserWindow, options: MessageBoxOptions): Promise<{ response: number; checkboxChecked?: boolean }>
  /** Whether the user wants to be asked about tables in memory, and what has that stop. */
  memoryQuestion: { asks(): boolean; stop(): void }
  /** Where the page's answers arrive: ipcMain. */
  answers: {
    on(channel: string, listener: AnswerListener): unknown
    removeListener(channel: string, listener: AnswerListener): unknown
  }
  engine: {
    current(): AskableProcess | null
    stopping(): boolean
    stop(): Promise<void>
    hurry(): void
  }
  /** The results being saved: see exportFiles.ts. */
  exports: {
    exportsOpenCount(): number
    exportsBusy(): boolean
    exportsAbandoned(): Promise<void>
    removingEngineParts(): boolean
    enginePartsRemoved(): Promise<void>
    removeUnfinishedNow(): void
  }
  /** The scripts being saved: see textFiles.ts. */
  saves: { savesBusy(): boolean; savesEnded(): Promise<void> }
  /** Sends what the page has stored to disk. */
  flushStorage(): void
  log: { write(text: string): void; flushed(): Promise<void> }
  /** Asks the app to quit, which comes back as `beforeQuit`. */
  quit(): void
}

export interface CloseFlow {
  /** True once everything that must happen before the app ends has happened. */
  quitting(): boolean
  /** True from when a quit can no longer be called off: from then on the engine is not started again. */
  leaving(): boolean
  /** A window was made, and closing it is asked about afresh. */
  windowMade(): void
  /** The window is asked to close, by its close button or by the app. */
  windowClosing(window: BrowserWindow, event: { preventDefault(): void }): void
  /** Windows asks whether its session may end. */
  sessionMayEnd(event: { preventDefault(): void }): void
  /** The session ends now: see `endSessionNow` below. */
  sessionEnds(): void
  /** Offers the way back from a page that has crashed. */
  recoverPage(window: BrowserWindow): Promise<void>
  /** The app is asked to quit. */
  beforeQuit(event: { preventDefault(): void }): void
}

/**
 * On Linux and macOS a process that ends waits for the threads its file system calls are on, and one
 * on a drive that has stopped answering keeps it there, unseen, for as long as the drive does. True
 * where such a call is still under way as the app ends, by the names Node gives what is: the process
 * must then be ended outright.
 */
export function drivesHoldTheEnd(platform: NodeJS.Platform, active: readonly string[]): boolean {
  return platform !== 'win32' && active.some((name) => name.startsWith('FSReq'))
}

export function createCloseFlow(parts: CloseFlowParts): CloseFlow {
  const { platform, answers, engine, exports, saves, log } = parts

  let quitting = false
  /** Set once a quit can no longer be called off. */
  let quitDecided = false
  /** The steps before quitting, while they are under way. */
  let quitPending: Promise<void> | null = null
  let nextCloseQuestion = 1
  /** True once the window may close without asking: nothing is at risk, or the user said to close anyway. */
  let closeAllowed = false
  /** The question being asked right now, so that a second attempt to close does not ask it again. */
  let closeCheck: Promise<boolean> | null = null
  /** Windows whose offer to reload a crashed page is up. */
  const recovering = new WeakSet<BrowserWindow>()

  /**
   * Asks the engine what closing would lose, for when the page cannot say. The engine
   * keeps the query windows' connections through a crash or a reload of the page,
   * with their transactions and the runs they started, until a new page connects.
   * Resolves to null, not known, if the engine does not answer in time.
   */
  async function engineRisks(): Promise<CloseRisks | null> {
    const child = engine.current()
    // One that is not running, or is already shutting down, holds nothing that closing could save.
    if (!child || engine.stopping()) return NO_RISKS
    const answer = await askCloseRisks(child, CLOSE_ANSWER_MS)
    return answer === null ? null : readCloseRisks(answer)
  }

  /**
   * Asks the engine how many database files it is opening or closing, which quitting waits for,
   * and how many tables its databases in memory have. Only it knows, so it is asked every time, also
   * when the page can say the rest. Answered without asking any query window anything; nothing
   * when it does not answer.
   */
  async function askEngineQuickly(): Promise<CloseRisks> {
    const child = engine.current()
    if (!child || engine.stopping()) return NO_RISKS
    return readCloseRisks(await askCloseRisks(child, CLOSE_ANSWER_MS, true))
  }

  /**
   * Asks the page what closing would lose. Where the page is gone, has not loaded,
   * or cannot answer yet, the engine is asked instead. A page that does not yet know
   * which of its windows are inside a transaction says what else it has, and the
   * engine is asked for those. Resolves to null, not known, if neither answers in time.
   */
  function closeRisks(window: BrowserWindow): Promise<CloseRisks | null> {
    const contents = window.webContents
    // Nothing in a page that crashed or is loading would answer, but what it had open may still be.
    if (contents.isCrashed() || contents.isLoadingMainFrame()) return engineRisks()
    return new Promise((resolve) => {
      const id = nextCloseQuestion++
      const done = (risks: CloseRisks | null | Promise<CloseRisks | null>): void => {
        clearTimeout(timer)
        answers.removeListener('app:closeRisks', answered)
        contents.removeListener('render-process-gone', gone)
        contents.removeListener('destroyed', gone)
        resolve(risks)
      }
      const answered = (event: IpcMainEvent, question: unknown, risks: unknown): void => {
        if (event.sender !== contents || question !== id) return
        // A page that is still starting answers null: it has not been told what it has open.
        if (!isCloseAnswer(risks)) return done(engineRisks())
        const page = readCloseRisks(risks)
        // One that has not yet heard from the engine which of its windows are in a transaction, as
        // just after a reload, has its unsaved windows to tell of all the same: the engine adds the rest.
        done(page.transactionsUnknown ? engineRisks().then((kept) => withEngineRisks(page, kept)) : page)
      }
      const gone = (): void => done(engineRisks())
      // Not the same as nothing at risk: the user is asked, and may close anyway.
      const timer = setTimeout(() => done(null), CLOSE_ANSWER_MS)
      answers.on('app:closeRisks', answered)
      contents.once('render-process-gone', gone)
      contents.once('destroyed', gone)
      contents.send('app:closing', id)
    })
  }

  async function askToClose(window: BrowserWindow): Promise<boolean> {
    try {
      const [risks, { databases = 0, memoryTables = [] }] = await Promise.all([closeRisks(window), askEngineQuickly()])
      const memory = parts.memoryQuestion.asks() ? memoryTables : []
      // Results the page is writing through this process are known here, not there.
      const warnings = closeWarnings({
        ...withDatabases(risks ?? NO_RISKS, databases),
        memoryTables: memory,
        exporting: (risks?.exporting ?? 0) + exports.exportsOpenCount()
      })
      if (risks === null) warnings.unshift(NO_ANSWER_WARNING)
      else if (risks.transactionsUnknown) warnings.unshift(NO_ENGINE_ANSWER_WARNING)
      if (warnings.length === 0 || window.isDestroyed()) return true
      if (window.isMinimized()) window.restore()
      const { response, checkboxChecked } = await parts.showMessageBox(window, {
        type: 'warning',
        message: 'Close Query Workshop?',
        detail: warnings.join('\n'),
        // Cancel last, as in every question of the app, and what Enter and Escape give.
        buttons: ['Close Anyway', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        ...(memory.length > 0 ? { checkboxLabel: MEMORY_CHECKBOX } : {})
      })
      const closes = response === 0
      // Not where the user stays after all, perhaps to save them.
      if (closes && memory.length > 0 && checkboxChecked) parts.memoryQuestion.stop()
      return closes
    } catch {
      // Better to close without asking than to be impossible to close.
      return true
    }
  }

  /**
   * Whether the window may close. Quick and silent when nothing is at risk;
   * otherwise the user is asked, once however many times closing is tried.
   */
  function mayClose(window: BrowserWindow): Promise<boolean> {
    if (closeAllowed || window.isDestroyed()) return Promise.resolve(true)
    closeCheck ??= askToClose(window).then((allowed) => {
      closeCheck = null
      closeAllowed = allowed
      // A page that crashed is closed only from the offer to reload it. Kept open, it shows nothing
      // and takes no keys, so the offer is made again: Reload is the way to the transaction that was kept.
      if (!allowed && !window.isDestroyed() && window.webContents.isCrashed()) void recoverPage(window).catch(() => {})
      return allowed
    })
    return closeCheck
  }

  /**
   * A page that has crashed shows nothing and takes no keys, so the way back is
   * offered here. The page that is loaded again connects to the engine, which
   * then stops what the old page was running.
   */
  async function recoverPage(window: BrowserWindow): Promise<void> {
    // Offered once at a time: closing the window while the offer is up asks again, and a Cancel
    // there would otherwise put a second offer beside the first.
    if (quitting || quitDecided || window.isDestroyed() || recovering.has(window)) return
    recovering.add(window)
    let response: number
    try {
      const answer = await parts.showMessageBox(window, {
        type: 'error',
        message: 'The Query Workshop window stopped working.',
        detail:
          'Reload brings it back with the query text that was kept. Results are lost, and a query that was running is cancelled. Close asks first if a query window has an open transaction.',
        buttons: ['Reload', 'Close'],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      })
      response = answer.response
    } finally {
      recovering.delete(window)
    }
    if (quitting || quitDecided || window.isDestroyed()) return
    if (response === 0) window.webContents.reload()
    else window.close()
  }

  /**
   * For a Windows session that is ending: no question can be asked and nothing can be
   * waited for. The engine is asked to close its databases, half-written files are removed
   * at once, and the orderly quit is started for as long as the app is given.
   */
  function endSessionNow(): void {
    log.write('The Windows session is ending.')
    quitDecided = true
    closeAllowed = true
    void engine.stop()
    // Windows ends the app soon, whatever it is doing: an engine that is still writing a large
    // database out of its .wal file is not waited for, and the .wal is taken in at the next open.
    engine.hurry()
    // After the engine has been asked: on a drive that has stopped answering, this does not return.
    exports.removeUnfinishedNow()
    parts.quit()
  }

  /**
   * Everything that must happen before the app ends, in order. Resolves to false
   * if the user chose not to close after all. Every step ends by itself or is given
   * up on after a while, so quitting cannot hang, whatever a drive does.
   */
  async function prepareToQuit(): Promise<boolean> {
    const window = parts.window()
    if (window && !(await mayClose(window))) return false
    quitDecided = true
    log.write('Quitting.')
    // Half-written files are removed while the engine stops. Neither waits for the other: on a network
    // drive that has stopped answering, a file that is being written can neither be closed nor removed.
    const abandoned = exports.exportsAbandoned()
    // A script being saved is written in place, and ended part-way it would hold the start of the
    // new text and the rest of the old. It is waited for while the engine stops, for a while only.
    const saved = saves.savesEnded()
    // From here the page has no engine, and it is not told: it must not be used meanwhile.
    // What the page has kept for the next launch is written now, as the app may have to end itself below.
    parts.flushStorage()
    if (window && !window.isDestroyed()) window.hide()
    await engine.stop()
    await saved
    // For a while only, too: a file that is still there is on the list, and the next start removes it.
    await abandoned
    // A Parquet file the engine was writing is removed once the engine is gone and has let go of it.
    await exports.enginePartsRemoved()
    // How the engine ended is among the last lines. They take no time, unless their drive does not answer.
    await log.flushed()
    return true
  }

  return {
    quitting: () => quitting,
    leaving: () => quitting || quitDecided,
    windowMade() {
      closeAllowed = false
    },
    windowClosing(window, event) {
      if (quitting) return
      // On Windows and Linux the app ends with its window, and it ends as File > Exit ends it: the
      // window is only hidden while the engine closes its databases, so that it is still there to
      // hold back a Windows shutdown (query-session-end) meanwhile. Closed at once, it would be gone
      // first, and Windows could end the engine before what was committed is out of the .wal file.
      // The quit asks what closing would lose, and stays here if the answer is no.
      if (platform !== 'darwin') {
        event.preventDefault()
        parts.quit()
        return
      }
      if (closeAllowed) return
      // The answer takes a moment, so the window stays for now and is closed again once it is in.
      event.preventDefault()
      void mayClose(window).then((allowed) => {
        if (allowed && !window.isDestroyed()) window.close()
      })
    },
    // When Windows shuts down, restarts or signs the user out, the app gets neither
    // before-quit nor will-quit, and is ended soon after. It is asked first: the quit
    // starts then, as if the user had closed the app, and Windows is held back while
    // it runs, showing the app as one that is still closing until it has ended. If
    // anything is at risk, the user is asked about it as always. One who chooses to
    // shut down anyway gets sessionEnds.
    sessionMayEnd(event) {
      if (quitting) return
      event.preventDefault()
      parts.quit()
    },
    sessionEnds: endSessionNow,
    recoverPage,
    beforeQuit(event) {
      if (quitting) return
      const nothingToDo =
        !parts.window() &&
        !engine.current() &&
        !engine.stopping() &&
        !exports.exportsBusy() &&
        !exports.removingEngineParts() &&
        !saves.savesBusy()
      if (nothingToDo) {
        quitting = true
        return
      }
      event.preventDefault()
      // A second request to quit while the first is being prepared changes nothing.
      if (quitPending) return
      const proceed = (allowed: boolean): void => {
        quitPending = null
        if (!allowed) return
        quitting = true
        parts.quit()
      }
      // Whatever goes wrong on the way, the app still quits.
      quitPending = prepareToQuit().then(proceed, () => proceed(true))
    }
  }
}
