/** Results cut off as those of all query windows together take the memory there is for them. */
import { describe, expect, it } from 'vitest'
import { DEFAULT_RESULT_MEMORY, LEAST_OF_A_WINDOW, ResultMemory, rowSize } from '../src/engine/resultMemory'
import { EngineSession } from '../src/engine/session'
import type { CellValue, RunEvent } from '../src/shared/protocol'
import { eachInMemory, end, inSession, messages, rowsOf } from './helpers/engineSession'

let session: EngineSession
const { run } = inSession(() => session)
eachInMemory('result-memory', (opened) => (session = opened), () => session)

const MB = 1024 ** 2
const resultEnds = (events: RunEvent[]) => events.filter((event) => event.type === 'resultEnd')

/** Rows of a text of 1,000 characters each: some 1 KB, so about a thousand to a megabyte. */
const texts = (rows: number): string => `select repeat('x', 1000) from range(${rows})`

async function limited(resultMemory: number): Promise<void> {
  session.close()
  session = await EngineSession.open(':memory:', { resultMemory })
}

describe('what a row is taken to need', () => {
  // Bytes of the page's heap for each row, as measured in Electron 45. Less would let the page run out of memory.
  it.each<[string, CellValue[], number]>([
    ['whole numbers', Array.from({ length: 10 }, () => 7), 69.8],
    ['other numbers', Array.from({ length: 10 }, (_, at) => at + 0.37), 189.8],
    ['large whole numbers', Array.from({ length: 10 }, () => 1.2e9), 189.8],
    ['short texts', Array.from({ length: 10 }, () => '12345678'), 269.8],
    ['long texts', Array.from({ length: 5 }, () => 'x'.repeat(200)), 1107.2],
    ['texts past Latin-1', Array.from({ length: 5 }, () => '\u65e5'.repeat(50)), 609.8],
    ['lists', Array.from({ length: 3 }, () => [1, 2, 3, 4, 5]), 173.8],
    ['structs', Array.from({ length: 3 }, () => ({ a: 1, b: 'text1', c: null })), 195.4]
  ])('is no less than it does: %s', (_what, row, measured) => {
    expect(rowSize(row)).toBeGreaterThanOrEqual(measured)
    expect(rowSize(row)).toBeLessThan(measured * 2.5)
  })

  it('leaves room for several of the widest results of everyday work', () => {
    const row = Array.from({ length: 30 }, (_, at) => (at % 2 ? at * 1.5 + 0.1 : `value ${at}`))
    expect((DEFAULT_RESULT_MEMORY / rowSize(row)) | 0).toBeGreaterThan(200_000 * 10)
  })
})

describe('the room there is', () => {
  it('is for all windows together, is free again when one lets go, and is never none', () => {
    const memory = new ResultMemory(3 * MB)
    const rows = Array.from({ length: 2000 }, () => ['x'.repeat(1000)])
    expect(memory.take('a', rows).count).toBe(2000)
    const second = memory.take('b', rows)
    expect(second.count).toBeLessThan(1200)
    expect(second.size).toBeLessThanOrEqual(Math.max(MB, LEAST_OF_A_WINDOW) + 1100)
    expect(memory.take('c', rows.slice(0, 5)).count).toBe(5)
    memory.release('a')
    expect(memory.take('d', rows).count).toBeGreaterThan(900)
    memory.startFrom({ b: 1000 })
    expect(memory.take('d', rows).count).toBe(2000)
  })
})

describe('a result there is no more memory for', () => {
  it('is cut off and says why, until another window lets go of its own', async () => {
    await limited(5 * MB)
    const first = await run(texts(4000), 'a')
    expect(resultEnds(first)).toMatchObject([{ rowCount: 4000, truncated: false }])
    const second = await run(texts(4000), 'b')
    const [cut] = resultEnds(second)
    expect(cut).toMatchObject({ truncated: true, truncatedBy: 'memory' })
    expect(rowsOf(second)).toHaveLength(cut.rowCount)
    expect(cut.rowCount).toBeGreaterThan(500)
    expect(cut.rowCount).toBeLessThan(2000)
    expect(end(second).status).toBe('ok')
    expect(messages(second)[0]).toMatch(/^\(first [\d,]+ rows shown; the result was cut off at the memory limit, as the results in all query windows together .*\)$/)
    // A small one still comes whole.
    expect(resultEnds(await run('select 42', 'c'))).toMatchObject([{ rowCount: 1, truncated: false }])
    session.closeTab('a')
    expect(resultEnds(await run(texts(4000), 'b'))).toMatchObject([{ rowCount: 4000, truncated: false }])
    // Run again, a window has let go of what it had.
    expect(resultEnds(await run(texts(4000), 'b'))).toMatchObject([{ rowCount: 4000, truncated: false }])
  })

  it('counts what a page still has of the engine before, and nothing after a reload', async () => {
    await limited(5 * MB)
    session.noteHeld({ old: 4 * MB })
    expect(resultEnds(await run(texts(4000), 'a'))).toMatchObject([{ truncated: true }])
    session.noteHeld({})
    expect(resultEnds(await run(texts(4000), 'a'))).toMatchObject([{ truncated: false }])
  })

  it('has a statement that changes data run to its end all the same, also in a transaction', async () => {
    await limited(2 * MB)
    expect(end(await run('create table t(x int, y text)')).status).toBe('ok')
    const adding = "insert into t select range, repeat('x', 1000) from range(20000) returning *"
    const added = await run(adding)
    expect(resultEnds(added)).toMatchObject([{ truncated: true, truncatedBy: 'memory' }])
    expect(messages(added).join('\n')).toContain('running it again would change it again')
    expect(messages(added).join('\n')).not.toContain('Close query windows')
    expect(rowsOf(await run('select count(*)::int from t', 'b'))).toEqual([[20000]])
    expect(end(await run(`begin; ${adding}; commit`)).status).toBe('ok')
    expect(rowsOf(await run('select count(*)::int from t', 'b'))).toEqual([[40000]])
  })

  it('says why there is no actual plan', async () => {
    await limited(2 * MB)
    const events = await run(`create table t as ${texts(20000)}; from t`, 'a', { plan: 'actual' })
    expect(messages(events).join('\n')).toContain('the result was cut off at the memory limit. For a plan, add a LIMIT')
  })
})
