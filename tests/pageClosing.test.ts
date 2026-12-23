// @vitest-environment happy-dom
// Closing the app or one query window before the engine has said which windows it kept a transaction for, as just
// after a reload, and closing one twice.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UNKNOWN_TRANSACTION_WARNING } from '../src/renderer/src/state/closing'
import type { CloseAnswer } from '../src/shared/protocol'
import { settle, startPage, stopPage } from './helpers/page'

afterEach(stopPage)

const stored = {
  'queryworkshop.tabs': JSON.stringify({ tabs: [{ id: 'kept', title: 'kept.sql', database: 'memory' }], activeId: 'kept', nextNumber: 2 })
}

describe('what the page tells the main process that closing the app would lose', () => {
  it('says the transactions are not known until the engine has said which it kept', async () => {
    const app = await startPage({ stored, transactions: null })
    expect(app.told.close!()).toEqual({ running: 0, exporting: 0, transactions: 0, unsaved: [], transactionsUnknown: true })
    await app.say({ type: 'transactions', tabIds: ['kept'] })
    expect(app.told.close!()).toEqual({ running: 0, exporting: 0, transactions: 1, unsaved: [], names: { running: [], exporting: [], transactions: ['kept.sql'] } })
  })

  it('keeps what was typed and the list of query windows as they are now, first', async () => {
    const app = await startPage({ stored })
    const flushSaves = vi.spyOn(app.editor.handle, 'flushSaves')
    app.kept.delete('queryworkshop.tabs')
    app.told.close!()
    expect(flushSaves).toHaveBeenCalled()
    expect(app.tabs()[0].database).toBe('memory')
  })
})

describe('closing a query window before the engine has said whether it is in a transaction', () => {
  it('waits for the word, and asks with it', async () => {
    const asked: [string, string[]][] = []
    const confirmClose = async (name: string, warnings: string[]): Promise<'cancel'> => {
      asked.push([name, warnings])
      return 'cancel'
    }
    const app = await startPage({ stored, transactions: null, main: { confirmClose } })
    await app.command('closeQuery')
    expect(asked).toEqual([])
    await app.say({ type: 'transactions', tabIds: ['kept'] })
    expect(asked).toHaveLength(1)
    const [name, warnings] = asked[0]
    expect(name).toBe('kept.sql')
    expect(warnings).toHaveLength(1)
    expect(warnings).not.toContain(UNKNOWN_TRANSACTION_WARNING)
    expect(app.active()).toBe('kept')
  })

  it('closes it without a question when it is in none', async () => {
    const confirmClose = vi.fn(async () => 'cancel' as const)
    const app = await startPage({ stored, transactions: null, main: { confirmClose } })
    await app.command('closeQuery')
    expect(app.active()).toBe('kept')
    await app.say({ type: 'transactions', tabIds: [] })
    expect(confirmClose).not.toHaveBeenCalled()
    expect(app.tabs().map(({ id }) => id)).not.toContain('kept')
  })

  it('waits only so long, and then says that it may have one', async () => {
    const confirmClose = vi.fn(async () => 'cancel' as const)
    const app = await startPage({ stored, transactions: null, main: { confirmClose } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await app.command('closeQuery')
    vi.advanceTimersByTime(1_900)
    await settle()
    expect(confirmClose).not.toHaveBeenCalled()
    vi.advanceTimersByTime(200)
    await settle()
    expect(confirmClose).toHaveBeenCalledExactlyOnceWith('kept.sql', [UNKNOWN_TRANSACTION_WARNING], false)
  })

  it('does not wait for one made since the page started, nor for one that has run something', async () => {
    const app = await startPage({ stored, transactions: null })
    await app.command('newQuery')
    const made = app.active()
    // The engine has never heard of it, so it cannot have kept anything for it.
    await app.command('closeQuery')
    expect(app.tabs().map(({ id }) => id)).toEqual(['kept'])
    expect(made).not.toBe('kept')
    await app.command('execute')
    await app.end()
    await app.command('closeQuery')
    expect(app.tabs().map(({ id }) => id)).not.toContain('kept')
  })
})

describe('closing a query window that is being asked about already', () => {
  it('asks nothing more until that is answered, and can be tried again then', async () => {
    const questions: ((answer: CloseAnswer) => void)[] = []
    const app = await startPage({ main: { confirmClose: () => new Promise((resolve) => questions.push(resolve)) } })
    await app.command('execute')
    await app.command('closeQuery')
    await app.command('closeQuery')
    expect(questions).toHaveLength(1)
    questions[0]('cancel')
    await settle()
    await app.command('closeQuery')
    expect(questions).toHaveLength(2)
  })
})
