/** The words of DuckDB's SQL that the editor suggests. */
import type { DuckDBConnection } from '@duckdb/node-api'
import type { CellValue, Vocabulary } from '../shared/protocol'

/** DuckDB's keywords and function names, for the editor to suggest. */
export async function readVocabulary(connection: DuckDBConnection): Promise<Vocabulary> {
  const read = async (sql: string): Promise<CellValue[][]> =>
    (await connection.runAndReadAll(sql)).getRowsJson() as CellValue[][]
  // DuckDB's own functions, named in full: the utility connection is in the home database, where a macro
  // of the same name would otherwise answer in their place. And here as in every lookup of the engine's own,
  // each key of an ORDER BY says ASC: a SET default_order = 'DESC' in any query window holds for this one too.
  const keywords = await read(
    `SELECT keyword_name, system.main.bool_or(keyword_category <> 'unreserved') FROM system.main.duckdb_keywords() GROUP BY 1 ORDER BY 1 ASC`
  )
  // Operators are functions too ("+", "**"); only those called by name are of use here, and DuckDB's own
  // only, which are called by their bare names from any database. The user's macros belong to a database
  // and a schema, and are named from the catalog, where those are known. Not only names in lower case:
  // a few of DuckDB's own have capitals in them (formatReadableSize), and are called by them as well.
  const functions = await read(
    `SELECT function_name, system.main.min(CASE function_type
        WHEN 'table' THEN 'table' WHEN 'table_macro' THEN 'table'
        WHEN 'aggregate' THEN 'aggregate' WHEN 'macro' THEN 'macro' ELSE 'scalar' END),
        system.main.bool_or(function_type IN ('table', 'table_macro')),
        -- unnest is listed as a table function only, but is mostly written in a SELECT list
        system.main.bool_or(function_type NOT IN ('table', 'table_macro')) OR function_name = 'unnest'
     FROM system.main.duckdb_functions()
     WHERE internal AND function_type <> 'pragma' AND system.main.regexp_matches(function_name, '^[A-Za-z][A-Za-z0-9_]*$')
     GROUP BY 1 ORDER BY 1 ASC`
  )
  // The types every database has, by each of their names. Those that are keywords, as integer is, are suggested as
  // keywords already, and those of two words, as "timestamp with time zone", are typed a word at a time.
  const types = await read(
    `SELECT DISTINCT system.main.lower(type_name) FROM system.main.duckdb_types()
     WHERE database_name = 'system' AND system.main.regexp_matches(type_name, '^[A-Za-z][A-Za-z0-9_]*$')
       AND system.main.lower(type_name) NOT IN (SELECT keyword_name FROM system.main.duckdb_keywords())
     ORDER BY 1 ASC`
  )
  return {
    types: types.map(([name]) => String(name)),
    keywords: keywords.map(([name, reserved]) => ({ name: String(name), reserved: reserved === true })),
    functions: functions.map(([name, kind, table, value]) => ({
      name: String(name),
      kind: kind as Vocabulary['functions'][number]['kind'],
      table: table === true,
      value: value === true
    }))
  }
}
