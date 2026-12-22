// Stopping the engine's process: how long it is waited for, and when it is killed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_GRACE_MS, SHUTDOWN_LIMIT_MS, SHUTDOWN_TIMEOUT_MS, stopProcess } from '../src/main/engineStop'
import { ENGINE_SHUTDOWN_DONE, ENGINE_SHUTDOWN_PROGRESS } from '../src/shared/protocol'
import { FakeProcess } from './helpers/mainEngineProcess'

/** Whether a promise has settled by now. */
async function settled(promise: Promise<void>): Promise<boolean> {
  let done = false
  void promise.then(() => (done = true))
  await vi.advanceTimersByTimeAsync(0)
  return done
}

describe('stopping an engine that is still writing its databases out', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  const progress = { type: ENGINE_SHUTDOWN_PROGRESS }

  it('is not killed while it goes on saying it is at work, however long that takes', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    // A minute of checkpointing, said every second: it used to be killed at five seconds.
    for (let second = 0; second < 60; second++) {
      await vi.advanceTimersByTimeAsync(1000)
      child.say(progress)
    }
    expect(child.killed).toBe(0)
    child.say({ type: ENGINE_SHUTDOWN_DONE })
    child.exit()
    expect(await settled(stopped)).toBe(true)
    expect(child.killed).toBe(0)
  })

  it('is killed once it stops saying so', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    await vi.advanceTimersByTimeAsync(4000)
    child.say(progress)
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1)
    expect(child.killed).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(child.killed).toBe(1)
    expect(await settled(stopped)).toBe(true)
  })

  it('is killed at the limit even if it goes on saying so', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    let elapsed = 0
    while (child.killed === 0 && elapsed < SHUTDOWN_LIMIT_MS + 10_000) {
      await vi.advanceTimersByTimeAsync(1000)
      elapsed += 1000
      child.say(progress)
    }
    expect(child.killed).toBe(1)
    expect(elapsed).toBe(SHUTDOWN_LIMIT_MS)
    expect(await settled(stopped)).toBe(true)
  })

  it('gets no more time for it once hurried, as when Windows is ending the session', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    for (let second = 0; second < 30; second++) {
      await vi.advanceTimersByTimeAsync(1000)
      child.say(progress)
    }
    stopped.hurry()
    for (let second = 0; second < SHUTDOWN_TIMEOUT_MS / 1000 - 1; second++) {
      await vi.advanceTimersByTimeAsync(1000)
      child.say(progress)
    }
    expect(child.killed).toBe(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(child.killed).toBe(1)
    expect(await settled(stopped)).toBe(true)
  })

  it('is not given more time by being hurried', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1000)
    stopped.hurry()
    await vi.advanceTimersByTimeAsync(1000)
    expect(child.killed).toBe(1)
    expect(await settled(stopped)).toBe(true)
  })

  it('is only waited for to end once it has closed its databases, whatever it says after', async () => {
    const child = new FakeProcess()
    const stopped = stopProcess(child)
    child.say({ type: ENGINE_SHUTDOWN_DONE })
    child.say(progress)
    await vi.advanceTimersByTimeAsync(EXIT_GRACE_MS)
    expect(child.killed).toBe(1)
    expect(await settled(stopped)).toBe(true)
  })
})
