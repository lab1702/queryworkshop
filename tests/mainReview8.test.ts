import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openTransaction } from '../src/engine/closing'
import { EngineSession } from '../src/engine/session'
import { closeWarnings, engineCloseRisks, isCloseAnswer, NO_RISKS, readCloseRisks } from '../src/shared/closing'
import { askCloseRisks } from '../src/main/engineStop'
import { ENGINE_CLOSE_RISKS, ENGINE_CLOSE_RISKS_ANSWER } from '../src/shared/protocol'

// index.ts cannot run outside Electron, so what it does is read from it, as in the earlier reviews.
const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const engineSource = readFileSync(new URL('../src/engine/index.ts', import.meta.url), 'utf8')
const part = (pattern: RegExp, text = source): string => pattern.exec(text)?.[0] ?? ''

/** A stand-in for the engine's UtilityProcess: what main posts to it is kept, and it answers when told. */
class FakeEngine extends EventEmitter {
  posted: { type?: unknown; id?: unknown }[] = []
  postMessage(message: unknown): void {
    this.posted.push(message as { type?: unknown; id?: unknown })
  }
}

describe('closing after the page crashed or while it loads', () => {
  let session: EngineSession
  beforeEach(async () => {
    session = await EngineSession.open(':memory:')
  })
  afterEach(() => session.close())

  it('is told by the engine of a transaction that the page can no longer report', async () => {
    const run = (tabId: string, sql: string): Promise<void> =>
      session.run({ type: 'run', tabId, runId: `${tabId}-${sql}`, sql }, () => undefined)
    await run('open', 'BEGIN; CREATE TABLE t AS SELECT 1 AS x;')
    await run('idle', 'SELECT 1')
    const tabIds = session.tabDatabaseList().map(({ tabId }) => tabId)
    const risks = await engineCloseRisks(tabIds, new Set(), (tabId) => openTransaction(session, tabId))
    expect(risks).toEqual({ ...NO_RISKS, transactions: 1 })
    expect(closeWarnings(risks)).toEqual(['1 query window has an open transaction. It will be rolled back.'])
  })

  it('counts the windows with a run under way, and does not wait for them to be asked', async () => {
    const asked: string[] = []
    const risks = await engineCloseRisks(['busy', 'idle', 'broken'], new Set(['busy']), async (tabId) => {
      asked.push(tabId)
      if (tabId === 'broken') throw new Error('cannot ask')
      return true
    })
    expect(asked).toEqual(['idle', 'broken'])
    expect(risks).toEqual({ running: 1, exporting: 0, transactions: 1, unsaved: [] })
  })

  it('asks the engine over its own channel, and takes only the answer to its own question', async () => {
    const child = new FakeEngine()
    const answer = askCloseRisks(child, 1000)
    const [question] = child.posted
    expect(question.type).toBe(ENGINE_CLOSE_RISKS)
    child.emit('message', { type: ENGINE_CLOSE_RISKS_ANSWER, id: -1, running: 5, transactions: 5 })
    child.emit('message', { type: ENGINE_CLOSE_RISKS_ANSWER, id: question.id, running: 0, transactions: 2 })
    expect(readCloseRisks(await answer)).toEqual({ ...NO_RISKS, transactions: 2 })
    expect(child.listenerCount('message')).toBe(0)
    expect(child.listenerCount('exit')).toBe(0)
  })

  it('is not known when the engine does not answer, and nothing is at risk when it ends', async () => {
    const silent = new FakeEngine()
    expect(await askCloseRisks(silent, 10)).toBeNull()
    const ending = new FakeEngine()
    const answer = askCloseRisks(ending, 1000)
    ending.emit('exit')
    expect(readCloseRisks(await answer)).toEqual(NO_RISKS)
  })

  it('has main ask the engine, not take nothing at risk, when the page cannot say', () => {
    // A page that is still starting answers null, which used to count as nothing at risk.
    expect(isCloseAnswer(null)).toBe(false)
    expect(isCloseAnswer({ running: 0 })).toBe(true)
    const asking = part(/function closeRisks[\s\S]*?\n\}/)
    expect(asking).toMatch(/isCrashed\(\) \|\| contents\.isLoadingMainFrame\(\)\) return engineRisks\(\)/)
    expect(asking).toMatch(/const gone = \(\): void => done\(engineRisks\(\)\)/)
    expect(asking).toMatch(/isCloseAnswer\(risks\) \? readCloseRisks\(risks\) : engineRisks\(\)/)
    expect(asking).not.toContain('NO_RISKS')
    const engine = part(/async function engineRisks[\s\S]*?\n\}/)
    expect(engine).toMatch(/askCloseRisks\(engine, CLOSE_ANSWER_MS\)/)
    // The engine answers, and knows which windows are running: they go on after a crash.
    expect(engineSource).toMatch(/data\?\.type === ENGINE_CLOSE_RISKS\) \{[\s\S]*?answerCloseRisks\(data\.id\)/)
    expect(engineSource).toMatch(/const stopRunning = noteRunning\(request\.tabId\)[\s\S]*?finally \{\s*stopRunning\(\)/)
  })
})

describe('a menu command with no window, as on macOS once it is closed', () => {
  const withoutWindow = part(/function commandWithoutWindow[\s\S]*?\n\}/)

  it('is not dropped before it is looked at', () => {
    const sending = part(/function sendToPage[\s\S]*?\n\}/)
    expect(sending).toMatch(/!OPENS_SOMETHING\.has\(value\)\) \{\s*commandWithoutWindow\(value\)\s*return/)
  })

  it('clears the recent list in the menu now, and has the next page clear it, in a later run too', () => {
    expect(withoutWindow).toMatch(/if \(command === 'clearRecent'\) \{[\s\S]*?menuState\.recent = \[\]/)
    expect(withoutWindow).toMatch(/waitingForPage\.push\(\{ channel: 'app:command', value: command \}\)/)
    expect(withoutWindow).toContain('recentClearedLater(true)')
    // Delivered, it is forgotten; still noted at the next start, it is waiting for the first page.
    expect(part(/function pageIsListening[\s\S]*?\n\}/)).toMatch(/value === 'clearRecent'\) recentClearedLater\(false\)/)
    expect(source).toMatch(/if \(existsSync\(recentClearedPath\(\)\)\) waitingForPage\.unshift\(\{ channel: 'app:command', value: 'clearRecent' \}\)/)
    // A window that closes before its page listened does not take it with it.
    expect(part(/window\.on\('closed'[\s\S]*?\n {2}\}\)/)).toMatch(/waiting\.value === 'clearRecent'/)
  })

  it('builds the menu again, so that Include Actual Execution Plan does not stay ticked', () => {
    // Electron ticks a checkbox item as it is clicked; with no page nothing keeps the tick.
    expect(withoutWindow).toMatch(/installMenu\(sendToPage, menuState, setDark\)\s*\}$/)
    expect(withoutWindow).not.toMatch(/if \(command === 'toggleActualPlan'\)/)
  })
})
