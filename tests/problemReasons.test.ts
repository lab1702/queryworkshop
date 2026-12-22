// What the status bar says first of a failure: why, without the path of the file, which leaves no room for it.
import { describe, expect, it } from 'vitest'
import { problemNotice, reasonOf } from '../src/renderer/src/problems'

const WINDOWS = 'C:\\Users\\anna\\Documents\\Quarterly (2026) reports\\sales.duckdb'
const POSIX = '/home/anna/Quarterly (2026) reports/sales.duckdb'

describe('the reason of a failure', () => {
  it('comes without the file, which has been named, on Windows and elsewhere, with quotes and without', () => {
    for (const path of [WINDOWS, POSIX]) {
      const of = (text: string): string => reasonOf(text, path)
      expect(of(`IO Error: Cannot open file "${path}": The process cannot access the file.`)).toBe(
        'The process cannot access the file.'
      )
      expect(of(`IO Error: The file "${path}" exists, but it is not a valid DuckDB database file!`)).toBe(
        'The file exists, but it is not a valid DuckDB database file!'
      )
      expect(of(`The file "${path}" does not exist.`)).toBe('The file does not exist.')
      expect(of(`EBUSY: resource busy or locked, open '${path}'`)).toBe('EBUSY: resource busy or locked')
      expect(of(`EPERM: operation not permitted, rename '${path}' -> '${path}.old'`)).toBe('EPERM: operation not permitted')
      expect(of(`Unable to open database ${path}: disk is full`)).toBe('disk is full')
      expect(of(`${path} is encrypted.`)).toBe('The file is encrypted.')
      expect(of(`There is no room (${path}) for this.`)).toBe('There is no room for this.')
      expect(of(`Nothing could be read from ${path}. Try again.`)).toBe('Nothing could be read from the file. Try again.')
    }
  })

  it('knows the path in other letter case, with other slashes, escaped, and in the long form of Windows', () => {
    const others = [
      WINDOWS.toLowerCase(),
      WINDOWS.replaceAll('\\', '/'),
      WINDOWS.replaceAll('\\', '\\\\'),
      `\\\\?\\${WINDOWS}`
    ]
    for (const other of others) expect(reasonOf(`Cannot open file "${other}": no`, WINDOWS)).toBe('no')
    // The file by another way to it, as through a link: known by its name.
    expect(reasonOf('Cannot open file "D:\\real\\sales.duckdb": no', WINDOWS)).toBe('no')
  })

  it('names another file without its folders, and keeps what is said of it', () => {
    expect(reasonOf(`Cannot open file "${WINDOWS}.wal": it is damaged`, WINDOWS)).toBe(
      'Cannot open file "sales.duckdb.wal": it is damaged'
    )
    expect(reasonOf('Could not read /srv/shared/data/other.csv on line 5', POSIX)).toBe('Could not read other.csv on line 5')
    expect(reasonOf("Could not read 'C:\\O\\D E\\f.csv' on line 5")).toBe("Could not read 'f.csv' on line 5")
  })

  it('keeps the folders of a value of the data, which only looks like a path', () => {
    for (const text of [
      'Conversion Error: invalid date field format: "/etc/x/y", expected format is (YYYY-MM-DD)',
      "Invalid Input Error: regex '/a/b/c' failed",
      'Constraint Error: Duplicate key "path: C:\\data\\in\\f.txt" violates primary key constraint.',
      'Conversion Error: Could not convert string /srv/a/b to INT32'
    ]) {
      expect(reasonOf(text, WINDOWS)).toBe(text)
    }
    // Where a file is named, its folders still go.
    expect(reasonOf('IO Error: No files found that match the pattern "/srv/data/*.csv"')).toBe('No files found that match the pattern "*.csv"')
    expect(reasonOf("ENOENT: no such file or directory, open 'C:\\x\\y\\z.sql'")).toBe("ENOENT: no such file or directory, open 'z.sql'")
  })

  it('keeps a value of the data that names a file, in a failure that is only ever about data, as DuckDB gives it', () => {
    for (const text of [
      "Conversion Error: Could not convert string 'read /srv/a/b' to INT32",
      `Conversion Error: Could not convert string 'file "/srv/a/b"' to INT32`,
      'Constraint Error: PRIMARY KEY or UNIQUE constraint violation: duplicate key "open /srv/data/x.csv"',
      'Conversion Error: invalid date field format: "path C:\\data\\in\\f.txt", expected format is (YYYY-MM-DD)',
      "Constraint Error: CHECK constraint failed on table \"nn\" with expression CHECK((a != 'read /srv/a/b'))"
    ]) {
      expect(reasonOf(text)).toBe(text)
      expect(reasonOf(`${text}\nLINE 1: select 'read /srv/a/b'`)).toBe(text)
    }
    // Only the file the failure was about, wherever it is, which the user has been told of.
    expect(reasonOf(`Conversion Error: Could not convert string '${WINDOWS}' to INT32`, WINDOWS)).toBe(
      'Conversion Error: Could not convert string the file to INT32'
    )
  })

  it('names the file a failure of data was found in without its folders, and keeps the data as it is', () => {
    // As DuckDB gives it when a Parquet file has another type than the first one read, or than the table copied into.
    const parquet = (value: string): string =>
      `Conversion Error: Error while reading file "C:/Users/anna/my data/2026 q4/p2.parquet": failed to cast column "a" from type VARCHAR to BIGINT: : Could not convert string '${value}' to INT64\n\n` +
      'In file "C:/Users/anna/my data/2026 q4/p2.parquet" the column "a" has type VARCHAR, but we are trying to read it as type BIGINT.'
    for (const value of ['x', '/srv/a/b', 'read /srv/a/b', 'file "/srv/a/b"']) {
      expect(reasonOf(parquet(value), WINDOWS)).toBe(
        `Conversion Error: Error while reading file "p2.parquet": failed to cast column "a" from type VARCHAR to BIGINT: : Could not convert string '${value}' to INT64`
      )
    }
    expect(reasonOf('Mismatch Type Error: In file "/srv/my data/p.parquet" the column "a" has type VARCHAR')).toBe(
      'Mismatch Type Error: In file "p.parquet" the column "a" has type VARCHAR'
    )
    expect(reasonOf('Binder Error: No extension found that is capable of reading the file "C:/a b/c/d.foo"')).toBe(
      'Binder Error: No extension found that is capable of reading the file "d.foo"'
    )
  })

  it('keeps a name or value that only begins with a word that names a file, as DuckDB gives it', () => {
    for (const text of [
      'Binder Error: Could not find key "read /srv/a/b" in struct',
      'Catalog Error: Table with name read /srv/a/b does not exist!',
      'Catalog Error: Table with name "file /srv/a/b" already exists!',
      'Binder Error: Referenced column "file /srv/a/b" not found in FROM clause!',
      'Invalid Input Error: Could not parse string "read /srv/a/b" according to format specifier "%Y"',
      'Invalid Input Error: Malformed JSON at byte 18 of input: unexpected end of data.  Input: "{"file /srv/a/b": "'
    ]) {
      expect(reasonOf(text)).toBe(text)
    }
    // Where the same failure names the file it was in, that still goes without its folders.
    expect(
      reasonOf(
        'Invalid Input Error: JSON transform error in file "C:/Users/anna/my data/j.json", in record/value 1: Failed to cast value to numerical: "read /srv/a/b"'
      )
    ).toBe('Invalid Input Error: JSON transform error in file "j.json", in record/value 1: Failed to cast value to numerical: "read /srv/a/b"')
    expect(reasonOf("Invalid Input Error: can't open file /srv/a/b, said 'x'")).toBe("Invalid Input Error: can't open file b, said 'x'")
  })

  it('keeps a value whole that has a quote of its own in it, as DuckDB gives it', () => {
    for (const text of [
      'Invalid Input Error: Could not parse string "a" read /srv/a/b" according to format specifier "%Y"',
      'Invalid Input Error: JSON transform error in file "j2.json", in record/value 1: Failed to cast value to numerical: "q\\" read /srv/a/b"'
    ]) {
      expect(reasonOf(text)).toBe(text)
    }
  })

  it('names each of several files in quotes, whatever mark comes after each', () => {
    expect(reasonOf("IO Error: Could not open files 'C:/a/x.csv','C:/a/y.csv' for reading")).toBe(
      "Could not open files 'x.csv','y.csv' for reading"
    )
    expect(reasonOf('IO Error: Could not open files ["C:/a/x.csv","C:/b/y.csv"]')).toBe('Could not open files ["x.csv","y.csv"]')
    expect(reasonOf('IO Error: Cannot open file "C:/q/a.csv","C:/q/b.csv"')).toBe('Cannot open file "a.csv","b.csv"')
    for (const end of ['}', "'s header", '- bad', '.', ':', '']) {
      expect(reasonOf(`Failed to read file "C:/data/x.csv"${end}`)).toBe(`Failed to read file "x.csv"${end}`)
    }
    // The file the failure is about is known also where a folder of it has an apostrophe in its name.
    const path = "C:/Users/anna/my d'ir/plain/a.csv"
    expect(reasonOf(`Invalid Input Error: File '${path}' too small to be a Parquet file`, path.replaceAll('/', '\\'))).toBe(
      'Invalid Input Error: File too small to be a Parquet file'
    )
  })

  it('takes a moment however long and odd the text', () => {
    const files = ['C:\\x\\y.sql', '/srv/a/b.csv']
    const parts = [
      ' ', '/', '/ ', "'/a/", '"/a/', "'/", "'/d/p/f.csv',", "file '/a/b ", 'read /a ', ', open \'/a/b', '"x" ', 'a"b ',
      `'"\`/`, '\\\\', '//?/', 'C:/a b:', ' (PID 1)', '/ (PID 1)', 'x/a b (PID 1) ', 'already open in ', 'already open in /x/ (PID',
      '"C:/x/y.sql" ', 'C:\\x\\y.sql   ', ' (C:\\x\\y.sql)', ' ', '\t', '"/a/b" read /c/d "', '/a/\n', "'/a/b'\r\n"
    ]
    for (const kind of ['IO Error: ', 'Conversion Error: ', 'Error: ', 'Could not open C:/x/y.sql', 'IO Error: x, open \'/a/y.sql\'']) {
      for (const part of parts) {
        const text = kind + part.repeat(Math.ceil(100_000 / part.length))
        const started = performance.now()
        reasonOf(text, ...files)
        reasonOf(text)
        // A few milliseconds where each character is looked at a few times; many seconds where it is for each other one.
        expect(performance.now() - started, `${kind}${JSON.stringify(part)}`).toBeLessThan(1000)
      }
    }
  })

  it('names a file without its folders where DuckDB says it could not read or find one, wherever its path is', () => {
    expect(reasonOf('IO Error: Extension "C:\\Users\\someone\\nowhere\\ext dir\\foo.duckdb_extension" not found.')).toBe(
      'Extension "foo.duckdb_extension" not found.'
    )
    expect(reasonOf('IO Error: Extension "\\srv\\nowhere\\foo.duckdb_extension" not found.')).toBe(
      'Extension "foo.duckdb_extension" not found.'
    )
    expect(reasonOf('IO Error: Could not move "C:\\a b\\x.tmp" to "C:\\a b\\x.csv": denied')).toBe(
      'Could not move "x.tmp" to "x.csv": denied'
    )
  })

  it('never loses a part of why', () => {
    for (const text of [
      'Catalog Error: Table "a" and/or "b" does not exist',
      'Parser Error: syntax error at or near "/"',
      'Conflicting lock. See also https://duckdb.org/docs/stable/connect/concurrency',
      'Cannot open 3 files: too many are open',
      'A query is running. Cancel it or wait for it to finish before closing "sales".',
      'Could not set lock on file'
    ]) {
      expect(reasonOf(text, WINDOWS)).toBe(text)
    }
    // Said of a name alone, a word of the message must not be taken for the file.
    expect(reasonOf('No data was found.', 'data')).toBe('No data was found.')
  })

  it('names the program that has the file, by its name and process', () => {
    const windows =
      `IO Error: Cannot open file "${WINDOWS}": The process cannot access the file because it is being used by another process.\r\n\n` +
      'File is already open in \nC:\\Program Files\\nodejs\\node.exe (PID 1234)'
    expect(reasonOf(windows, WINDOWS)).toBe(
      'The process cannot access the file because it is being used by another process (node.exe, PID 1234).'
    )
    const posix = `IO Error: Could not set lock on file "${POSIX}": Conflicting lock is held in /opt/my apps/node (PID 99) by user anna.`
    expect(reasonOf(posix, POSIX)).toBe('Conflicting lock is held in node (PID 99) by user anna.')
    expect(reasonOf(posix.replace('PID', 'pid'), POSIX)).toBe('Conflicting lock is held in node (pid 99) by user anna.')
  })

  it('is taken from the next line where the first only names the file', () => {
    expect(reasonOf(`Cannot open file "${WINDOWS}":\n\nAccess is denied.`, WINDOWS)).toBe('Access is denied.')
    expect(reasonOf('')).toBe('')
  })

  it('is said after what failed, with the path and the whole text in the detail', () => {
    const text = `IO Error: The file "${WINDOWS}" exists, but it is not a valid DuckDB database file!\nMore.`
    expect(problemNotice('Could not open "sales.duckdb"', new Error(text), WINDOWS)).toEqual({
      text: 'Could not open "sales.duckdb": The file exists, but it is not a valid DuckDB database file!',
      detail: `${WINDOWS}\n${text}`,
      error: true
    })
  })
})
