/** The characters DuckDB skips between words, zero-width ones too: trimmed, taken out, and no part of a statement. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { estimateOf, firstWord, planFromProfile, splitStatements } from '../src/shared/plans'
import type { RunEvent } from '../src/shared/protocol'
import { trimBlanks, trimBlanksStart, withoutBlanks } from '../src/shared/tokens'
import { end, runIn, texts } from './helpers/runEvents'

let dir: string
let session: EngineSession

const run = (sql: string, tabId?: string, plan?: 'estimated'): Promise<RunEvent[]> => runIn(session, sql, tabId, plan)

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-blanks-'))
  session = await EngineSession.open(':memory:')
})

afterAll(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('the zero-width spaces DuckDB reads as blanks', () => {
  it('are trimmed as the other blanks are, and nothing DuckDB does not skip is', () => {
    expect(trimBlanksStart('\u200b\u2060 \u00a0select 1 ')).toBe('select 1 ')
    expect(trimBlanks('\u200b select 1\u2060\ufeff')).toBe('select 1')
    // JavaScript's trim() takes these for blanks; DuckDB does not.
    expect(trimBlanks('\u2028select 1\u2029')).toBe('\u2028select 1\u2029')
  })

  it('do not stay on the statements a batch is split into', () => {
    expect(splitStatements('\u200bUSE archive;\u2060 select 1\u200b;')).toEqual(['USE archive', 'select 1'])
  })

  it('do not hide the word a statement starts with', () => {
    expect(firstWord('\u200bROLLBACK')).toBe('rollback')
    expect(firstWord('\u2060-- note\n\u200bcommit')).toBe('commit')
    expect(estimateOf('\u200bUSE archive')).toEqual({ kind: 'use' })
    expect(estimateOf('\u2060explain\u200b analyze\u200b pragma database_list')).toEqual({ kind: 'skip', word: 'PRAGMA' })
    expect(estimateOf('\u200bselect 1')).toEqual({ kind: 'plan', sql: 'select 1' })
  })

  it('are taken off the statement a profile reports', () => {
    const profile = { query: { sql: '\u200bselect 1;\u2060', total_time: 0 }, children: [{ name: 'PROJECTION', children: [] }] }
    expect(planFromProfile(JSON.stringify(profile), 'fallback').sql).toBe('select 1')
  })

  it('do not keep an estimated plan from stopping at USE', async () => {
    await run("attach ':memory:' as other; create table other.o (a integer)", 'setup')
    const events = await run('select 1; \u200bUSE other; select * from o', 'estimate', 'estimated')
    expect(texts(events).join('\n')).toContain('Stopped at: USE other')
    expect(end(events).status).toBe('ok')
  })

  it('do not keep a ROLLBACK from ending a transaction on a database that was detached', async () => {
    const x = await session.attach({ path: join(dir, 'x.duckdb'), readOnly: false, create: true })
    await run(`create table ${x.name}.t(i int)`, 'setup')
    expect(end(await run(`use ${x.name}; begin; insert into t values (1);`, 'A')).status).toBe('ok')
    expect(end(await run(`detach ${x.name}`, 'B')).status).toBe('ok')
    expect(await session.openTransaction('A')).toBe(true)
    const rolledBack = await run('\u200bROLLBACK', 'A')
    expect(end(rolledBack).status).toBe('ok')
    expect(await session.openTransaction('A')).toBe(false)
  })
})

describe('withoutBlanks', () => {
  it('takes out the blanks DuckDB skips, zero-width ones too, and keeps the ones it does not skip', () => {
    expect(withoutBlanks('select\u200b 1,\u00a0\t2\r\n\u2060')).toBe('select1,2')
    // DuckDB reads U+2028, U+2029 and U+1680 as text, not as blanks.
    expect(withoutBlanks('a\u2028b\u2029c\u1680d')).toBe('a\u2028b\u2029c\u1680d')
  })
})
