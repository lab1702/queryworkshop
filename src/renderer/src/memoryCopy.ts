import { quotedName } from '../../shared/names'

interface MemoryCopy {
  from: string
  to: string
  /** Whether the database has triggers. */
  triggers: boolean
  /** The titles of the query windows with a transaction open. */
  open: string[]
}

/** The script that Save to Database File runs in a query window. */
export function memoryCopyScript({ from, to, triggers, open }: MemoryCopy): string {
  return (
    '-- Copies the in-memory database to the new database file. What you change in memory after this is not in the file.\n' +
    (triggers ? '-- DuckDB leaves out the triggers: Query Workshop makes them again in the file once this is done.\n' : '') +
    (open.length > 0 ? `-- Not copied: what is not committed yet in the open transaction of ${open.join(', ')}.\n` : '') +
    `COPY FROM DATABASE ${quotedName(from)} TO ${quotedName(to)};\n`
  )
}
