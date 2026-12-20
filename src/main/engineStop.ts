/**
 * Stopping the engine process in an orderly way. Killing it outright would
 * leave what was committed only in each database's .wal file, so it is asked
 * to close its databases first, and killed only if it does not.
 */
import {
  ENGINE_CLOSE_RISKS,
  ENGINE_CLOSE_RISKS_ANSWER,
  ENGINE_SHUTDOWN,
  ENGINE_SHUTDOWN_DONE,
  ENGINE_SHUTDOWN_PROGRESS
} from '../shared/protocol'

/**
 * How long the engine gets to close its databases before it is killed, unless it
 * says it is still at it: then it gets as long again from each time it says so.
 */
export const SHUTDOWN_TIMEOUT_MS = 5000
/**
 * The longest an orderly stop may take, however often the engine says it is still at work.
 * Writing a database of many gigabytes out of its .wal file can take minutes on a slow disk,
 * and the window is hidden meanwhile; a stop that takes longer than this is stuck.
 */
export const SHUTDOWN_LIMIT_MS = 10 * 60_000
/** How long it gets to end, once it has answered or been killed. */
export const EXIT_GRACE_MS = 1000

/** The parts of Electron's UtilityProcess this needs. */
export interface StoppableProcess {
  postMessage(message: unknown): void
  kill(): boolean
  on(event: 'message', listener: (message: unknown) => void): unknown
  once(event: 'exit', listener: () => void): unknown
}

/**
 * A stop under way. `hurry` takes away the time the engine would be given for saying it
 * is still at work: from then on it gets no more than `timeoutMs`, as when Windows is
 * ending the session and will end the app soon whatever it is doing.
 */
export type EngineStop = Promise<void> & { hurry(): void }

/**
 * Asks the engine to shut down and resolves when its process has ended. Never
 * rejects and never waits for ever: an engine that neither ends nor says it is
 * still at work in `timeoutMs` is killed, as is one that is still at it after
 * `limitMs`, and one that does not end even then is given up on.
 */
export function stopProcess(
  child: StoppableProcess,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
  graceMs = EXIT_GRACE_MS,
  limitMs = SHUTDOWN_LIMIT_MS
): EngineStop {
  let hurry = (): void => undefined
  const stopped = new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let killed = false
    /** Set once its databases are closed: from then on it is only waited for to end. */
    let closed = false
    /** The time after which no more is given, however much it is still at work. */
    let limit = Date.now() + limitMs
    /** When it is killed if nothing changes meanwhile. */
    let deadline = limit
    const ended = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const kill = (): void => {
      if (killed) return
      killed = true
      clearTimeout(timer)
      try {
        child.kill()
      } catch {
        // Already gone.
      }
      // A process that never started has no exit to report.
      timer = setTimeout(ended, graceMs)
    }
    /** Kills it `ms` from now, or at the limit if that is sooner. */
    const killIn = (ms: number): void => {
      clearTimeout(timer)
      deadline = Math.min(Date.now() + ms, limit)
      timer = setTimeout(kill, Math.max(0, deadline - Date.now()))
    }
    child.once('exit', ended)
    child.on('message', (message) => {
      const type = (message as { type?: unknown } | null)?.type
      if (killed || closed) return
      if (type === ENGINE_SHUTDOWN_DONE) {
        // Its databases are closed; it ends by itself now, and is helped if it does not.
        closed = true
        clearTimeout(timer)
        timer = setTimeout(kill, graceMs)
      } else if (type === ENGINE_SHUTDOWN_PROGRESS) {
        // Still closing its databases, and still answering: it is not killed while it gets on with it.
        killIn(timeoutMs)
      }
    })
    hurry = () => {
      if (killed || closed) return
      limit = Math.min(limit, Date.now() + timeoutMs)
      // Never later than it would have been killed anyway.
      if (deadline > limit) killIn(timeoutMs)
    }
    killIn(timeoutMs)
    try {
      child.postMessage({ type: ENGINE_SHUTDOWN })
    } catch {
      kill()
    }
  })
  return Object.assign(stopped, { hurry: () => hurry() })
}

/** The parts of Electron's UtilityProcess that asking it a question needs. */
export interface AskableProcess {
  postMessage(message: unknown): void
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'exit', listener: () => void): unknown
  off(event: 'message', listener: (message: unknown) => void): unknown
  off(event: 'exit', listener: () => void): unknown
}

let nextEngineQuestion = 1

/**
 * Asks the engine what closing would lose, for when the page cannot say. Resolves
 * to its answer, to an empty answer if the engine ends meanwhile, since nothing is
 * left open then, and to null if it does not answer in `timeoutMs`: not known.
 * Never rejects. A `quick` question asks only what the engine can say at once, which
 * leaves out the transactions: see ENGINE_CLOSE_RISKS.
 */
export function askCloseRisks(child: AskableProcess, timeoutMs: number, quick = false): Promise<unknown> {
  return new Promise((resolve) => {
    const id = nextEngineQuestion++
    const done = (answer: unknown): void => {
      clearTimeout(timer)
      child.off('message', answered)
      child.off('exit', ended)
      resolve(answer)
    }
    const answered = (message: unknown): void => {
      const answer = message as { type?: unknown; id?: unknown } | null
      if (answer?.type === ENGINE_CLOSE_RISKS_ANSWER && answer.id === id) done(answer)
    }
    const ended = (): void => done({})
    const timer = setTimeout(() => done(null), timeoutMs)
    child.on('message', answered)
    child.on('exit', ended)
    try {
      child.postMessage(quick ? { type: ENGINE_CLOSE_RISKS, id, quick } : { type: ENGINE_CLOSE_RISKS, id })
    } catch {
      // Gone already, and with it whatever it held.
      done({})
    }
  })
}
