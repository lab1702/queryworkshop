// Names in backticks, which DuckDB takes as well as those in double quotes, and names with letters outside ASCII, of
// which DuckDB folds only A to Z: what all that reads the tokens of a script makes of them.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MadeEarlier } from '../src/engine/madeEarlier'
import { EngineSession } from '../src/engine/session'
import { withoutDatabase } from '../src/engine/triggers'
import { mistakenChange } from '../src/engine/variableHints'
import { splitBatches } from '../src/shared/batches'
import { filterText, lex } from '../src/shared/completion'
import { unquotedName } from '../src/shared/names'
import { splitStatements } from '../src/shared/plans'
import { scanSql } from '../src/shared/tokens'
import { completionOver } from './helpers/completionOver'
import { end, inSession, rowsOf } from './helpers/engineSession'

let session: EngineSession
const { run, value } = inSession(() => session)
beforeEach(async () => void (session = await EngineSession.open(':memory:')))
afterEach(() => session.close())

describe('a name in backticks', () => {
  const sql = "SELECT 1 AS `it's`"

  it('is one token, whatever is in it', () => {
    expect(scanSql(`${sql} from t`)).toEqual({ tokens: ['select', '1', 'as', "`it's`", 'from', 't'], open: false })
    expect(scanSql('select `a')).toEqual({ tokens: ['select'], open: true })
    expect(lex(sql, -1).tokens.at(-1)).toMatchObject({ kind: 'quoted', value: "it's" })
    expect(lex('select `a``b`', -1).tokens.at(-1)).toMatchObject({ kind: 'quoted', value: 'a`b' })
    expect(unquotedName('`a``b`')).toBe('a`b')
    expect(splitStatements('select `a;b`; select 2')).toEqual(['select `a;b`', 'select 2'])
  })

  it('leaves the GO after it a separator, and hides one inside it', async () => {
    expect(splitBatches(`${sql}\nGO\nSELECT 2`).map((batch) => batch.sql)).toEqual([sql, 'SELECT 2'])
    expect(splitBatches('SELECT 1 AS `a\nGO\nb`')).toHaveLength(1)
    const events = await run(`${sql}\nGO\nSELECT 2`)
    expect(end(events).status).toBe('ok')
    expect(rowsOf(events)).toEqual([[1], [2]])
  })

  it('is the column that a variable of SQL Server is taken for', () => {
    expect(mistakenChange('DELETE FROM t WHERE `id` = @id')).toMatchObject({ name: 'id', same: true })
  })

  const { at, labels } = completionOver('create table orders(order_id integer, total integer)')
  it('is completed as one in double quotes is', () => {
    expect(labels('select `or|` from orders', 'column')).toContain('order_id')
    expect(labels('select `or| from orders', 'column')).toContain('order_id')
    expect(labels('select `it\'s`, tot| from orders', 'column')).toContain('total')
    const item = at('select `or|` from orders').find(({ label }) => label === 'order_id')!
    // Monaco looks for all that is typed, the quote with it.
    expect(filterText(item, '`or')).toMatch(/^`order_id/)
  })
})

describe('a name with a letter outside ASCII', () => {
  it('is kept in its letter case but for A to Z, as DuckDB does', () => {
    expect(scanSql('SELECT ÄPFEL').tokens).toEqual(['select', 'Äpfel'])
  })

  it('does not get a change past the check for a variable of SQL Server, which would change every row', async () => {
    await run('create table t(Änr int); insert into t values (1), (2)')
    for (const sql of ['DELETE FROM t WHERE Änr = @Änr', 'UPDATE t SET Änr = 0 WHERE ÄNR = @Änr']) {
      expect(end(await run(sql)).status, sql).toBe('error')
    }
    expect(await value('select sum(Änr) from t')).toBe('3')
  })

  it('is known as made earlier in the script', async () => {
    const made = new MadeEarlier()
    made.pass('CREATE TABLE Äpfel(i int)', () => ({ line: 1, column: 1 }))
    const error = 'Catalog Error: Table with name Äpfel does not exist!'
    expect(await made.lackedBy('select * from Äpfel', error, async () => ({ database: 'memory', schema: 'main' }))).toMatchObject({ name: 'Äpfel' })
  })

  it('is taken off the tables of a trigger where it is that of its database', () => {
    expect(withoutDatabase('INSERT INTO Ärger.main.Übel SELECT 1', 'Ärger')).toBe('INSERT INTO main.Übel SELECT 1')
    // Another database to DuckDB.
    expect(withoutDatabase('INSERT INTO ärger.main.t SELECT 1', 'Ärger')).toBe('INSERT INTO ärger.main.t SELECT 1')
    expect(withoutDatabase('INSERT INTO sales.İ SELECT 1 FROM Sales.ÄPFEL', 'sales')).toBe('INSERT INTO İ SELECT 1 FROM ÄPFEL')
  })
})
