/** Where in the script an error is, from what DuckDB says of it to where the editor goes. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { aroundLine, linkedLines, placeNow } from '../src/renderer/src/places'
import { scriptPlace } from '../src/shared/batches'
import type { PieceLine, RunEvent, RunRequest, ScriptPlace } from '../src/shared/protocol'

let session: EngineSession
let runs = 0

beforeEach(async () => {
  session = await EngineSession.open(':memory:')
})
afterEach(() => session.close())

type Failure = Extract<RunEvent, { type: 'message' }>

async function errorOf(sql: string, given: Partial<RunRequest> = {}): Promise<Failure> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId: 'tab', runId: `run-${++runs}`, sql, ...given }, (event) => events.push(event))
  const errors = events.filter((event): event is Failure => event.type === 'message' && event.severity === 'error')
  expect(errors).toHaveLength(1)
  return errors[0]
}

/** The script from the place of its error on, to the end of the line. */
async function from(sql: string, given?: Partial<RunRequest>): Promise<string | null> {
  const { place } = await errorOf(sql, given)
  return place ? sql.split(/\r?\n/)[place.line - 1].slice(place.column - 1) : null
}

describe('the place of an error', () => {
  it('is at what is wrong, in any statement and batch', async () => {
    expect(await from('select nope from range(3)')).toBe('nope from range(3)')
    expect(await from('select 1;\r\nselect *\r\n  from nosuch where 1')).toBe('nosuch where 1')
    expect(await from('select 1\nGO\n\nselect 2;\nselect *\nfrom nosuch')).toBe('nosuch')
    expect(await from('select 1;\nselec 2')).toBe('selec 2')
  })

  it('is right in a statement that does not begin its line', async () => {
    const wrong = 'select nope from range(3)'
    const plans: Partial<RunRequest>[] = [{}, { plan: 'estimated' }, { plan: 'actual' }]
    for (const before of ['    ', '\t', 'select 1;\n    ', 'select 1; select 2; ', 'select 1\nGO\n  /* 日本 */ ', "select 'nope from range(3)';"]) {
      for (const plan of plans) expect(await from(before + wrong, plan), JSON.stringify([before, plan])).toBe('nope from range(3)')
    }
    expect(await from('select 1;\n  select 1,\n    nope')).toBe('nope')
    expect(await from('  explain select nope', { plan: 'estimated' })).toBe('nope')
    const long = Array.from({ length: 60 }, (_, i) => `${i} as column_${i}`).join(', ')
    expect(await from(`select ${long}; select ${long}, nope`)).toBe('nope')
    // In a part of a line, which itself began further on.
    const { place } = await errorOf('select 1; select nope', { pieces: [{ line: 1, script: 3, column: 5 }] })
    expect(place).toEqual({ line: 3, column: 22 })
  })

  it('is right after characters that take two columns, one, or none', async () => {
    const shown = ["'日本'", "'é🦆'", "'e\u0301'", "'\t\t'", "'한국어', '￥'"]
    // Several characters that are seen as one: families, skin tones, flags, and the vowels of Hindi and Thai.
    const joined = ["'👨‍👩‍👧'", "'👍🏽'", "'🇫🇷'", "'❤️ 1️⃣'", "'हिन्दी'", "'กำแพง'", "'a\u00adb'", "'\u200b'"]
    for (const before of [...shown, ...joined]) {
      expect(await from(`select ${before}, nope from range(3)`), before).toBe('nope from range(3)')
    }
  })

  it('is right in a long line, of which DuckDB shows only a part', async () => {
    const many = Array.from({ length: 60 }, (_, i) => `${i} as column_${i}`).join(', ')
    expect(await from(`select ${many}, nope from range(3)`)).toBe('nope from range(3)')
  })

  it('is in the script when a part of a line was run', async () => {
    // "from nosuch" of line 4, from its column 12 on, and line 9.
    const pieces = [
      { line: 1, script: 4, column: 12 },
      { line: 3, script: 9 }
    ]
    const first = await errorOf('select * from nosuch;\nselect 1;\nselect 2', { pieces })
    expect(first.place).toEqual({ line: 4, column: 26 })
    expect(first.text).toContain('\nLINE 4: select * from nosuch')
    const second = await errorOf('select 1;\nselect 2;\nselect * from nosuch', { pieces })
    expect(second.place).toEqual({ line: 9, column: 15 })
    const below = await errorOf('select 1;\nselect * from nosuch;\nselect 2', { pieces })
    expect(below.place).toEqual({ line: 5, column: 15 })
  })

  it('comes with an estimated plan too', async () => {
    const { place, text } = await errorOf('select 1;\nselect *\nfrom nosuch', { plan: 'estimated' })
    expect(place).toEqual({ line: 3, column: 6 })
    expect(text).toMatch(/^No plan for: select \*\nfrom nosuch\n/)
  })

  it('is none where the error is not in the text of the script', async () => {
    expect((await errorOf("select error('no')")).place).toBeUndefined()
    await errorOf('create table t as select 1 as i; select nope')
    expect((await errorOf('pivot t on i using sum(nope)')).place).toBeUndefined()
  })

  it('stays under its mark when the number of the line grows', async () => {
    const { text } = await errorOf('select nope', { pieces: [{ line: 1, script: 1234 }] })
    expect(text).toMatch(/\nLINE 1234: select nope\n {18}\^{4}$/)
  })
})

describe('a place in what was run', () => {
  const pieces: PieceLine[] = [{ line: 1, script: 5, column: 8 }, { line: 3, script: 20 }]
  it('is that of the piece it is in', () => {
    const at = (line: number, column: number): ScriptPlace => scriptPlace({ line, column }, pieces)
    expect(at(1, 1)).toEqual({ line: 5, column: 8 })
    // Only the first line of a piece lacks its beginning.
    expect(at(2, 3)).toEqual({ line: 6, column: 3 })
    expect(at(4, 3)).toEqual({ line: 21, column: 3 })
    expect(scriptPlace({ line: 4, column: 3 }, undefined)).toEqual({ line: 4, column: 3 })
  })
})

describe('a place in a script that has changed since', () => {
  const script = 'a\nb\nc\nd\ne'
  const c: ScriptPlace = { line: 3, column: 1 }
  it('moves with its line', () => {
    expect(placeNow(c, script, script)).toEqual(c)
    expect(placeNow(c, script, 'new\nnewer\na\nb\nc\nd\ne')).toEqual({ line: 5, column: 1 })
    expect(placeNow(c, script, 'b\nc\nd\ne')).toEqual({ line: 2, column: 1 })
    expect(placeNow(c, script, 'a\nb\nc\nd\nx\ny')).toEqual(c)
    // Also with changes both above and below it.
    expect(placeNow(c, script, 'new\na\nb\nc\nd\ne\nnew')).toEqual({ line: 4, column: 1 })
    // Of several lines like it, the one with its neighbours.
    expect(placeNow(c, script, 'c\nc\nc\nnew\na\nb\nc\nd\nnew')).toEqual({ line: 7, column: 1 })
    // Line ends are no difference.
    expect(placeNow(c, script, '0\r\na\r\nb\r\nc\r\nd\r\ne')).toEqual({ line: 4, column: 1 })
  })

  it('is not another line that reads the same, when its own was corrected', () => {
    const twice = 'select *\nfrom nosuch;\n\nselect count(*)\nfrom nosuch;\n\nselect 1;'
    const corrected = twice.replace('nosuch', 'orders')
    const place = { line: 2, column: 6 }
    expect(placeNow(place, twice, corrected)).toEqual(place)
    expect(placeNow(place, twice, `${corrected}\nselect 2;`)).toEqual(place)
    expect(placeNow(place, twice, `-- new\n${corrected}\nselect 2;`)).toEqual({ line: 3, column: 6 })
  })

  it('is where the line was, or the nearest there is, when that line was itself changed', () => {
    expect(placeNow(c, script, 'a\nb\nchanged\nd\ne')).toEqual(c)
    expect(placeNow(c, script, 'a\nb\nd\ne')).toEqual({ line: 2, column: 1 })
    expect(placeNow(c, script, '')).toEqual({ line: 1, column: 1 })
    expect(placeNow(c, 'a\na\na', 'a')).toEqual({ line: 1, column: 1 })
  })
})

describe('the line in the text of an error', () => {
  it('is the last one, where the error says of its place', () => {
    const text = 'Error: see\nLINE 3: no\n\nLINE 3: from nosuch\n             ^'
    expect(aroundLine(text, { line: 3, column: 6 })).toEqual(['Error: see\nLINE 3: no\n\n', 'LINE 3', ': from nosuch\n             ^'])
    expect(aroundLine('Error', { line: 3, column: 6 })).toEqual(['Error', '', ''])
    const statement = 'No plan for: x\nStatement starting at line 3:\nError'
    expect(aroundLine(statement, { line: 3, column: 1 })).toEqual(['No plan for: x\nStatement starting at ', 'line 3', ':\nError'])
  })
})

describe('the lines of several statements in a message', () => {
  it('are each found where the message names them, and not in the text of the user before that', () => {
    const at = (line: number): ScriptPlace => ({ line, column: 1 })
    const pieces = linkedLines("No plan for: select 'line 1'\nqueries 1 (line 1), 2 (line 12) and 3 (line 1)", [at(1), at(12), at(1)])
    expect(pieces.map(({ text }) => text).join('')).toBe("No plan for: select 'line 1'\nqueries 1 (line 1), 2 (line 12) and 3 (line 1)")
    expect(pieces.filter(({ place }) => place)).toEqual([{ text: 'line 1', place: at(1) }, { text: 'line 12', place: at(12) }, { text: 'line 1', place: at(1) }])
    expect(pieces[0].text).toBe("No plan for: select 'line 1'\nqueries 1 (")
    expect(linkedLines('none', [at(3)])).toEqual([{ text: 'none' }])
  })
})
