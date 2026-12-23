/** An Excel workbook with the sheets a test needs, which DuckDB writes only one of. */
import { crc32 } from 'node:zlib'

/** A `day` is a cell with a date, which a workbook has as the number of the day and the format it is shown in: also with the time, or as nothing but that. */
export type Cell = string | number | boolean | { day: number; as?: keyof typeof STYLES } | null
const STYLES = { date: 1, moment: 2, time: 3 }

const escaped = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')

/** A zip file with these files in it, none of them compressed. */
function zip(files: [string, string][]): Buffer {
  const parts: Buffer[] = []
  const listed: Buffer[] = []
  let at = 0
  for (const [name, text] of files) {
    const path = Buffer.from(name)
    const data = Buffer.from(text)
    // From the version to the length of what is extra, which the list at the end has too.
    const facts = Buffer.alloc(26)
    facts.writeUInt16LE(20, 0)
    facts.writeUInt16LE(0x21, 8)
    facts.writeUInt32LE(crc32(data), 10)
    facts.writeUInt32LE(data.length, 14)
    facts.writeUInt32LE(data.length, 18)
    facts.writeUInt16LE(path.length, 22)
    const place = Buffer.alloc(14)
    place.writeUInt32LE(at, 10)
    listed.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), facts, place, path)
    const whole = [Buffer.from('PK\x03\x04', 'latin1'), facts, path, data]
    parts.push(...whole)
    at += whole.reduce((sum, part) => sum + part.length, 0)
  }
  const list = Buffer.concat(listed)
  const end = Buffer.alloc(22)
  end.write('PK\x05\x06', 'latin1')
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(list.length, 12)
  end.writeUInt32LE(at, 16)
  return Buffer.concat([...parts, list, end])
}

/**
 * The bytes of a workbook with these sheets, in their order, each as its rows. A row without cells is left out of the file,
 * as Excel does. `facts` is the element with what holds for all of the workbook, and `parts` has parts that are other ones.
 */
export function workbook(sheets: Record<string, Cell[][]>, facts = '', parts: Record<string, string> = {}): Buffer {
  const names = Object.keys(sheets)
  const cell = (value: Cell, row: number, column: number): string => {
    const at = `${String.fromCharCode(65 + column)}${row + 1}`
    if (value === null) return ''
    if (typeof value === 'boolean') return `<c r="${at}" t="b"><v>${Number(value)}</v></c>`
    if (typeof value === 'object') return `<c r="${at}" s="${STYLES[value.as ?? 'date']}"><v>${value.day}</v></c>`
    return typeof value === 'number' ? `<c r="${at}"><v>${value}</v></c>` : `<c r="${at}" t="inlineStr"><is><t>${escaped(value)}</t></is></c>`
  }
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const packaged = 'http://schemas.openxmlformats.org/package/2006'
  const sheetType = 'application/vnd.openxmlformats-officedocument.spreadsheetml'
  const files: [string, string][] = [
    [
      '[Content_Types].xml',
      `${head}<Types xmlns="${packaged}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${sheetType}.sheet.main+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="${sheetType}.styles+xml"/>` +
        `${names.map((_name, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="${sheetType}.worksheet+xml"/>`).join('')}</Types>`
    ],
    ['_rels/.rels', `${head}<Relationships xmlns="${packaged}/relationships"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    [
      'xl/workbook.xml',
      `${head}<workbook xmlns="${main}" xmlns:r="${office}">${facts}<sheets>` +
        `${names.map((name, index) => `<sheet name="${escaped(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')}</sheets></workbook>`
    ],
    [
      'xl/_rels/workbook.xml.rels',
      `${head}<Relationships xmlns="${packaged}/relationships">` +
        `${names.map((_name, index) => `<Relationship Id="rId${index + 1}" Type="${office}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('')}` +
        `<Relationship Id="rId${names.length + 1}" Type="${office}/styles" Target="styles.xml"/></Relationships>`
    ],
    // The first format is that of any cell, and the others are in the order of the styles.
    ['xl/styles.xml', `${head}<styleSheet xmlns="${main}"><cellXfs count="4"><xf numFmtId="0"/>${[14, 22, 21].map((format) => `<xf numFmtId="${format}" applyNumberFormat="1"/>`).join('')}</cellXfs></styleSheet>`],
    ...names.map((name, index): [string, string] => {
      const rows = sheets[name].map((cells, row) => (cells.length === 0 ? '' : `<row r="${row + 1}">${cells.map((value, column) => cell(value, row, column)).join('')}</row>`))
      return [`xl/worksheets/sheet${index + 1}.xml`, `${head}<worksheet xmlns="${main}"><sheetData>${rows.join('')}</sheetData></worksheet>`]
    })
  ]
  return zip(files.map(([name, text]) => [name, parts[name] ?? text]))
}
