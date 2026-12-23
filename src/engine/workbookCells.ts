/**
 * What cells the first sheet of an Excel workbook has, which DuckDB does not say: it reads the columns of the first row
 * and leaves out the cells beside them, and gives a date as a number where the first row does not have one in its place.
 * A workbook is a zip file of XML, of which only the places, the kinds and the formats of the cells are read here.
 */
import { open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { createInflateRaw, inflateRawSync } from 'node:zlib'

/** `other` is a number shown as a time of the day or as how long something took, or a date before 1900 begins. */
type CellKind = 'number' | 'day' | 'moment' | 'other' | 'text' | 'boolean'

/** How many cells of each kind are in a column. */
export type ColumnCells = Record<CellKind, number>

/** A row by its number in the sheet, with the kinds of its cells by their columns, counted from 1 for A. */
interface SheetRow {
  row: number
  cells: Map<number, CellKind>
}

export interface SheetCells {
  /** The first rows with something in them, among which the names of the columns are looked for. */
  head: SheetRow[]
  /** The last row, and the first and the last column, with something in them. */
  lastRow: number
  left: number
  right: number
  /** The cells by their columns, from the row `from` on, which is one of `head`. */
  columnsFrom(from: number): Map<number, ColumnCells>
}

/** How many of the first rows are kept one by one. */
const HEAD_ROWS = 50
/** The most there is read at once of a part that is not a sheet: they are small, and a file can say of itself what it likes. */
const MAX_PART = 64 * 1024 * 1024

interface Part {
  at: number
  size: number
  deflated: boolean
}

/** The parts of a zip file by their names. */
async function partsOf(file: FileHandle): Promise<Map<string, Part>> {
  const { size } = await file.stat()
  // The list of them is said to be where at the very end, after which only a comment can come.
  const end = await bytes(file, Math.max(0, size - 65_557), Math.min(size, 65_557))
  const at = end.lastIndexOf('PK\x05\x06', undefined, 'latin1')
  if (at === -1) throw new Error('No zip file')
  const list = await bytes(file, end.readUInt32LE(at + 16), end.readUInt32LE(at + 12))
  const parts = new Map<string, Part>()
  for (let next = 0; next + 46 <= list.length && list.readUInt32LE(next) === 0x02014b50; ) {
    const [name, extra, comment] = [28, 30, 32].map((place) => list.readUInt16LE(next + place))
    parts.set(list.toString('utf8', next + 46, next + 46 + name), {
      at: list.readUInt32LE(next + 42),
      size: list.readUInt32LE(next + 20),
      deflated: list.readUInt16LE(next + 10) === 8
    })
    next += 46 + name + extra + comment
  }
  return parts
}

async function bytes(file: FileHandle, at: number, length: number): Promise<Buffer> {
  if (length > MAX_PART) throw new Error('Too large')
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, at)
  return buffer.subarray(0, bytesRead)
}

/** Where what is in a part begins: its own head has a name and more before that, of lengths of its own. */
async function startOf(file: FileHandle, { at }: Part): Promise<number> {
  const head = await bytes(file, at, 30)
  return at + 30 + head.readUInt16LE(26) + head.readUInt16LE(28)
}

async function textOf(file: FileHandle, part: Part | undefined): Promise<string> {
  if (!part) return ''
  const raw = await bytes(file, await startOf(file, part), part.size)
  return (part.deflated ? inflateRawSync(raw, { maxOutputLength: MAX_PART }) : raw).toString('utf8')
}

/** The attributes of an element by their names, which are the same with or without the name of a namespace before them. */
const attributes = (text: string): Map<string, string> =>
  new Map([...text.matchAll(/(?:\w+:)?(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(([, name, one, other]) => [name, one ?? other]))
const elements = (xml: string, name: string): Map<string, string>[] =>
  [...xml.matchAll(new RegExp(`<(?:\\w+:)?${name}\\b([^>]*)>`, 'g'))].map(([, inside]) => attributes(inside))

/** The path of the first sheet in the zip file. */
async function firstSheet(file: FileHandle, parts: Map<string, Part>): Promise<string> {
  const [sheet] = elements(await textOf(file, parts.get('xl/workbook.xml')), 'sheet')
  const links = elements(await textOf(file, parts.get('xl/_rels/workbook.xml.rels')), 'Relationship')
  const target = links.find((link) => link.get('Id') === sheet?.get('id'))?.get('Target') ?? 'worksheets/sheet1.xml'
  return target.startsWith('/') ? target.slice(1) : `xl/${target}`
}

/** What a number is in the format a cell has: Excel has dates and times as numbers, and only this tells them from others. */
function kindIn(format: number, code: string | undefined): CellKind {
  if ((format >= 14 && format <= 17) || (format >= 27 && format <= 31) || (format >= 50 && format <= 58)) return 'day'
  if (format === 22) return 'moment'
  if ((format >= 18 && format <= 21) || (format >= 32 && format <= 36) || (format >= 45 && format <= 47)) return 'other'
  // Text in quotes, a character after a backslash and a colour or a language in brackets are no part of the pattern.
  const pattern = code?.replace(/"[^"]*"|\\.|_.|\*./g, '').split(';', 1)[0] ?? ''
  if (/\[[hms]+\]/i.test(pattern)) return 'other'
  const plain = pattern.replace(/\[[^\]]*\]/g, '').replace(/general|am\/pm|a\/p/gi, '')
  if (/[yd]/i.test(plain) || (/m/i.test(plain) && !/[hs]/i.test(plain))) return /[hs]/i.test(plain) ? 'moment' : 'day'
  return /[hs]/i.test(plain) ? 'other' : 'number'
}

/** What numbers are in the cells of each style. */
async function kindsByStyle(file: FileHandle, parts: Map<string, Part>): Promise<CellKind[]> {
  const xml = await textOf(file, parts.get('xl/styles.xml'))
  const codes = new Map(elements(xml, 'numFmt').map((format) => [Number(format.get('numFmtId')), format.get('formatCode')?.replaceAll('&quot;', '"')]))
  const used = /<(?:\w+:)?cellXfs\b[^]*?<\/(?:\w+:)?cellXfs>/.exec(xml)?.[0] ?? ''
  return elements(used, 'xf').map((style) => {
    const format = Number(style.get('numFmtId') ?? 0)
    return kindIn(format, codes.get(format))
  })
}

/** The number of the column that the name of a cell such as `AB12` begins with. */
const columnOf = (cell: string): number => [.../^[A-Z]*/.exec(cell)![0]].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0)

/** The name of a column by its number. */
export const columnName = (column: number): string =>
  column <= 26 ? String.fromCharCode(64 + column) : columnName(Math.floor((column - 1) / 26)) + columnName(((column - 1) % 26) + 1)

/** What is read of a sheet: where rows and cells begin, and what is in the cells. */
const PARTS_OF_SHEET = /<(?:\w+:)?(row|c|v|is)(?=[\s/>])([^>]*)>([^<]*)/g

const noCells = (): ColumnCells => ({ number: 0, day: 0, moment: 0, other: 0, text: 0, boolean: 0 })

/** The cells of the first sheet of a workbook, or null where there are none or that was `stopped`. Fails for what is no workbook. */
export async function readCells(path: string, stopped: () => boolean): Promise<SheetCells | null> {
  const file = await open(path)
  try {
    const parts = await partsOf(file)
    const part = parts.get(await firstSheet(file, parts))
    if (!part) return null
    const styles = await kindsByStyle(file, parts)
    const head: SheetRow[] = []
    const columns = new Map<number, ColumnCells>()
    const found = { lastRow: 0, left: Infinity, right: 0 }
    let row = 0
    let cell = { column: 0, type: '', style: 0 }
    const add = (kind: CellKind): void => {
      const { column } = cell
      found.lastRow = row
      found.left = Math.min(found.left, column)
      found.right = Math.max(found.right, column)
      if (head.at(-1)?.row !== row && head.length < HEAD_ROWS) head.push({ row, cells: new Map() })
      if (head.at(-1)!.row === row) return void head.at(-1)!.cells.set(column, kind)
      if (!columns.has(column)) columns.set(column, noCells())
      columns.get(column)![kind]++
    }
    const take = (xml: string): void => {
      for (const [, name, inside, text] of xml.matchAll(PARTS_OF_SHEET)) {
        if (name === 'row') {
          row = Number(/\br="(\d+)"/.exec(inside)?.[1] ?? row + 1)
          cell = { column: 0, type: '', style: 0 }
        } else if (name === 'c') {
          const at = /\br="([A-Z]+)/.exec(inside)?.[1]
          const column = at === undefined ? cell.column + 1 : columnOf(at)
          cell = { column, type: /\bt="(\w+)"/.exec(inside)?.[1] ?? 'n', style: Number(/\bs="(\d+)"/.exec(inside)?.[1] ?? 0) }
        } else if (name === 'is') add('text')
        else if (text !== '') {
          if (cell.type !== 'n') add(cell.type === 'b' ? 'boolean' : 'text')
          else {
            const kind = styles[cell.style] ?? 'number'
            const value = Number(text)
            // The first two months of 1900 are a day off in Excel, which has a 29 February there.
            if (kind !== 'day' && kind !== 'moment') add(kind)
            else add(value < 61 ? 'other' : Number.isInteger(value) ? kind : 'moment')
          }
        }
      }
    }
    const start = await startOf(file, part)
    if (part.size > 0) {
      const raw = file.createReadStream({ start, end: start + part.size - 1, autoClose: false })
      const inflated = part.deflated ? raw.pipe(createInflateRaw()) : raw
      // What goes wrong with the file is said where it is waited for.
      raw.on('error', (error) => inflated.destroy(error))
      let rest = ''
      for await (const chunk of inflated) {
        if (stopped()) return null
        const text = rest + (chunk as Buffer).toString('latin1')
        // Up to where an element begins that may go on in what comes next.
        const whole = text.lastIndexOf('<')
        if (whole === -1) rest = text
        else {
          take(text.slice(0, whole))
          rest = text.slice(whole)
        }
      }
      take(rest)
    }
    if (head.length === 0) return null
    return {
      head,
      ...found,
      columnsFrom: (from) => {
        const all = new Map([...columns].map(([column, cells]) => [column, { ...cells }]))
        for (const { row: number, cells } of head) {
          if (number < from) continue
          for (const [column, kind] of cells) {
            if (!all.has(column)) all.set(column, noCells())
            all.get(column)![kind]++
          }
        }
        return all
      }
    }
  } finally {
    await file.close()
  }
}
