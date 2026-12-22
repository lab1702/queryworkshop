/** The user's macros in completion: by which name each is offered, and what is put in the script for it. */
import { beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error Monaco has no types for this part of it, which Editor.tsx reaches through InsertAsSnippet.
import { SnippetParser } from '../node_modules/monaco-editor/esm/vs/editor/contrib/snippet/browser/snippetParser.js'
import type { EngineSession } from '../src/engine/session'
import { completionOver } from './helpers/completionOver'

describe("the user's macros", () => {
  const { at, labels, opened } = completionOver(`
    create table orders(id integer, status varchar, total decimal(10,2), tags varchar[]);
    attach ':memory:' as archive;
    create schema s2;
    create schema only_macros;
    create macro archive.main.arch_fx(x) as x + 1;
    create macro archive.main.arch_tm() as table select 1 as a;
    create macro s2.s2_fx(x) as x + 1;
    create macro only_macros.om_fx(x) as x + 1;
    create macro MyFx(x) as x + 2;
    create macro "my fx"(x) as x + 3;
    create macro s2."Ödd"(x) as x + 4;
    create macro main_tm() as table select 1 as b;
  `)
  let session: EngineSession
  beforeAll(() => {
    session = opened().session
  })

  /** What each function suggested at the `|` puts in the script, by its label. */
  const inserts = (sql: string, database = 'memory'): Map<string, string> =>
    new Map(at(sql, database).flatMap((item) => (item.kind === 'function' ? [[item.label, item.insertText]] : [])))

  it("writes a macro outside the main schema of the window's database with its schema, and database", () => {
    const found = inserts('select |')
    expect(found.get('archive.main.arch_fx')).toBe('archive.main.arch_fx($0)')
    expect(found.get('s2.s2_fx')).toBe('s2.s2_fx($0)')
    expect(found.get('s2.Ödd')).toBe('s2."Ödd"($0)')
    // Never by its bare name, by which DuckDB would not find it. This rests on the engine's
    // vocabulary holding DuckDB's own functions only.
    expect(found.has('arch_fx')).toBe(false)
    expect(found.has('s2_fx')).toBe(false)
  })

  it('offers a macro of the main schema by its name, whatever its case, quoted where it needs quotes', () => {
    const found = inserts('select |')
    expect(found.get('MyFx')).toBe('MyFx($0)')
    expect(found.get('my fx')).toBe('"my fx"($0)')
    expect(at('select |').find((item) => item.label === 'MyFx')?.detail).toBe('(x) · macro in memory.main')
  })

  it("goes by the window's database", () => {
    const found = inserts('select |', 'archive')
    expect(found.get('arch_fx')).toBe('arch_fx($0)')
    expect(found.get('memory.main.MyFx')).toBe('memory.main.MyFx($0)')
    expect(found.get('memory.s2.s2_fx')).toBe('memory.s2.s2_fx($0)')
  })

  it('offers table macros after FROM and the others in an expression', () => {
    expect(labels('select * from |', 'function')).toEqual(expect.arrayContaining(['main_tm', 'archive.main.arch_tm']))
    expect(labels('select * from |', 'function')).not.toContain('MyFx')
    expect(labels('select |', 'function')).not.toContain('main_tm')
  })

  it('leaves out the brackets when the call already has them', () => {
    expect(inserts('select s2|(1)').get('s2.s2_fx')).toBe('s2.s2_fx')
  })

  it('offers the macros of a schema or database after its name and a dot', () => {
    expect(inserts('select s2.|').get('s2_fx')).toBe('s2_fx($0)')
    expect(inserts('select s2.|').get('Ödd')).toBe('"Ödd"($0)')
    expect(inserts('select archive.|').get('arch_fx')).toBe('arch_fx($0)')
    expect(inserts('select archive.main.|').get('arch_fx')).toBe('arch_fx($0)')
    expect(inserts('select * from archive.|').get('arch_tm')).toBe('arch_tm($0)')
    expect(inserts('select * from archive.|').has('arch_fx')).toBe(false)
  })

  it('offers a schema that holds nothing but macros', () => {
    expect(labels('select * from |', 'schema')).toContain('only_macros')
  })

  it('suggests calls that run', async () => {
    for (const call of ['archive.main.arch_fx(1)', 's2.s2_fx(1)', 's2."Ödd"(1)', 'MyFx(1)', '"my fx"(1)']) {
      const events: { type: string }[] = []
      await session.run({ type: 'run', tabId: 'check', runId: call, sql: `select ${call}` }, (event) => events.push(event))
      expect(events.at(-1), call).toMatchObject({ type: 'runEnd', status: 'ok' })
    }
  })
})

describe('a macro with a $ in its name', () => {
  const { at } = completionOver(`
    create macro "net$total"(a) as a * 2;
    create macro "zz$1"(a) as a * 2;
    create macro "a\\b}$"(a) as a * 2;
    create schema "s$1";
    create macro "s$1"."m$2"(a) as a;
    attach ':memory:' as "db$x";
    create macro "db$x".main."m$0"(a) as a;
  `)

  /** What the editor puts in the script for the function suggested as `label` at the `|`, and where the cursor goes. */
  const inserted = (sql: string, label: string): { text: string; cursor: number } => {
    const item = at(sql).find((candidate) => candidate.kind === 'function' && candidate.label === label)!
    expect(item.snippet).toBe(true)
    const snippet = new SnippetParser().parse(item.insertText)
    return { text: snippet.toString(), cursor: snippet.offset(snippet.placeholders[0]) }
  }

  it('is put in the script by its own name, with the cursor in its brackets', () => {
    for (const [sql, label, text] of [
      ['select net|', 'net$total', '"net$total"()'],
      ['select zz|', 'zz$1', '"zz$1"()'],
      ['select |', 'a\\b}$', '"a\\b}$"()'],
      ['select |', 's$1.m$2', '"s$1"."m$2"()'],
      ['select |', 'db$x.main.m$0', '"db$x".main."m$0"()'],
      ['select "s$1".|', 'm$2', '"m$2"()']
    ]) {
      expect(inserted(sql, label), label).toEqual({ text, cursor: text.length - 1 })
    }
  })

  it('is written as it is where the brackets are already there, as that is no snippet', () => {
    const item = at('select net|(1)').find(({ label }) => label === 'net$total')
    expect(item).toMatchObject({ insertText: '"net$total"' })
    expect(item?.snippet).toBeUndefined()
  })
})
