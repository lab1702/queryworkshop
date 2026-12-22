/** Failures to open a database file that DuckDB tells in words that do not say what is the matter, or what to do. */

/**
 * DuckDB's words for a file with less in it than the file itself says it has: on Windows where a read stopped short
 * and where nothing was left to read, and then on other systems, which have one for both. Windows gives its part of
 * the second in its own language, and in another than English the sentence is left as it is.
 */
const CUT_SHORT = [
  /^IO Error: Could not read all bytes from file \0: wanted=\d+ read=\d+$/,
  /^IO Error: Could not read file \0 \(error in ReadFile\(location: \d+, nr_bytes: \d+\)\): Reached the end of the file\.$/,
  /^IO Error: Could not read enough bytes from file \0: attempted to read \d+ bytes from location \d+$/
]
const NO_KEY = /^Catalog Error: Cannot open encrypted database \0 without a key$/

/**
 * What to say of a database file that is encrypted or cut short in place of DuckDB's words, or null where a failure is
 * neither. `line` is what DuckDB said, with a NUL for the file at `path`: of another file, as its .wal, nothing is known.
 * Only the whole of a sentence DuckDB is known to give is taken for it.
 */
export function databaseReason(line: string, path: string): string | null {
  const said = line.trim()
  if (NO_KEY.test(said)) {
    return `This file is encrypted. Open it from a query window with ATTACH '${path.replaceAll("'", "''")}' (ENCRYPTION_KEY '...').`
  }
  return CUT_SHORT.some((form) => form.test(said)) ? 'The file is incomplete or damaged: it ends too early.' : null
}
