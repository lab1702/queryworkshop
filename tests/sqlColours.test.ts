/** What the editor colours in a script: which words are keywords, and that every colour can be read. */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DuckDBInstance } from '@duckdb/node-api'
import { language as base } from 'monaco-editor/languages/definitions/sql/sql.js'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { duckdbLanguage } from '../src/renderer/src/sqlLanguage'
import { EDITOR_COLOURS } from '../src/renderer/src/theme'
import type { Theme } from '../src/shared/protocol'

interface Lexed {
  tokens: { offset: number; type: string }[]
  endState: unknown
}
let tokenizer: { getInitialState(): unknown; tokenize(line: string, hasEOL: boolean, state: unknown): Lexed }

beforeAll(async () => {
  // Monaco's own tokenizer, which needs no page: only the editor around it does.
  const editor = dirname(createRequire(import.meta.url).resolve('monaco-editor/editor/editor.api.js'))
  const load = (path: string): Promise<Record<string, any>> => import(pathToFileURL(join(editor, path)).href)
  const { compile } = await load('standalone/common/monarch/monarchCompile.js')
  const { MonarchTokenizer } = await load('standalone/common/monarch/monarchLexer.js')
  tokenizer = new MonarchTokenizer(
    { languageIdCodec: { encodeLanguageId: () => 1 } },
    {},
    'sql',
    compile('sql', duckdbLanguage),
    { getValue: () => 20_000, onDidChangeConfiguration: () => ({ dispose: vi.fn() }) }
  )
})

/** The words of a script, each with the kind of token it is in. */
function kinds(script: string): [string, string][] {
  const found: [string, string][] = []
  let state = tokenizer.getInitialState()
  for (const line of script.split('\n')) {
    const { tokens, endState } = tokenizer.tokenize(line, true, state)
    state = endState
    tokens.forEach(({ offset, type }, index) => {
      const text = line.slice(offset, tokens[index + 1]?.offset ?? line.length)
      for (const word of text.match(/[^\s,;().]+/g) ?? []) found.push([word, type.replace(/\.sql$/, '')])
    })
  }
  return found
}

/** The words of a script that are of a kind. */
const of = (kind: string, script: string): string[] =>
  kinds(script)
    .filter(([, type]) => type.split('.')[0] === kind)
    .map(([word]) => word)

describe('the keywords of a script', () => {
  it.each([
    ['select * from t qualify row_number() over (partition by a) = 1', 'select from qualify over partition by'],
    ['SUMMARIZE t', 'SUMMARIZE'],
    ['install httpfs; load httpfs;', 'install load'],
    ['force install x from y', 'force install from'],
    ['copy t to $x', 'copy to'],
    ["attach 'x.db' as x; detach x; use y; pragma database_list; describe t", 'attach as detach use pragma describe'],
    ['create or replace temp macro f(x) as x + 1', 'create replace temp macro as'],
    ['create table if not exists t(id integer primary key, d date)', 'create table if integer primary key date'],
    ['select * exclude (a) from t', 'select exclude from'],
    ['select x::json, y::struct(a int)', 'select json struct int'],
    ['select sum(a) over (rows between 3 preceding and current row)', 'select over rows preceding current row'],
    ['select a from t order by a nulls first', 'select from order by nulls first'],
    ['explain analyze select 1', 'explain analyze select'],
    ['select 1\ngo\nload x', 'select go load'],
    ['begin transaction; commit;', 'begin transaction commit']
  ])('%s', (script, wanted) => expect(of('keyword', script)).toEqual(wanted.split(' ')))

  it('are coloured as JOIN is where they join and compare', () => {
    const script = 'select * from a asof join b semi join c anti join d positional join e where x ilike y pivot unpivot'
    expect(of('operator', script).filter((word) => word !== '*')).toEqual(
      'asof join semi join anti join positional join ilike pivot unpivot'.split(' ')
    )
  })

  it('are none of the names columns have, bare, after a dot or as an alias', () => {
    const names =
      'name day key load month year hour type value level first last copy call index schema view position count rank size file action id'
    const columns = names.split(' ')
    expect(of('identifier', `select ${columns.join(', ')} from t`)).toEqual([...columns, 't'])
    expect(of('identifier', columns.map((name) => `t.${name}`).join(' + '))).toEqual(columns.flatMap((name) => ['t', name]))
    expect(of('identifier', `select ${columns.map((name) => `1 as ${name}`).join(', ')}`)).toEqual(columns)
    expect(of('identifier', `select\n  ${columns.join(',\n  ')}\nfrom t`)).toEqual([...columns, 't'])
    // A dot makes a name of any word.
    expect(of('identifier', 'select t.order, t.select')).toEqual(['t', 'order', 't', 'select'])
  })

  it('leave a function its colour only where it is called', () => {
    expect(of('predefined', 'select day(d), count(*), left(a, 1) from t left join u')).toEqual(['day', 'count', 'left'])
  })

  it('are found in lists and structs, which are no names in brackets as in SQL Server', () => {
    const script = "select [1, 'a', null], {'key': 2, 'b': true}, l[3] from t"
    expect(of('number', script).filter((word) => /\d/.test(word))).toEqual(['1', '2', '3'])
    expect(of('keyword', script)).toEqual(['select', 'true', 'from'])
    expect(of('identifier', script)).toEqual(['l', 't'])
  })

  it("are VALUES and TABLESAMPLE, as they were in Monaco's own SQL", () => {
    expect(of('keyword', "insert into t values (1, 'x')")).toEqual(['insert', 'into', 'values'])
    expect(of('keyword', 'select * from (values (1)) v(x)')).toEqual(['select', 'from', 'values'])
    expect(of('keyword', 'select * from t tablesample 10%')).toEqual(['select', 'from', 'tablesample'])
  })

  // Monaco's own SQL coloured these, and DuckDB takes none of them for a name: as plain words they would look like one.
  it('are every word DuckDB reserves that Monaco coloured', async () => {
    const instance = await DuckDBInstance.create(':memory:')
    const connection = await instance.connect()
    const reserved = (await connection.runAndReadAll("select keyword_name from duckdb_keywords() where keyword_category = 'reserved'"))
      .getRowsJson()
      .map(([word]) => String(word))
    connection.closeSync()
    instance.closeSync()
    const coloured = new Set([...base.keywords, ...base.operators].map((word: string) => word.toLowerCase()))
    const words = reserved.filter((word) => coloured.has(word))
    expect(words.length).toBeGreaterThan(40)
    for (const word of words) {
      const [kind] = kinds(`select a ${word} b`).find(([text]) => text === word)!.slice(1)
      expect(['keyword', 'operator'], word).toContain(kind.split('.')[0])
    }
  })

  it('are told apart from the rest of a word in any language', () => {
    expect(of('keyword', 'select désordre, order_no, prénom from t')).toEqual(['select', 'from'])
  })

  it('are not looked for in strings, comments and quoted names, over lines too', () => {
    expect(of('keyword', `select 'load\nqualify' from "order by" -- where\n/* from\nwhere */ where a`)).toEqual(['select', 'from', 'where'])
  })
})

describe('a string', () => {
  it.each([
    ["select $$ it's $$ from t", "$$ it's $$"],
    ["select $a$ it's $$ from $b$ or $a$ from t", "$a$ it's $$ from $b$ or $a$"],
    ["select $a$ from $$a$ from t", '$a$ from $$a$'],
    ["select $$ from\n where $5 $$ from t", '$$ from where $5 $$'],
    ["select e'it\\'s from', E'a\\\\' from t", "e'it\\'s from' E'a\\\\'"],
    ["select 'a\\' from t", "'a\\'"],
    ["select 'it''s from' from t", "'it''s from'"]
  ])('is all of %s', (script, wanted) => {
    expect(of('string', script)).toEqual(wanted.split(' '))
    expect(of('keyword', script)).toEqual(['select', 'from'])
  })

  it('is to Monaco what a name in quotes is too, where it closes no brackets, though it is coloured as a name', () => {
    const quoted = kinds('select "size (cm" from t').filter(([, type]) => type.split('.').includes('string'))
    expect(quoted.map(([word]) => word)).toEqual(['"', 'size', 'cm', '"'])
    expect(of('string', 'select "size (cm" from t')).toEqual([])
  })
})

/** How light a colour is to the eye, by WCAG 2. */
function luminance(hex: string): number {
  const [r, g, b] = [0, 2, 4]
    .map((at) => parseInt(hex.replace('#', '').slice(at, at + 2), 16) / 255)
    .map((part) => (part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a: string, b: string): number => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (light + 0.05) / (dark + 0.05)
}

describe("the editor's colours", () => {
  /** Monaco's own, which the themes keep: the background, the frame of the current line, and the selection. */
  const behind: Record<Theme, { background: string; line: string; selection: string; selectionContrast: number }> = {
    light: { background: '#fffffe', line: '#eeeeee', selection: '#add6ff', selectionContrast: 4.5 },
    dark: { background: '#1e1e1e', line: '#282828', selection: '#264f78', selectionContrast: 3 }
  }

  it.each(['light', 'dark'] as const)('can be read, also on the current line and in a selection (%s)', (theme) => {
    const { background, line, selection, selectionContrast } = behind[theme]
    const { rules, colors } = EDITOR_COLOURS[theme]
    expect(rules.map((rule) => rule.token)).toEqual(
      expect.arrayContaining(['keyword', 'string.sql', 'operator.sql', 'predefined.sql', 'comment', 'number'])
    )
    for (const { token, foreground } of rules) {
      expect(contrast(foreground, background), token).toBeGreaterThanOrEqual(4.5)
      expect(contrast(foreground, line), token).toBeGreaterThanOrEqual(4.5)
      expect(contrast(foreground, selection), token).toBeGreaterThanOrEqual(selectionContrast)
    }
    for (const [name, colour] of Object.entries(colors)) expect(contrast(colour, background), name).toBeGreaterThanOrEqual(4.5)
  })
})
