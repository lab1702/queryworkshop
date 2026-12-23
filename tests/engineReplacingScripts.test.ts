// Script as CREATE OR REPLACE: what it writes is run against DuckDB, where the view or macro is still there.
import { DuckDBInstance } from '@duckdb/node-api'
import type { DuckDBConnection } from '@duckdb/node-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { scriptMacro } from '../src/engine/macros'
import { orReplace } from '../src/engine/replacing'
import { scriptObject } from '../src/engine/scripting'
import type { MacroScriptAction, ScriptAction } from '../src/shared/protocol'

let instance: DuckDBInstance
let connection: DuckDBConnection
const rows = async (sql: string): Promise<unknown[][]> => (await connection.runAndReadAll(sql)).getRowsJson()
const view = (name: string, schema = 'main', database = 'memory', action: ScriptAction = 'createOrReplace'): Promise<string> =>
  scriptObject(connection, { action, database, schema, name })
const macro = (name: string, table = false, schema = 'main', database = 'memory', action: MacroScriptAction = 'createOrReplace'): Promise<string> =>
  scriptMacro(connection, { action, database, schema, name, table })

/** What DuckDB has of the views and macros, which a script run as it was written is to leave as it is. */
const made = (): Promise<unknown[][]> =>
  rows(`SELECT database_name, schema_name, view_name, sql, comment FROM duckdb_views() WHERE NOT internal
        UNION ALL
        SELECT database_name, schema_name, function_name || ' ' || function_type, parameters::VARCHAR || parameter_types::VARCHAR || macro_definition, comment
        FROM duckdb_functions() WHERE NOT internal AND function_type IN ('macro', 'table_macro')
        UNION ALL
        SELECT database_name, schema_name, table_name || '.' || column_name, data_type, comment FROM duckdb_columns() WHERE NOT internal
        ORDER BY ALL`)

/** Runs a script against what is there, and says that it changed nothing: not the comments either, which DuckDB drops. */
async function putsBack(sql: string): Promise<void> {
  const before = await made()
  await connection.run(sql)
  expect(await made()).toEqual(before)
}

beforeAll(async () => {
  instance = await DuckDBInstance.create(':memory:')
  connection = await instance.connect()
  await connection.run(`
    CREATE TABLE t(a INTEGER, "b c" VARCHAR);
    CREATE SCHEMA "s 1";
    CREATE VIEW plain AS SELECT a FROM t /* gone from the catalog */;
    CREATE VIEW "s 1"."my ""view""" ("x y", go) AS SELECT a, "b c" FROM main.t;
    COMMENT ON VIEW "s 1"."my ""view""" IS 'It''s
GO
kept';
    COMMENT ON COLUMN "s 1"."my ""view"""."x y" IS 'a column';
    COMMENT ON COLUMN "s 1"."my ""view""".go IS 'another';
    CREATE TEMP VIEW passing AS SELECT 1 AS one;
    COMMENT ON VIEW passing IS 'temporary';
    CREATE MACRO over(a) AS a, (a, b := 'z,)') AS a || b;
    COMMENT ON MACRO over IS 'adds';
    CREATE MACRO rows_of(n INTEGER := 3) AS TABLE SELECT n AS n;
    COMMENT ON MACRO TABLE rows_of IS 'a table';
    CREATE MACRO "s 1"."we""ird"("p q") AS "p q" + 1;
    CREATE MACRO tables(a) AS TABLE (SELECT a AS x), (a, b) AS TABLE (SELECT a + b AS x);
    CREATE MACRO same(a) AS a;
    CREATE MACRO same(a) AS TABLE SELECT a AS a;
    COMMENT ON MACRO same IS 'one';
    COMMENT ON MACRO TABLE same IS 'other';
    CREATE TEMP MACRO passing(a, b := 2) AS a * b;
    CREATE SCHEMA "of view";
    CREATE VIEW both_kinds AS SELECT 1 AS x;
    COMMENT ON VIEW both_kinds IS 'kept';
    CREATE TEMP VIEW both_kinds AS SELECT 2 AS x;
    ATTACH ':memory:' AS twin;
    CREATE SCHEMA twin.twin;
    CREATE VIEW twin.twin.v AS SELECT 1 AS x;
    COMMENT ON VIEW twin.twin.v IS 'named in full';
    CREATE MACRO twin.twin.m(a) AS a;
  `)
})

afterAll(() => {
  connection.closeSync()
  instance.closeSync()
})

describe('Script as CREATE OR REPLACE of a view', () => {
  it('is Script as CREATE with OR REPLACE, and runs where that fails', async () => {
    expect(await view('plain')).toBe('CREATE OR REPLACE VIEW plain AS\nSELECT a\nFROM t;')
    await expect(connection.run(await view('plain', 'main', 'memory', 'create'))).rejects.toThrow(/already exists/)
    await putsBack(await view('plain'))
    await connection.run((await view('plain')).replace('SELECT a', 'SELECT a + 1 AS a'))
    await connection.run('INSERT INTO t VALUES (1, NULL)')
    expect(await rows('SELECT a FROM plain')).toEqual([[2]])
  })

  it('has its comments and those of its columns set again, under names in quotes and in another schema', async () => {
    const sql = await view('my "view"', 's 1')
    expect(sql).toContain(`COMMENT ON VIEW memory."s 1"."my ""view""" IS 'It''s\nGO\nkept';`)
    expect(sql).toContain(`COMMENT ON COLUMN memory."s 1"."my ""view"""."x y" IS 'a column';`)
    await putsBack(sql)
  })

  it('comments only on the columns it has: not on those DuckDB names itself where a name is there twice', async () => {
    await connection.run(`
      CREATE TABLE orders(id INTEGER, customer INTEGER);
      CREATE TABLE customers(id INTEGER, name VARCHAR);
      CREATE VIEW joined AS SELECT * FROM orders JOIN customers ON customer = customers.id;
      COMMENT ON COLUMN joined.id IS 'order number';
      COMMENT ON COLUMN joined.name IS 'of the customer';
      CREATE VIEW thrice AS SELECT 1 AS id, 2 AS "ID", 3 AS id_1;
      COMMENT ON COLUMN thrice.id IS 'first';
      COMMENT ON COLUMN thrice.id_1 IS 'third'`)
    const sql = await view('joined')
    expect(sql.match(/COMMENT ON .*/g)).toEqual([
      "COMMENT ON COLUMN memory.main.joined.id IS 'order number';",
      "COMMENT ON COLUMN memory.main.joined.name IS 'of the customer';"
    ])
    await putsBack(sql)
    // DuckDB lists the second as ID_1 and the third as id_1_1.
    const thrice = await view('thrice')
    expect(thrice.match(/COMMENT ON .*/g)).toEqual([
      "COMMENT ON COLUMN memory.main.thrice.id IS 'first';",
      "COMMENT ON COLUMN memory.main.thrice.id_1 IS 'third';"
    ])
    await putsBack(thrice)
    // One that no longer works is put right by the user, and has the comments of its columns too.
    await connection.run('DROP TABLE customers')
    expect((await view('joined')).match(/COMMENT ON .*/g)).toHaveLength(2)
    await connection.run('DROP VIEW joined; DROP VIEW thrice; DROP TABLE orders')
  })

  it('comments on columns that really are called id_1, also with the comment of id, and on those named in the CREATE', async () => {
    await connection.run(`
      CREATE VIEW really AS SELECT 1 AS id, 2 AS id_1;
      COMMENT ON COLUMN really.id IS 'same';
      COMMENT ON COLUMN really.id_1 IS 'same';
      CREATE VIEW "s 1"."na""med.x"(id, "id_1", other) AS SELECT 1 AS a, 2 AS a, 3 AS a;
      COMMENT ON COLUMN "s 1"."na""med.x".id IS 'same';
      COMMENT ON COLUMN "s 1"."na""med.x".id_1 IS 'same';
      COMMENT ON COLUMN "s 1"."na""med.x".other IS 'other'`)
    for (const [sql, count] of [
      [await view('really'), 2],
      [await view('na"med.x', 's 1'), 3]
    ] as const) {
      expect(sql.match(/COMMENT ON COLUMN/g)).toHaveLength(count)
      await putsBack(sql)
    }
  })

  it('says that it took a column for a second one of the name before it, where the view does not have its names in its text', async () => {
    await connection.run(`
      CREATE TABLE numbered(id INTEGER, id_1 INTEGER, other_1 INTEGER);
      CREATE VIEW all_of AS SELECT * FROM numbered;
      COMMENT ON COLUMN all_of.id IS 'same';
      COMMENT ON COLUMN all_of.other_1 IS 'third'`)
    const comments = (sql: string): string[] => sql.match(/^COMMENT ON .*/gm) ?? []
    // Each has a comment of its own: there is no doubt.
    const sure = await view('all_of')
    expect(sure).not.toContain('--')
    expect(comments(sure)).toHaveLength(2)
    await connection.run("COMMENT ON COLUMN all_of.id_1 IS 'same'")
    const sql = await view('all_of')
    expect(sql).toMatch(/\n\n-- A column listed under the name of one before it with a number, [^]*\n-- called id_1, set its comment here too\.\nCOMMENT ON COLUMN /)
    expect(comments(sql)).toEqual(["COMMENT ON COLUMN memory.main.all_of.id IS 'same';", "COMMENT ON COLUMN memory.main.all_of.other_1 IS 'third';"])
    await connection.run(sql)
    await connection.run('DROP VIEW all_of; DROP TABLE numbered')
  })

  it.each([
    ['SELECT s.*, 1 AS id_1 FROM (SELECT 1 AS id, 2 AS id) AS s', 'id_1', ['id_1']],
    ['SELECT 1 AS id, 2 AS id UNION ALL SELECT 3 AS a, 4 AS id_1', 'id', ['id']],
    ["SELECT unnest({'a': 1, 'b': 2}), 3 AS b_1", 'b_1', ['b_1']],
    ['WITH q AS (SELECT 1 AS id) SELECT q.id, (SELECT max(r.id) FROM (SELECT * FROM q) AS r) AS id FROM q', 'id', ['id']],
    ["SELECT 1 AS \"as\", ')' AS \"a (\"\"b\"", 'a (""b', ['a (""b']]
  ])('has a script that runs for %s', async (query, column, commented) => {
    await connection.run(`CREATE VIEW "of view"."as (" AS ${query}; COMMENT ON COLUMN "of view"."as ("."${column}" IS 'said'`)
    const sql = await view('as (', 'of view')
    const named = [...sql.matchAll(/^COMMENT ON COLUMN memory\."of view"\."as \("\.(?:"((?:[^"]|"")*)"|(\w+)) IS 'said';$/gm)].map((match) => match[1] ?? match[2])
    expect(named).toEqual(commented)
    await putsBack(sql)
    await connection.run('DROP VIEW "of view"."as ("')
  })

  it('has the names a view gives its first columns, and those of its query for the rest', async () => {
    await connection.run("CREATE VIEW part_named(\"P q\") AS SELECT 1 AS id, 2 AS id, 3 AS \"P q\"; COMMENT ON COLUMN part_named.id IS 'said'")
    const sql = await view('part_named')
    expect(sql).not.toContain('id_1')
    await putsBack(sql)
    await connection.run('DROP VIEW part_named')
  })

  it('leaves each comment with its column where the table was made again with its columns in another order', async () => {
    await connection.run(`
      CREATE TABLE moved(a INTEGER, b INTEGER);
      CREATE VIEW over_moved AS SELECT * FROM moved;
      COMMENT ON COLUMN over_moved.a IS 'of a';
      CREATE OR REPLACE TABLE moved(b INTEGER, a INTEGER)`)
    const sql = await view('over_moved')
    expect(sql.match(/COMMENT ON .*/g)).toEqual(["COMMENT ON COLUMN memory.main.over_moved.a IS 'of a';"])
    await connection.run(sql)
    await connection.run('DROP VIEW over_moved; DROP TABLE moved')
  })

  it('keeps a temporary one temporary', async () => {
    const sql = await view('passing', 'main', 'temp')
    expect(sql).toMatch(/^CREATE OR REPLACE TEMP VIEW "?passing"? AS/)
    await putsBack(sql)
  })

  it('leaves a temporary one with its name alone, also in what is said of it', async () => {
    await putsBack(await view('both_kinds'))
  })

  it('names the database where the schema has the name of one', async () => {
    const sql = await view('v', 'twin', 'twin')
    expect(sql).toBe("CREATE OR REPLACE VIEW twin.twin.v AS\nSELECT 1 AS x;\n\nCOMMENT ON VIEW twin.twin.v IS 'named in full';")
    await putsBack(sql)
  })

  it('can be written for one whose table has gone, to be put right', async () => {
    await connection.run('CREATE TABLE going(a INTEGER); CREATE VIEW broken AS SELECT a FROM going; DROP TABLE going')
    expect(await view('broken')).toBe('CREATE OR REPLACE VIEW broken AS\nSELECT a\nFROM going;')
    await connection.run('DROP VIEW broken')
  })

  it('is refused for a table, whose rows it would delete', async () => {
    await expect(view('t')).rejects.toThrow('"main.t" is a table; replacing it would delete its rows.')
  })
})

describe('Script as CREATE OR REPLACE of a macro', () => {
  it('has every overload with its defaults, and its comment', async () => {
    const sql = await macro('over')
    expect(sql).toBe("CREATE OR REPLACE MACRO main.over(a) AS a,\n    (a, b := 'z,)') AS (a || b);\n\nCOMMENT ON MACRO memory.main.over IS 'adds';")
    await putsBack(sql)
    expect(await rows("SELECT over(a := 'a', b := 'b')")).toEqual([['ab']])
  })

  it('is of a table macro too, also with overloads', async () => {
    const sql = await macro('rows_of', true)
    expect(sql).toMatch(/^CREATE OR REPLACE MACRO main\.rows_of\(n INTEGER := 3\) AS TABLE/)
    expect(sql).toContain("COMMENT ON MACRO TABLE memory.main.rows_of IS 'a table';")
    await putsBack(sql)
    await putsBack(await macro('tables', true))
    expect(await rows('SELECT x FROM tables(1, 2)')).toEqual([[3]])
  })

  it('leaves the macro of the other kind that has its name alone', async () => {
    await putsBack(await macro('same'))
    await putsBack(await macro('same', true))
  })

  it('takes names in quotes, other schemas, and one named like a database', async () => {
    await putsBack(await macro('we"ird', false, 's 1'))
    expect(await macro('m', false, 'twin', 'twin')).toBe('CREATE OR REPLACE MACRO twin.twin.m(a) AS a;')
    await putsBack(await macro('m', false, 'twin', 'twin'))
  })

  it('keeps a temporary one temporary, as Script as CREATE does', async () => {
    const sql = await macro('passing', false, 'main', 'temp')
    expect(sql).toBe('CREATE OR REPLACE TEMP MACRO passing(a, b := 2) AS (a * b);')
    await putsBack(sql)
    expect(await macro('passing', false, 'main', 'temp', 'create')).toBe('CREATE TEMP MACRO passing(a, b := 2) AS (a * b);')
  })
})

describe('OR REPLACE', () => {
  it('goes into the statement and nowhere else, and is never left out without a word', () => {
    expect(orReplace("create view v as select 'CREATE VIEW x'")).toBe("CREATE OR REPLACE view v as select 'CREATE VIEW x'")
    expect(() => orReplace('CREATE TABLE t(a INTEGER);')).toThrow('This cannot be written with OR REPLACE: CREATE TABLE t(a INTEGER);')
  })
})
