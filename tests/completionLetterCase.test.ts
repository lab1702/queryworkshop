/** Completion among names that differ only in the case of a letter outside A to Z, which DuckDB keeps apart. */
import { beforeAll, describe, expect, it } from 'vitest'
import type { EngineSession } from '../src/engine/session'
import { complete } from '../src/shared/completion'
import type { CompletionContext } from '../src/shared/completion'
import type { RunEvent } from '../src/shared/protocol'
import { completionOver } from './helpers/completionOver'
import { end, runIn } from './helpers/runEvents'

describe('names that differ only in the case of a letter outside A to Z', () => {
  const { labels } = completionOver(`
    create table orders(id integer, status varchar, total decimal(10,2), tags varchar[]);
    create table u("Äb" integer, "äb" integer);
    attach ':memory:' as "Äpfel";
    attach ':memory:' as "äpfel";
  `)

  it('offers both, as DuckDB keeps both', () => {
    expect(labels('use |', 'database')).toEqual(expect.arrayContaining(['Äpfel', 'äpfel']))
    expect(labels('select | from u', 'column')).toEqual(['Äb', 'äb'])
  })

  it('still offers a name once when the same name is found twice', () => {
    expect(labels('select | from orders join orders o2 using (id)', 'column').filter((name) => name === 'id')).toEqual(['id'])
  })
})

describe('completion in databases whose names differ only in a letter outside A to Z', () => {
  const { opened } = completionOver('create type äe as varchar; create type ée as varchar')
  let session: EngineSession
  let context: CompletionContext
  beforeAll(() => {
    ;({ session, context } = opened())
  })

  const run = (sql: string, tabId: string): Promise<RunEvent[]> => runIn(session, sql, tabId)

  it('offers the tables of the database the window is in, and not those of the other one', async () => {
    const made = await run(
      `attach ':memory:' as "Äpfel"; create table "Äpfel".main.upper_only (a int); ` +
        `attach ':memory:' as "äpfel"; create table "äpfel".main.lower_only (b int)`,
      'names'
    )
    expect(end(made).status).toBe('ok')
    const catalog = await session.catalog()
    const offered = (database: string): string[] =>
      complete('select * from ', 14, { ...context, catalog, database }).items.map((item) => item.label)
    expect(offered('äpfel')).toContain('lower_only')
    expect(offered('äpfel')).not.toContain('upper_only')
    expect(offered('Äpfel')).toContain('upper_only')
    expect(offered('Äpfel')).not.toContain('lower_only')
    // A name DuckDB folds onto one of them is that one.
    expect(offered('ÄPFEL')).toContain('upper_only')
  })
})
