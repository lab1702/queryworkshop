/** Small pieces of text that every process of the app writes. */

/** What is said of an error, or of whatever else was thrown. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A count and what is counted: "1 row", "2,000 rows". `nouns` is for a noun that takes more than an s. */
export function plural(count: number, noun: string, nouns = `${noun}s`): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? noun : nouns}`
}
