import { chmodSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { decodeText, encodeText, readTextFile, writeTextFile } from '../src/main/textFiles'
import type { TextEncoding } from '../src/shared/protocol'

const dir = mkdtempSync(join(tmpdir(), 'querywright-text-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const text = 'select \'åäö €\' as name;\r\n-- 鴨\n'

describe('decodeText and encodeText', () => {
  it('reads plain UTF-8', () => {
    expect(decodeText(Buffer.from(text, 'utf8'))).toEqual({ text, encoding: 'utf8', converted: false })
    expect(decodeText(new Uint8Array())).toEqual({ text: '', encoding: 'utf8', converted: false })
  })

  it.each<TextEncoding>(['utf8', 'utf8bom', 'utf16le', 'utf16be'])('gives back the same bytes for %s', (encoding) => {
    const bytes = encodeText(text, encoding)
    const decoded = decodeText(bytes)
    expect(decoded).toEqual({ text, encoding, converted: false })
    expect(encodeText(decoded.text, decoded.encoding).equals(bytes)).toBe(true)
  })

  it('writes the mark at the start only where the encoding has one', () => {
    expect([...encodeText('a', 'utf8')]).toEqual([0x61])
    expect([...encodeText('a', 'utf8bom')]).toEqual([0xef, 0xbb, 0xbf, 0x61])
    expect([...encodeText('a', 'utf16le')]).toEqual([0xff, 0xfe, 0x61, 0x00])
    expect([...encodeText('a', 'utf16be')]).toEqual([0xfe, 0xff, 0x00, 0x61])
  })

  it('reads a file that is not UTF-8 as Windows-1252 and says it was converted', () => {
    // "café – €" in Windows-1252.
    const bytes = Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x96, 0x20, 0x80])
    expect(decodeText(bytes)).toEqual({ text: 'café – €', encoding: 'utf8', converted: true })
  })

  it('refuses a marked file with bytes that do not fit, rather than replacing them', () => {
    expect(() => decodeText(Uint8Array.from([0xef, 0xbb, 0xbf, 0x61, 0xe9, 0x62]))).toThrow('not valid UTF-8')
    // An odd byte at the end, and half of a pair on its own.
    expect(() => decodeText(Uint8Array.from([0xff, 0xfe, 0x61, 0x00, 0x62]))).toThrow('not valid UTF-16')
    expect(() => decodeText(Uint8Array.from([0xff, 0xfe, 0x00, 0xd8, 0x61, 0x00]))).toThrow('not valid UTF-16')
  })

  it('refuses UTF-32, which starts like UTF-16', () => {
    expect(() => decodeText(Uint8Array.from([0xff, 0xfe, 0x00, 0x00, 0x61, 0x00, 0x00, 0x00]))).toThrow('UTF-32')
    expect(() => decodeText(Uint8Array.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x61]))).toThrow('UTF-32')
  })

  it('refuses a file that is not text', () => {
    expect(() => decodeText(Uint8Array.from([0xff, 0xfe, 0x61, 0x00, 0x00, 0x00]))).toThrow('does not look like a text file')
    expect(() => decodeText(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]))).toThrow('does not look like a text file')
  })
})

describe('readTextFile and writeTextFile', () => {
  it('writes a new file and reads it back', async () => {
    const path = join(dir, 'new.sql')
    await writeTextFile(path, text, 'utf16le')
    expect(await readTextFile(path)).toEqual({ text, encoding: 'utf16le', converted: false })
  })

  it('replaces the contents of an existing file, longer or shorter, and makes no other file', async () => {
    const path = join(dir, 'replace.sql')
    writeFileSync(path, 'old and rather long')
    const before = readdirSync(dir).length
    await writeTextFile(path, 'new', 'utf8')
    expect(readFileSync(path, 'utf8')).toBe('new')
    await writeTextFile(path, 'longer than it was before', 'utf8')
    expect(readFileSync(path, 'utf8')).toBe('longer than it was before')
    expect(readdirSync(dir)).toHaveLength(before)
  })

  it('writes to the file itself, so another name for the same file sees the change', async () => {
    const path = join(dir, 'linked.sql')
    const other = join(dir, 'linked-too.sql')
    writeFileSync(path, 'one')
    linkSync(path, other)
    await writeTextFile(path, 'two', 'utf8')
    expect(readFileSync(other, 'utf8')).toBe('two')
  })

  it('refuses a read-only file and leaves it as it was', async () => {
    const path = join(dir, 'locked.sql')
    writeFileSync(path, 'keep')
    chmodSync(path, 0o444)
    await expect(writeTextFile(path, 'changed', 'utf8')).rejects.toThrow('read-only')
    expect(readFileSync(path, 'utf8')).toBe('keep')
    chmodSync(path, 0o666)
  })

  it('fails without leaving a file when the folder is not there', async () => {
    await expect(writeTextFile(join(dir, 'missing', 'a.sql'), 'x', 'utf8')).rejects.toThrow()
    await expect(readTextFile(join(dir, 'nothing.sql'))).rejects.toThrow()
  })
})
