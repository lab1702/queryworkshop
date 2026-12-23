/**
 * What cells the first sheet of an Excel workbook has, which DuckDB does not say: it reads the columns of the first row
 * and leaves out the cells beside them, and gives a date as a number where the first row does not have one in its place.
 * A workbook is a zip file of XML, of which only the places, the kinds and the formats of the cells are read here.
 */
import { open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { createInflateRaw, inflateRawSync } from 'node:zlib'

/**
 * `other` is a number shown as a time of the day or as how long something took. `early` is a day before March 1900, where
 * Excel is a day off, as it has a 29 February there. `written` is a date that is not a number, but written as one.
 */
type CellKind = 'number' | 'day' | 'moment' | 'other' | 'early' | 'written' | 'text' | 'boolean'

/** How many cells of each kind are in a column, and how many of its numbers are `odd`: see `ODD_NUMBER`. */
export type ColumnCells = Record<CellKind | 'odd', number>

/** A row by its number in the sheet, with the kinds of its cells by their columns, counted from 1 for A. */
interface SheetRow {
  row: number
  cells: Map<number, { kind: CellKind; odd: boolean }>
}

/**
 * A number written in a way that is not kept by the number: with zeros before it, a sign, a zero at the end of its decimals,
 * an exponent or a blank, or with more digits than a number has. As DuckDB understands it too. With a program other than
 * Excel, any number can be, and Excel has an exponent for small ones.
 */
export const ODD_NUMBER = /^[-+]?0\d|^\+|\.\d*0$|\.$|[eE_]|\s|^-?\d{16,}$/

export interface SheetCells {
  /** The first rows with something in them, among which the names of the columns are looked for. */
  head: SheetRow[]
  /** The last row, and the first and the last column, with something in them. */
  lastRow: number
  left: number
  right: number
  /** Whether the days of the dates are counted from 1904. */
  from1904: boolean
  /** The cells by their columns, from the row `from` on, which is one of `head`. */
  columnsFrom(from: number): Map<number, ColumnCells>
}

/** How many of the first rows are kept one by one. */
const HEAD_ROWS = 50
/** The most there is read at once of a part that is not a sheet: they are small, and a file can say of itself what it likes. */
const MAX_PART = 64 * 1024 * 1024
/** The most elements of one name that are read of such a part: Excel has no more formats of cells than this. */
const MOST_ELEMENTS = 65_536
/** The most columns that a sheet can have. */
const MOST_COLUMNS = 16_384
/** The most there can be between the starts of two elements of a sheet: a cell holds 32,767 characters, some of them written with several. */
const MAX_BETWEEN = 1024 * 1024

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

/*
 * A workbook can be made to hang what reads it, on the only thread the engine has. So none of the patterns here looks on
 * from a place to the end of the text where it could do so again from the next one: each stops where what it looks for
 * would begin anew.
 */

/** The attributes of an element by their names, which are the same with or without the name of a namespace before them. */
const attributes = (text: string): Map<string, string> => {
  const found = new Map<string, string>()
  for (const [, name, one, other] of text.matchAll(/(?<![\w:])(?:\w+:)?(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) found.set(name, one ?? other)
  return found
}
/** The first elements of a name, by their attributes. */
function* elements(xml: string, name: string): Generator<Map<string, string>> {
  let count = 0
  for (const [, inside] of xml.matchAll(new RegExp(`<(?:\\w+:)?${name}\\b([^<>]*)>`, 'g'))) {
    if (++count > MOST_ELEMENTS) return
    yield attributes(inside)
  }
}

/** The path of the first sheet in the zip file, and whether the workbook counts its days from 1904. */
async function firstSheet(file: FileHandle, parts: Map<string, Part>): Promise<{ path: string; from1904: boolean }> {
  const workbook = await textOf(file, parts.get('xl/workbook.xml'))
  const [sheet] = elements(workbook, 'sheet')
  const [facts] = elements(workbook, 'workbookPr')
  let target = 'worksheets/sheet1.xml'
  for (const link of elements(await textOf(file, parts.get('xl/_rels/workbook.xml.rels')), 'Relationship')) {
    if (link.get('Id') !== sheet?.get('id')) continue
    target = link.get('Target') ?? target
    break
  }
  return { path: target.startsWith('/') ? target.slice(1) : `xl/${target}`, from1904: /^(?:1|true|on)$/.test(facts?.get('date1904') ?? '') }
}

/** What a number is in the format a cell has: Excel has dates and times as numbers, and only this tells them from others. */
function kindIn(format: number, code: string | undefined): CellKind {
  if ((format >= 14 && format <= 17) || (format >= 27 && format <= 31) || (format >= 50 && format <= 58)) return 'day'
  if (format === 22) return 'moment'
  if ((format >= 18 && format <= 21) || (format >= 32 && format <= 36) || (format >= 45 && format <= 47)) return 'other'
  // Text in quotes, a character after a backslash and a colour or a language in brackets are no part of the pattern.
  const pattern = code?.replace(/"[^"]*"|\\.|_.|\*./g, '').split(';', 1)[0] ?? ''
  if (/\[[hms]+\]/i.test(pattern)) return 'other'
  const plain = pattern.replace(/\[[^[\]]*\]/g, '').replace(/general|am\/pm|a\/p/gi, '')
  if (/[yd]/i.test(plain) || (/m/i.test(plain) && !/[hs]/i.test(plain))) return /[hs]/i.test(plain) ? 'moment' : 'day'
  return /[hs]/i.test(plain) ? 'other' : 'number'
}

/** What numbers are in the cells of each style. */
async function kindsByStyle(file: FileHandle, parts: Map<string, Part>): Promise<CellKind[]> {
  const xml = await textOf(file, parts.get('xl/styles.xml'))
  const codes = new Map<number, string | undefined>()
  for (const format of elements(xml, 'numFmt')) codes.set(Number(format.get('numFmtId')), format.get('formatCode')?.replaceAll('&quot;', '"'))
  const from = xml.search(/<(?:\w+:)?cellXfs\b/)
  const used = from === -1 ? '' : xml.slice(from)
  const to = used.search(/<\/(?:\w+:)?cellXfs>/)
  // Many cells can have one format, which can be a long one.
  const kinds = new Map<number, CellKind>()
  const styles: CellKind[] = []
  for (const style of elements(to === -1 ? '' : used.slice(0, to), 'xf')) {
    const format = Number(style.get('numFmtId') ?? 0)
    if (!kinds.has(format)) kinds.set(format, kindIn(format, codes.get(format)))
    styles.push(kinds.get(format)!)
  }
  return styles
}

/** The number of the column that the name of a cell such as `AB12` begins with. */
const columnOf = (cell: string): number => [.../^[A-Z]*/.exec(cell)![0]].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0)

/** The name of a column by its number. */
export const columnName = (column: number): string =>
  column <= 26 ? String.fromCharCode(64 + column) : columnName(Math.floor((column - 1) / 26)) + columnName(((column - 1) % 26) + 1)

/** What is read of a sheet: where rows and cells begin, and what is in the cells. */
const PARTS_OF_SHEET = /<(?:\w+:)?(row|c|v|is)(?=[\s/>])([^<>]*)>([^<]*)/g

const count = (columns: Map<number, ColumnCells>, column: number, kind: CellKind, odd: boolean): void => {
  if (!columns.has(column)) columns.set(column, { number: 0, day: 0, moment: 0, other: 0, early: 0, written: 0, text: 0, boolean: 0, odd: 0 })
  const cells = columns.get(column)!
  cells[kind]++
  if (odd) cells.odd++
}

/** The cells of the first sheet of a workbook, or null where there are none or that was `stopped`. Fails for what is no workbook. */
export async function readCells(path: string, stopped: () => boolean): Promise<SheetCells | null> {
  const file = await open(path)
  try {
    const parts = await partsOf(file)
    const { path: sheet, from1904 } = await firstSheet(file, parts)
    const part = parts.get(sheet)
    if (!part) return null
    const styles = await kindsByStyle(file, parts)
    const head: SheetRow[] = []
    const columns = new Map<number, ColumnCells>()
    const found = { lastRow: 0, left: Infinity, right: 0 }
    let row = 0
    let cell = { column: 0, type: '', style: 0 }
    const add = (kind: CellKind, odd = false): void => {
      const { column } = cell
      if (column > MOST_COLUMNS) throw new Error('Too many columns')
      found.lastRow = row
      found.left = Math.min(found.left, column)
      found.right = Math.max(found.right, column)
      if (head.at(-1)?.row !== row && head.length < HEAD_ROWS) head.push({ row, cells: new Map() })
      if (head.at(-1)!.row === row) return void head.at(-1)!.cells.set(column, { kind, odd })
      count(columns, column, kind, odd)
    }
    const take = (xml: string): void => {
      for (const [, name, inside, text] of xml.matchAll(PARTS_OF_SHEET)) {
        if (name === 'row') {
          row = Number(/\br=["'](\d+)/.exec(inside)?.[1] ?? row + 1)
          cell = { column: 0, type: '', style: 0 }
        } else if (name === 'c') {
          const at = /\br=["']([A-Z]+)/.exec(inside)?.[1]
          const column = at === undefined ? cell.column + 1 : columnOf(at)
          cell = { column, type: /\bt=["'](\w+)/.exec(inside)?.[1] ?? 'n', style: Number(/\bs=["'](\d+)/.exec(inside)?.[1] ?? 0) }
        } else if (name === 'is') add('text')
        else if (text !== '') {
          if (cell.type !== 'n') add(cell.type === 'b' ? 'boolean' : cell.type === 'd' ? 'written' : 'text')
          else {
            const kind = styles[cell.style] ?? 'number'
            const value = Number(text)
            const odd = ODD_NUMBER.test(text)
            if (kind !== 'day' && kind !== 'moment') add(kind, odd)
            // Without a day, it is a time of the day in the format of a date.
            else if (value < 61 && !from1904) add(value > 0 && value < 1 ? 'other' : 'early', odd)
            else add(Number.isInteger(value) ? kind : 'moment', odd)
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
        if (text.length - whole > MAX_BETWEEN) throw new Error('Too large')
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
      from1904,
      columnsFrom: (from) => {
        const all = new Map([...columns].map(([column, cells]) => [column, { ...cells }]))
        for (const { row: number, cells } of head) {
          if (number < from) continue
          for (const [column, { kind, odd }] of cells) count(all, column, kind, odd)
        }
        return all
      }
    }
  } finally {
    await file.close()
  }
}
