import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { complete } from '../src/shared/completion'
import type { CompletionContext, CompletionItem } from '../src/shared/completion'
import { estimateOf, firstWord, planFromProfile, splitStatements } from '../src/shared/plans'
import type { RunEvent } from '../src/shared/protocol'
import { trimBlanks, trimBlanksStart, withoutBlanks } from '../src/shared/tokens'

let dir: string
let session: EngineSession
let context: CompletionContext
let runCounter = 0

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>

async function run(sql: string, tabId = 'tab', plan?: 'estimated'): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql, plan }, (event) => events.push(event))
  return events
}

const texts = (events: RunEvent[]): string[] => events.flatMap((event) => (event.type === 'message' ? [event.text] : []))
const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-review10-'))
  session = await EngineSession.open(':memory:')
  await run('create table tree(id integer, parent_id integer); create table orders(id integer, total integer)', 'setup')
  context = {
    catalog: await session.catalog(),
    database: 'memory',
    vocabulary: await session.vocabulary()
  }
})

afterAll(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

/** Completes at the `|` in `sql`. */
function at(sql: string): CompletionItem[] {
  const offset = sql.indexOf('|')
  return complete(sql.replace('|', ''), offset, context).items
}

const labels = (sql: string, kind?: CompletionItem['kind']): string[] =>
  at(sql)
    .filter((item) => kind === undefined || item.kind === kind)
    .map((item) => item.label)

describe('a name defined in WITH RECURSIVE, inside its own brackets', () => {
  const anchor = 'with recursive tree as (select 1 as depth union all '

  it('is the query itself after the UNION, and hides the table of that name there', () => {
    expect(labels(`${anchor}select depth + 1 from tree where tree.| < 5) select * from tree`)).toEqual(['depth'])
    expect(labels(`${anchor}select | from tree) select * from tree`, 'column')).toEqual(['depth'])
    // In a subquery of that part, and with USING KEY, it is still the query.
    expect(labels(`${anchor}select depth + 1 from tree where depth < (select max(t.|) from tree t)) select 1`)).toEqual(['depth'])
    const keyed = 'with recursive tree(depth) using key (depth) as (select 1 union select depth + 1 from tree where tree.| < 3) select 1'
    expect(labels(keyed)).toEqual(['depth'])
    // An INTERSECT binds tighter than the UNION, so it is part of what follows it.
    expect(labels(`${anchor}select depth + 1 from tree where tree.| > 0 intersect select 2) select 1`)).toEqual(['depth'])
  })

  it('is the table before the UNION, as DuckDB reads it', () => {
    expect(labels('with recursive tree as (select | from tree union all select 1, 2) select 1', 'column')).toContain('parent_id')
    expect(labels('with recursive tree as (select * from tree where tree.| union all select 1, 2) select 1')).toEqual([
      'id',
      'parent_id'
    ])
    // With several UNIONs only the last one starts the part that reads the query.
    expect(
      labels('with recursive tree as (select 1 as depth union all select id from tree t where t.| union all select 3) select 1')
    ).toEqual(['id', 'parent_id'])
  })

  it('is the table where DuckDB does not make the query recursive', () => {
    // No UNION, UNION BY NAME, or an EXCEPT after the UNION.
    expect(labels('with recursive tree as (select * from tree where tree.|) select 1')).toEqual(['id', 'parent_id'])
    expect(labels(`${anchor.replace('union all', 'union by name')}select * from tree where tree.|) select 1`)).toEqual([
      'id',
      'parent_id'
    ])
    expect(labels(`${anchor}select id from tree where tree.| > 0 except select 2) select 1`)).toEqual(['id', 'parent_id'])
  })

  it('still reads the table inside its own brackets without RECURSIVE', () => {
    expect(labels('with tree as (select 1 as depth union all select * from tree where tree.|) select 1')).toEqual([
      'id',
      'parent_id'
    ])
  })
})

describe('where a name defined in WITH hides a table', () => {
  it('does in the queries after it in the list and in the query the list is for', () => {
    const recursive = 'with recursive tree as (select 1 as depth union all select depth + 1 from tree where depth < 3)'
    expect(labels(`${recursive}, b as (select tree.| from tree) select 1`)).toEqual(['depth'])
    expect(labels(`${recursive} select tree.| from tree`)).toEqual(['depth'])
  })

  it('does not in the queries before it in the list, which read the table', () => {
    const later = 'tree as (select 1 as depth union all select depth + 1 from tree where depth < 3)'
    expect(labels(`with recursive a as (select tree.| from tree), ${later} select * from a`)).toEqual(['id', 'parent_id'])
    expect(labels('with a as (select orders.| from orders), orders as (select 1 as x) select * from a')).toEqual([
      'id',
      'total'
    ])
  })

  it('does not outside the brackets its WITH list is in', () => {
    const sql = 'select * from (with tree as (select 1 as depth) select * from tree) s, tree t where t.|'
    expect(labels(sql)).toEqual(['id', 'parent_id'])
    expect(labels('select * from (with tree as (select 1 as depth) select tree.| from tree) s')).toEqual(['depth'])
  })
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
