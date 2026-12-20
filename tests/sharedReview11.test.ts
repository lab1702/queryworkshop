// E'...' strings: a quote after an `e` starts one only when the `e` is a word of its own, and
// not the end of a longer name, a name with letters outside ASCII among them.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { splitBatches } from '../src/shared/batches'
import { complete } from '../src/shared/completion'
import type { CompletionContext } from '../src/shared/completion'
import { splitStatements } from '../src/shared/plans'
import type { RunEvent } from '../src/shared/protocol'
import { scanSql } from '../src/shared/tokens'

let session: EngineSession
let context: CompletionContext
let runCounter = 0

type RunEnd = Extract<RunEvent, { type: 'runEnd' }>
type ResultStart = Extract<RunEvent, { type: 'resultStart' }>

async function run(sql: string, tabId = 'tab', plan?: 'estimated'): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql, plan }, (event) => events.push(event))
  return events
}

const texts = (events: RunEvent[]): string[] => events.flatMap((event) => (event.type === 'message' ? [event.text] : []))
const end = (events: RunEvent[]): RunEnd => events.at(-1) as RunEnd

// A type is one of the names that can stand before a string, as in `äe 'x'`.
const BATCH = "SELECT äe'x\\' AS v; SELECT 2 AS w; -- '"

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
  await run('create type äe as varchar; create type ée as varchar', 'setup')
  context = {
    catalog: await session.catalog(),
    database: 'memory',
    vocabulary: await session.vocabulary()
  }
})

afterAll(() => {
  session.close()
})

describe('splitStatements after a name that ends in e', () => {
  it('reads a plain string after a name with a letter outside ASCII, as DuckDB does', () => {
    expect(splitStatements(BATCH)).toEqual(["SELECT äe'x\\' AS v", 'SELECT 2 AS w'])
    expect(splitStatements("select ée'a\\'; select 2")).toEqual(["select ée'a\\'", 'select 2'])
  })

  it('still reads E on its own as the start of a string with backslash escapes', () => {
    expect(splitStatements("select e'it\\'s; still'; select 2")).toEqual(["select e'it\\'s; still'", 'select 2'])
    expect(splitStatements("select (E'\\'; x'); select 2")).toEqual(["select (E'\\'; x')", 'select 2'])
  })

  it('reads a plain string after an ASCII name that ends in e, as before', () => {
    expect(splitStatements("select type'a\\'; select 2")).toEqual(["select type'a\\'", 'select 2'])
  })
})

describe('the scanners agree with DuckDB on a string after äe', () => {
  it('as DuckDB counts the statements', async () => {
    const extracted = await (await import('@duckdb/node-api')).DuckDBInstance.create(':memory:').then(async (instance) => {
      const connection = await instance.connect()
      await connection.run('create type äe as varchar')
      const count = (await connection.extractStatements(BATCH)).count
      connection.closeSync()
      instance.closeSync()
      return count
    })
    expect(extracted).toBe(2)
    expect(splitStatements(BATCH)).toHaveLength(extracted)
    expect(scanSql(BATCH).tokens.filter((token) => token === ';')).toHaveLength(2)
    expect(scanSql(BATCH).open).toBe(false)
  })

  it('for GO lines and for completion too', () => {
    const script = "SELECT äe'x\\';\nGO\nSELECT 2 -- '"
    expect(splitBatches(script).map((batch) => batch.sql.trim())).toEqual(["SELECT äe'x\\';", "SELECT 2 -- '"])
    // Past the string, names are offered: the cursor is not taken to be inside it.
    const text = "SELECT äe'x\\' AS v; SELECT "
    expect(complete(text, text.length, context).items.length).toBeGreaterThan(0)
  })
})

describe('a batch with a string after äe', () => {
  it('gives each result the statement it came from', async () => {
    const events = await run(BATCH)
    expect(end(events).status).toBe('ok')
    const sources = events.flatMap((event) => (event.type === 'resultStart' ? [(event as ResultStart).source?.sql] : []))
    expect(sources).toEqual(["SELECT äe'x\\' AS v", 'SELECT 2 AS w'])
  })

  it('has an estimated plan for each statement', async () => {
    const events = await run(BATCH, 'estimate', 'estimated')
    expect(texts(events).join('\n')).not.toContain('could not be read as one statement')
    expect(events.filter((event) => event.type === 'plan')).toHaveLength(2)
    expect(end(events).status).toBe('ok')
  })
})

describe('completion in databases whose names differ only in a letter outside A to Z', () => {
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
