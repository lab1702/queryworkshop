/**
 * What completion offers where a table is named, over the tables of the statements it is typed through word by word. In a
 * file of its own, as some of it is timed.
 */
import { describe, expect, it } from 'vitest'
import { complete, offeredUnasked } from '../src/shared/completion'
import type { CompletionItem } from '../src/shared/completion'
import { kept, overStatementTables, tabTakes } from './helpers/completionEveryWord'

const { opened } = overStatementTables()

describe('where a table is named', () => {
  /** What the editor shows when the word before `|` is typed a letter at a time: the list that opened by itself. */
  const shownAt = (marked: string): { shown: CompletionItem[] | null; typed: string } => {
    const at = marked.indexOf('|')
    const before = marked.slice(0, at).replace(/\w+$/, '')
    const typed = marked.slice(before.length, at)
    let shown: CompletionItem[] | null = null
    for (let k = 1; k <= typed.length; k++) {
      const text = before + typed.slice(0, k)
      const unasked = offeredUnasked(complete(text, text.length, opened().context), typed.slice(0, k))
      if (shown === null || !shown.some((item) => kept(item, typed.slice(0, k)))) {
        shown = unasked.some((item) => kept(item, typed.slice(0, k))) ? unasked : null
      }
    }
    return { shown, typed }
  }

  // The user's table whose name starts with the letters, and a keyword only where no name does.
  it.each([
    ['select * from l|', 'lineitem'],
    ['select * from la|', 'lateral'],
    ['select * from orders join l|', 'lineitem'],
    ['select * from orders o, l|', 'lineitem'],
    ['drop table i|', 'items'],
    ['drop table if|', 'if'],
    ['alter table i|', 'items'],
    ['drop view i|', 'items'],
    ['describe s|', 'sales'],
    ['describe sel|', 'select'],
    ['summarize f|', 'flights'],
    ['summarize fr|', 'from'],
    // DuckDB takes no table function after DESCRIBE and SUMMARIZE: describe range(3) is an error.
    ['describe se|', 'select'],
    ['summarize se|', 'select'],
    ['describe w|', 'with'],
    ['summarize w|', 'with'],
    ['delete from orders using s|', 'sales'],
    ['merge into orders using s|', 'sales'],
    // DuckDB takes SAMPLE after the USING of a query's FROM, and nothing else there.
    ['select * from orders using s|', 'sample'],
    ['select * from orders o join customers c on true using s|', 'sample'],
    ['select * from orders natural left outer join items using s|', 'sample'],
    ['select * from orders natural full outer join items using s|', 'sample'],
    ['select * from orders natural right outer join items using s|', 'sample'],
    // The name CREATE makes is a new one, which a table that is there already cannot be given, and may be "i".
    ['create table i|', null],
    ['create table if|', 'if']
  ])('Tab after %s writes %s', (marked, writes) => {
    const { shown, typed } = shownAt(marked)
    expect(shown && (tabTakes(shown, typed)?.insertText ?? null)).toBe(writes)
  })

  // DuckDB takes no SAMPLE after the USING of DELETE and MERGE, which names a table, nor after the USING a JOIN is
  // waiting for its columns after; and no IF NOT EXISTS after CREATE OR REPLACE.
  it.each([
    ['delete from orders using s|', 'sample'],
    ['merge into orders using s|', 'sample'],
    ['select * from orders join customers using s|', 'sample'],
    ['select * from orders left outer join customers using s|', 'sample'],
    ['select * from orders full outer join customers using s|', 'sample'],
    ['create or replace table i|', 'if']
  ])('%s offers no %s', (marked, word) => {
    const { shown } = shownAt(marked)
    expect((shown ?? []).map(({ label }) => label.toLowerCase())).not.toContain(word)
  })

  // DuckDB takes a table or a query after DESCRIBE and SUMMARIZE, and no call: describe range(3) is an error.
  it.each(['describe |', 'summarize |', 'describe s|', 'summarize r|'])('%s offers no table function', (marked) => {
    const at = marked.indexOf('|')
    const text = marked.slice(0, at)
    const offered = complete(text, at, opened().context).items.filter(({ detail }) => detail?.endsWith('table function'))
    expect(offered.map(({ label }) => label)).toEqual([])
  })

  // The words of a join are read back to its start once, however many there are: time that grows with the length.
  it.each([
    ['many joins', (n: number) => `select * from orders${' natural left outer join items'.repeat(n)} using s`],
    ['many words of one join', (n: number) => `select * from orders natural${' left'.repeat(n)} join items using s`],
    ['many words of a query after DESCRIBE', (n: number) => `describe select * from orders${' natural join items'.repeat(n)} using s`]
  ])('reads %s in time that grows with the length of the statement', (_, statement) => {
    const time = (n: number): number => {
      const sql = statement(n)
      let best = Infinity
      for (let run = 0; run < 3; run++) {
        const started = performance.now()
        const { items } = complete(sql, sql.length, opened().context)
        best = Math.min(best, performance.now() - started)
        expect(items.map(({ label }) => label)).toContain('sample')
      }
      return best
    }
    time(1000)
    const small = time(20_000)
    const large = time(160_000)
    // Eight times the words: about eight times the time, where reading back from each word would take sixty-four.
    expect(large / Math.max(small, 1)).toBeLessThan(24)
    expect(large).toBeLessThan(3000)
  })

  // A table or a parameter named type makes no CREATE TYPE, after whose AS only types would come.
  it('Tab after the AS of CREATE TABLE type writes the query it starts with', () => {
    const { shown, typed } = shownAt('create table type as s|')
    expect(shown && (tabTakes(shown, typed)?.insertText ?? null)).toBe('select')
  })
})
