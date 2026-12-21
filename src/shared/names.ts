/**
 * DuckDB compares catalog names (databases, schemas, tables) without regard to
 * case, but it folds only the ASCII letters A to Z: "Äpfel" and "äpfel" are two
 * different databases, while "ÄPFEL" is the same one as "Äpfel". JavaScript's
 * toLowerCase folds every letter, so it would take the first two for one.
 */
export function foldName(name: string): string {
  return name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase())
}

/** Whether DuckDB takes the two names for the same catalog name. */
export function sameName(a: string, b: string): boolean {
  return foldName(a) === foldName(b)
}

/** A name as SQL has it in double quotes, whatever characters are in it. */
export function quotedName(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}
