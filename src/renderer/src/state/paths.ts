export function samePath(a: string, b: string): boolean {
  // Windows and, as it is usually set up, macOS do not tell upper and lower case apart in file names.
  return window.queryWorkshop.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase()
}

/**
 * True for the path of a file on this computer. A script can also attach a
 * database by address (`https://...`, `s3://...`, `md:...`), which DuckDB
 * reports as its path too. A drive letter is one character, a scheme is more.
 */
export function isLocalPath(path: string): boolean {
  return !/^[a-z][a-z0-9+.-]+:/i.test(path)
}
