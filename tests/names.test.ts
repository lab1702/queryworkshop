/** The names Object Explorer copies and drags for tables and macros, run in DuckDB itself from each database there is. */
import { DuckDBInstance } from '@duckdb/node-api'
import type { DuckDBConnection } from '@duckdb/node-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { nameInSql, objectNameParts, quotedName } from '../src/shared/names'
import type { NameScope } from '../src/shared/names'

/** Databases named in other letter cases than schemas, by a keyword, in other letters than A to Z, and with quotes. */
const DATABASES = ['memory', 'sales', 'Order', 'äpfel', 'My Db', 'x"y']
/**
 * Schemas of the same names in other cases, or of DuckDB's own databases, which "schema.table" could mean as well,
 * and of names that are no database: in DuckDB, "ÄPFEL" is not the same name as "äpfel".
 */
const SCHEMAS = ['main', 'Sales', 'order', 'ÄPFEL', 'äpfel', 'system', 'Temp', 'select', 'MEMORY', 'my db', 'x"y', 'plain']

let instance: DuckDBInstance
let connection: DuckDBConnection
/** The words that need quotes, as the app reads them. */
let reserved: Set<string>

const rows = async (sql: string): Promise<unknown[][]> => (await connection.runAndReadAll(sql)).getRowsJson()
/** Puts the query window in a database, its schema named too: USE alone takes the name of a schema for that schema. */
const use = async (database: string): Promise<void> => void (await connection.run(`use ${quotedName(database)}.main`))
const place = (database: string, schema: string): string => `'${`${database}/${schema}`.replaceAll("'", "''")}'`

beforeAll(async () => {
  instance = await DuckDBInstance.create(':memory:')
  connection = await instance.connect()
  reserved = new Set(
    (await rows("select keyword_name from duckdb_keywords() where keyword_category <> 'unreserved'")).map(([word]) => String(word))
  )
  for (const database of DATABASES.slice(1)) await connection.run(`attach ':memory:' as ${quotedName(database)}`)
  for (const database of DATABASES) {
    for (const schema of SCHEMAS) {
      const at = `${quotedName(database)}.${quotedName(schema)}`
      if (schema !== 'main') await connection.run(`create schema ${at}`)
      await connection.run(`create table ${at}.t as select ${place(database, schema)} as place`)
      await connection.run(`create macro ${at}.m() as ${place(database, schema)}`)
      await connection.run(`create macro ${at}.tm() as table select ${place(database, schema)} as place`)
    }
  }
})

afterAll(() => {
  connection.closeSync()
  instance.closeSync()
})

/** The name Object Explorer gives the object, in a query window on `current`. */
const named = (database: string, schema: string, name: string, current: string, databases = DATABASES): string =>
  objectNameParts({ database, schema, name }, current, databases)
    .map((part) => nameInSql(part, reserved))
    .join('.')

describe('the name of a table or macro', () => {
  it.each(DATABASES)('is the one DuckDB finds it by, from %s', async (current) => {
    await use(current)
    for (const database of DATABASES) {
      for (const schema of SCHEMAS) {
        const wanted = [[`${database}/${schema}`]]
        expect(await rows(`select place from ${named(database, schema, 't', current)}`), `${database}.${schema}.t`).toEqual(wanted)
        expect(await rows(`select ${named(database, schema, 'm', current)}()`), `${database}.${schema}.m`).toEqual(wanted)
        expect(await rows(`from ${named(database, schema, 'tm', current)}()`), `${database}.${schema}.tm`).toEqual(wanted)
      }
    }
  })

  it('leaves out what the window it is in does not need', () => {
    expect(named('sales', 'main', 't', 'sales')).toBe('t')
    expect(named('sales', 'plain', 't', 'SALES')).toBe('plain.t')
    expect(named('sales', 'plain', 't', 'memory')).toBe('sales.plain.t')
    expect(named('memory', 'ÄPFEL', 't', 'memory')).toBe('"ÄPFEL".t')
    expect(named('memory', 'Sales', 't', 'memory')).toBe('memory.Sales.t')
    expect(named('memory', 'temp', 't', 'memory')).toBe('memory.temp.t')
  })

  // Where the window's schema is not main, or a temporary table has the name, DuckDB finds another by the bare one.
  it.each(['Order', 'memory'])('is the one DuckDB finds it by in every schema of %s, also beside temporary tables', async (current) => {
    for (const temporary of [false, true]) {
      if (temporary) await connection.run("create temp table t as select 'temporary' as place")
      try {
        for (const own of SCHEMAS) {
          await connection.run(`use ${quotedName(current)}.${quotedName(own)}`)
          const scope = { schema: own, temporary: temporary ? ['T'] : [] }
          for (const schema of SCHEMAS) {
            const wanted = [[`${current}/${schema}`]]
            const by = (name: string, given = scope): string =>
              objectNameParts({ database: current, schema, name }, current, DATABASES, given)
                .map((part) => nameInSql(part, reserved))
                .join('.')
            expect(await rows(`select place from ${by('t')}`), `${by('t')} in ${own}`).toEqual(wanted)
            expect(await rows(`select ${by('m', { schema: own, temporary: [] })}()`), `${by('m')} in ${own}`).toEqual(wanted)
          }
        }
      } finally {
        if (temporary) await connection.run('drop table temp.main.t')
      }
    }
  })

  it('is written with main only where the window is in another schema or has a temporary table of the name', () => {
    const by = (schema: string, scope: NameScope): string =>
      objectNameParts({ database: 'sales', schema, name: 't' }, 'sales', DATABASES, scope).join('.')
    expect(by('main', { schema: 'MAIN', temporary: ['other'] })).toBe('t')
    expect(by('main', { schema: 'plain' })).toBe('main.t')
    expect(by('plain', { schema: 'plain', temporary: ['t'] })).toBe('plain.t')
    expect(by('main', { temporary: ['T'] })).toBe('sales.main.t')
  })

  it('is found by DuckDB with every keyword for its schema', async () => {
    const words = (await rows('select distinct keyword_name from duckdb_keywords()')).map(([word]) => String(word))
    await connection.run("attach ':memory:' as words")
    for (const word of words) {
      await connection.run(`create schema words.${quotedName(word)}`)
      await connection.run(`create table words.${quotedName(word)}.t as select ${place('words', word)} as place`)
    }
    for (const current of ['words', 'memory']) {
      await use(current)
      for (const word of words) {
        const name = named('words', word, 't', current, [...DATABASES, 'words'])
        expect(await rows(`select place from ${name}`), word).toEqual([[`words/${word}`]])
      }
    }
  })
})
