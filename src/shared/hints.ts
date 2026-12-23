/** Where the app puts a hint of its own in an error of DuckDB's. */

/**
 * Where a hint is put that is not to come last: before a list of candidate functions, or of what may be done about a file
 * and how it was read. Either can be longer than the pane and would leave the hint out of sight.
 */
const LISTS = [/\n\tCandidate functions:/, /\n\nPossible Solution: /, /\nIt was not possible to automatically detect the CSV parsing dialect\n/]

/** Whether an error is of a workbook that could not be read for want of DuckDB's extension for them. */
export const withoutExcel = (error: string): boolean =>
  /^Extension Autoloading Error: [^\n]*extension 'excel\b/.test(error) || /^Catalog Error: [^\n]* it exists in the excel extension/.test(error)

/** What is said of that, before what to do about it. */
export const NO_EXCEL = 'DuckDB reads Excel workbooks with its extension excel, which it downloads the first time, and it could not be downloaded or loaded.'

/** An error with a hint of the app's own, which begins with "Hint:" as nothing of DuckDB's does. */
export function withHint(error: string, hint: string | null): string {
  if (hint === null) return error
  const list = LISTS.map((start) => error.search(start)).find((at) => at !== -1)
  if (list === undefined) return `${error}\n\nHint: ${hint}`
  return `${error.slice(0, list)}\nHint: ${hint}${error.slice(list)}`
}
