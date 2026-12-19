/**
 * Stopping the engine process in an orderly way. Killing it outright would
 * leave what was committed only in each database's .wal file, so it is asked
 * to close its databases first, and killed only if it does not.
 */
import { ENGINE_SHUTDOWN, ENGINE_SHUTDOWN_DONE } from '../shared/protocol'

/** How long the engine gets to close its databases before it is killed. */
export const SHUTDOWN_TIMEOUT_MS = 5000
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
 * Asks the engine to shut down and resolves when its process has ended. Never
 * rejects and never waits for ever: an engine that does not answer in time is
 * killed, and one that does not end even then is given up on.
 */
export function stopProcess(
  child: StoppableProcess,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
  graceMs = EXIT_GRACE_MS
): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let killed = false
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
    child.once('exit', ended)
    child.on('message', (message) => {
      if ((message as { type?: unknown } | null)?.type !== ENGINE_SHUTDOWN_DONE || killed) return
      // Its databases are closed; it ends by itself now, and is helped if it does not.
      clearTimeout(timer)
      timer = setTimeout(kill, graceMs)
    })
    timer = setTimeout(kill, timeoutMs)
    try {
      child.postMessage({ type: ENGINE_SHUTDOWN })
    } catch {
      kill()
    }
  })
}
