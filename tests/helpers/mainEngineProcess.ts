/** A stand-in for the engine's process, for tests of how the main process asks it things and stops it. */
import type { AskableProcess, StoppableProcess } from '../../src/main/engineStop'

/** An engine process that does what the test tells it to. */
export class FakeProcess implements StoppableProcess, AskableProcess {
  readonly sent: unknown[] = []
  killed = 0
  private readonly messageListeners = new Set<(message: unknown) => void>()
  private readonly exitListeners = new Set<() => void>()

  postMessage(message: unknown): void {
    this.sent.push(message)
  }
  kill(): boolean {
    this.killed++
    this.exit()
    return true
  }
  on(event: 'message' | 'exit', listener: (message: unknown) => void): void {
    if (event === 'message') this.messageListeners.add(listener)
    else this.exitListeners.add(listener as () => void)
  }
  once(_event: 'exit', listener: () => void): void {
    this.exitListeners.add(listener)
  }
  off(event: 'message' | 'exit', listener: (message: unknown) => void): void {
    if (event === 'message') this.messageListeners.delete(listener)
    else this.exitListeners.delete(listener as () => void)
  }
  say(message: unknown): void {
    for (const listener of [...this.messageListeners]) listener(message)
  }
  exit(): void {
    const listeners = [...this.exitListeners]
    this.exitListeners.clear()
    for (const listener of listeners) listener()
  }
}
