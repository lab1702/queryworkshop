import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { macroSignatures } from '../src/engine/macros'
import { EngineSession } from '../src/engine/session'
import type { MacroScriptAction, RunEvent } from '../src/shared/protocol'

let session: EngineSession
// A file a macro reads: DuckDB looks at it when the macro is made, and it is gone by the time the macro is scripted.
const folder = mkdtempSync(join(tmpdir(), 'queryworkshop-macros-'))
const file = join(folder, 'gone.csv')

async function run(sql: string, tabId = 'tab'): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId: crypto.randomUUID(), sql }, (event) => events.push(event))
  return events
}

const status = (events: RunEvent[]): string => (events.at(-1) as Extract<RunEvent, { type: 'runEnd' }>).status
const errors = (events: RunEvent[]): string[] =>
  events.flatMap((event) => (event.type === 'message' && event.severity === 'error' ? [event.text] : []))
const rows = (events: RunEvent[]): unknown[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))

const script = (action: MacroScriptAction, name: string, table = false, database = 'memory', schema = 'main'): Promise<string> =>
  session.scriptMacro({ action, database, schema, name, table })

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
  writeFileSync(file, 'a\n1\n')
  const setup = await run(`
    create macro add_tax(x, rate := 0.2) as x * (1 + rate);
    create macro over(a) as a, (a, b := 'z' || 'y') as a || b;
    create macro typed(a INTEGER, b VARCHAR := 'q') as a;
    create macro tt(n := 3) as table select n as n;
    create macro twice(n) as table select * from range(n) union all select * from range(n);
    create macro f(a) as a + 1;
    create macro tsf(a) as table (select a as x), (a, b) as table (select a + b as x);
    create macro f(a) as table select a as a;
    create macro reads_file(p) as table select * from read_csv('${file.replaceAll("'", "''")}');
    create macro shaped(a := [1, 2], b := {'k': 'v, )'}, c := DATE '2020-01-01') as 1;
    attach ':memory:' as copy;
    attach ':memory:' as "my db";
    create schema "my db"."s 1";
    create macro "my db"."s 1"."we""ird"(x INTEGER, "p q" := 'a,''b)') as x;
    create macro "my db"."s 1"."go"() as 1;
  `)
  expect(errors(setup)).toEqual([])
  expect(status(setup)).toBe('ok')
  rmSync(file)
})

afterAll(async () => {
  session.close()
  rmSync(folder, { recursive: true, force: true })
})

describe('macros in the catalog', () => {
  it('lists each macro once, with its overloads, kind and parameters', async () => {
    const catalog = await session.catalog()
    const memory = catalog.find((database) => database.name === 'memory')
    expect(memory?.macros.map((macro) => `${macro.schema}.${macro.name}${macro.table ? ' (table)' : ''}`)).toEqual([
      'main.add_tax',
      'main.f',
      'main.f (table)',
      'main.over',
      'main.reads_file (table)',
      'main.shaped',
      'main.tsf (table)',
      'main.tt (table)',
      'main.twice (table)',
      'main.typed'
    ])
    expect(memory?.macros.find((macro) => macro.name === 'over')?.overloads).toEqual([
      [{ name: 'a', type: null }],
      [
        { name: 'a', type: null },
        { name: 'b', type: null }
      ]
    ])
    expect(memory?.macros.find((macro) => macro.name === 'typed')?.overloads).toEqual([
      [
        { name: 'a', type: 'INTEGER' },
        { name: 'b', type: 'VARCHAR' }
      ]
    ])
    const other = catalog.find((database) => database.name === 'my db')
    expect(other?.macros.map((macro) => `${macro.schema}.${macro.name}`)).toEqual(['s 1.go', 's 1.we"ird'])
    // Macros are not tables: completion, which reads `objects`, does not offer them after FROM.
    expect(other?.objects).toEqual([])
  })

  it('learns of a new macro, and forgets a dropped one', async () => {
    expect(status(await run('create macro later(x) as x'))).toBe('ok')
    const names = async (): Promise<string[]> =>
      (await session.catalog()).find((database) => database.name === 'memory')?.macros.map((macro) => macro.name) ?? []
    expect(await names()).toContain('later')
    expect(status(await run('drop macro later'))).toBe('ok')
    expect(await names()).not.toContain('later')
  })
})

describe('scripts for a macro', () => {
  it('writes CREATE with the defaults DuckDB keeps, and it makes the same macro again', async () => {
    const create = await script('create', 'add_tax')
    expect(create).toBe('CREATE MACRO main.add_tax(x, rate := 0.2) AS (x * (1 + rate));')
    const copy = await run(`use copy; ${create}`, 'copy')
    expect(errors(copy)).toEqual([])
    expect(await script('create', 'add_tax', false, 'copy')).toBe(create)
    expect(rows(await run('select copy.main.add_tax(10, rate := 0.5)', 'copy'))).toEqual([['15.0']])
  })

  it('writes every overload in one statement', async () => {
    const create = await script('create', 'over')
    expect(create).toMatch(/^CREATE MACRO main\.over\(a\) AS a,\s+\(a, b := 'zy'\) AS \(a \|\| b\);$/)
    const copy = await run(`use copy; ${create}; select over('x', b := 'w')`, 'copy')
    expect(errors(copy)).toEqual([])
    expect(rows(copy)).toEqual([['xw']])
  })

  it('keeps declared types, and quotes awkward names', async () => {
    expect(await script('create', 'typed')).toBe("CREATE MACRO main.typed(a INTEGER, b VARCHAR := 'q') AS a;")
    const weird = await script('create', 'we"ird', false, 'my db', 's 1')
    expect(weird).toBe(`CREATE MACRO "s 1"."we""ird"(x INTEGER, "p q" := 'a,''b)') AS x;`)
    const copy = await run(`use copy; create schema "s 1"; ${weird}; select "s 1"."we""ird"(4, "p q" := 'z')`, 'copy')
    expect(errors(copy)).toEqual([])
    expect(rows(copy)).toEqual([[4]])
  })

  it('reads defaults that hold commas, brackets and quotes', async () => {
    const create = await script('create', 'shaped')
    expect(create).not.toMatch(/^--/)
    const copy = await run(`use copy; ${create}; select shaped()`, 'copy')
    expect(errors(copy)).toEqual([])
  })

  it('writes a table macro AS TABLE', async () => {
    const create = await script('create', 'tt', true)
    expect(create).toMatch(/^CREATE MACRO main\.tt\(n := 3\) AS TABLE\s+SELECT n AS n;$/)
    const copy = await run(`use copy; ${create}; select * from tt()`, 'copy')
    expect(errors(copy)).toEqual([])
    expect(rows(copy)).toEqual([[3]])
  })

  it('brackets the query of each overload of a table macro', async () => {
    const create = await script('create', 'tsf', true)
    const copy = await run(`use copy; ${create}; select * from tsf(1) union all select * from tsf(1, 2)`, 'copy')
    expect(errors(copy)).toEqual([])
    expect(rows(copy)).toEqual([[1], [3]])
  })

  it('tells a table macro from a macro of the same name', async () => {
    expect(await script('create', 'f')).toBe('CREATE MACRO main.f(a) AS (a + 1);')
    expect(await script('create', 'f', true)).toMatch(/^CREATE MACRO main\.f\(a\) AS TABLE\s+SELECT a AS a;$/)
    expect(await script('drop', 'f')).toBe('DROP MACRO memory.main.f;')
    expect(await script('drop', 'f', true)).toBe('DROP MACRO TABLE memory.main.f;')
  })

  it('finds the defaults without reading what the body reads', async () => {
    // Were the body looked at, the missing file would fail the call before DuckDB listed the macro.
    expect(await script('create', 'reads_file', true)).toMatch(/^CREATE MACRO main\.reads_file\(p\) AS TABLE\s/)
  })

  it('writes SELECT with a placeholder for each value a call must give', async () => {
    expect(await script('select', 'add_tax')).toBe('SELECT memory.main.add_tax(<x>);')
    expect(await script('select', 'typed')).toBe('SELECT memory.main.typed(<a, INTEGER>);')
    // Overloads that take the same values are one call.
    expect(await script('select', 'over')).toBe('SELECT memory.main.over(<a>);')
    expect(await script('select', 'f', true)).toBe('SELECT *\nFROM memory.main.f(<a>);')
    expect(await script('select', 'twice', true)).toBe('SELECT *\nFROM memory.main.twice(<n>);')
    // With nothing to fill in, it runs as it is.
    const top = await script('select', 'tt', true)
    expect(top).toBe('SELECT *\nFROM memory.main.tt();')
    expect(rows(await run(top))).toEqual([[3]])
  })

  it('quotes a macro named "go", which would otherwise end a batch', async () => {
    const drop = await script('drop', 'go', false, 'my db', 's 1')
    expect(drop).toBe('DROP MACRO "my db"."s 1"."go";')
    expect(await script('create', 'go', false, 'my db', 's 1')).toBe('CREATE MACRO "s 1"."go"() AS 1;')
  })

  it('says when a macro has gone', async () => {
    await expect(script('create', 'nothing_here')).rejects.toThrow(/no longer exists/)
    // A table macro is not found by asking for a macro of its name.
    await expect(script('create', 'tt')).rejects.toThrow(/no longer exists/)
  })
})

describe('macroSignatures', () => {
  const overloads = [[{ name: 'a', type: null }], [{ name: 'a', type: null }, { name: 'b', type: 'INTEGER' }]]

  it('reads each overload with its defaults, in the order DuckDB lists them', () => {
    const message = `Binder Error: Macro f() does not support the supplied arguments.\nCandidate macros:\n\tf(a, b INTEGER := 1)\n\tf(a)\n\nLINE 1: ...`
    expect(macroSignatures(message, 'f', overloads)).toEqual([
      {
        overload: 1,
        parameters: [
          { name: 'a', type: null, default: null },
          { name: 'b', type: 'INTEGER', default: '1' }
        ]
      },
      { overload: 0, parameters: [{ name: 'a', type: null, default: null }] }
    ])
  })

  it('gives up on anything it cannot match to the catalog', () => {
    const ok = 'Candidate macros:\n\tf(a)\n\tf(a, b INTEGER)'
    expect(macroSignatures(ok, 'f', overloads)).not.toBeNull()
    // An overload missing, one too many, another name, another parameter, another type, an unclosed default.
    expect(macroSignatures('Candidate macros:\n\tf(a)', 'f', overloads)).toBeNull()
    expect(macroSignatures(`${ok}\n\tf(c)`, 'f', overloads)).toBeNull()
    expect(macroSignatures('Candidate macros:\n\tg(a)\n\tg(a, b INTEGER)', 'f', overloads)).toBeNull()
    expect(macroSignatures('Candidate macros:\n\tf(z)\n\tf(a, b INTEGER)', 'f', overloads)).toBeNull()
    expect(macroSignatures('Candidate macros:\n\tf(a)\n\tf(a, b VARCHAR)', 'f', overloads)).toBeNull()
    expect(macroSignatures("Candidate macros:\n\tf(a)\n\tf(a, b INTEGER := 'x)", 'f', overloads)).toBeNull()
    expect(macroSignatures('Catalog Error: no such macro', 'f', overloads)).toBeNull()
  })
})
