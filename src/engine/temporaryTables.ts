/** The temporary tables and views of each query window's connection, which only that connection sees. */
import { StatementType } from '@duckdb/node-api'
import type { DuckDBConnection } from '@duckdb/node-api'
import { firstWord } from '../shared/plans'
import type { CatalogObject, CellValue } from '../shared/protocol'
import type { ConnectionProfiling } from './profiling'

/** The kinds of statement that can make, change or drop a table or a view, or take one back as a ROLLBACK does. */
const CHANGES_TABLES = new Set<StatementType>([
  StatementType.CREATE,
  StatementType.CREATE_FUNC,
  StatementType.DROP,
  StatementType.ALTER,
  StatementType.TRANSACTION,
  StatementType.EXECUTE,
  StatementType.EXPLAIN,
  StatementType.MULTI,
  StatementType.CALL,
  StatementType.PRAGMA,
  StatementType.EXTENSION,
  StatementType.INVALID
])

/** Whether running a statement may leave its connection with other temporary tables and views than before. */
export function mayChangeTemporaryTables(type: StatementType, text: string | undefined): boolean {
  if (!CHANGES_TABLES.has(type)) return false
  return type !== StatementType.TRANSACTION || text === undefined || !['begin', 'start'].includes(firstWord(text))
}

export class TemporaryTables {
  private readonly known = new WeakMap<DuckDBConnection, CatalogObject[]>()
  /** The connections that have run something since that may have changed theirs. */
  private readonly changed = new WeakSet<DuckDBConnection>()

  constructor(private readonly profiling: ConnectionProfiling) {}

  /** For a statement about to run that may change them: one that fails part way may still have. */
  mayChange(connection: DuckDBConnection): void {
    this.changed.add(connection)
  }

  /** Those of the connection as they were last read. */
  of(connection: DuckDBConnection): CatalogObject[] {
    return this.known.get(connection) ?? []
  }

  /**
   * Reads them again where something may have changed them. A connection that cannot say, as in a transaction that has
   * failed, keeps those it had, and is asked again after its next run. Inside a healthy transaction this can do no
   * harm: it has DuckDB look at the temporary catalog alone, so that no database is read, and the transaction still
   * begins to see each as it is when the user's own statements come to it.
   */
  async refresh(connection: DuckDBConnection): Promise<void> {
    if (!this.changed.has(connection)) return
    try {
      this.known.set(connection, await this.profiling.unprofiled(connection, () => readTables(connection)))
      this.changed.delete(connection)
    } catch {
      // Asked again next time.
    }
  }
}

/** One list alone where there are none, as most query windows never make any. */
async function readTables(connection: DuckDBConnection): Promise<CatalogObject[]> {
  // DuckDB's own functions, named in full, and put in order here: anything named otherwise is looked up along the
  // search path, where a macro of the user's comes before DuckDB's own.
  const rows = async (sql: string): Promise<CellValue[][]> => (await connection.runAndReadAll(sql)).getRowsJson() as CellValue[][]
  const columns = await rows(
    `SELECT table_name, column_index, column_name, data_type, is_nullable, is_generated
     FROM system.main.duckdb_columns() WHERE database_name = 'temp'`
  )
  if (columns.length === 0) return []
  const views = new Set((await rows("SELECT view_name FROM system.main.duckdb_views() WHERE database_name = 'temp'")).map(([name]) => name))
  const objects = new Map<string, CatalogObject>()
  for (const [table, , column, type, nullable, generated] of columns.sort((a, b) => Number(a[1]) - Number(b[1]))) {
    const name = String(table)
    let object = objects.get(name)
    if (!object) objects.set(name, (object = { kind: views.has(name) ? 'view' : 'table', schema: 'main', name, columns: [] }))
    object.columns.push({
      name: String(column),
      type: String(type),
      nullable: nullable === true,
      ...(generated === true ? { generated } : {})
    })
  }
  return [...objects.values()].sort((a, b) => (a.name < b.name ? -1 : 1))
}
