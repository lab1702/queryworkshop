import { describe, expect, it } from 'vitest'
import { inTurns } from '../src/renderer/src/turns'

/** A task that ends when it is told to, and a log of what started and ended. */
function tasks(): { log: string[]; task(name: string): () => Promise<string>; end(name: string): void } {
  const log: string[] = []
  const ends = new Map<string, () => void>()
  return {
    log,
    task: (name) => async () => {
      log.push(`start ${name}`)
      await new Promise<void>((resolve) => ends.set(name, resolve))
      log.push(`end ${name}`)
      return name
    },
    end: (name) => ends.get(name)?.()
  }
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('inTurns', () => {
  it('starts a task only when the one before it under the same key has ended', async () => {
    const { log, task, end } = tasks()
    const turn = inTurns<string>()
    const first = turn('tab', task('first'))
    const second = turn('tab', task('second'))
    await settle()
    expect(log).toEqual(['start first'])
    end('first')
    expect(await first).toBe('first')
    await settle()
    expect(log).toEqual(['start first', 'end first', 'start second'])
    end('second')
    expect(await second).toBe('second')
  })

  it('does not make tasks under different keys wait for each other', async () => {
    const { log, task, end } = tasks()
    const turn = inTurns<string>()
    const one = turn('one', task('one'))
    const other = turn('other', task('other'))
    await settle()
    expect(log).toEqual(['start one', 'start other'])
    end('other')
    end('one')
    expect(await Promise.all([one, other])).toEqual(['one', 'other'])
  })

  it('goes on after a task that failed', async () => {
    const turn = inTurns<string>()
    const failed = turn('tab', () => Promise.reject(new Error('no')))
    const next = turn('tab', () => Promise.resolve('next'))
    await expect(failed).rejects.toThrow('no')
    expect(await next).toBe('next')
  })
})
