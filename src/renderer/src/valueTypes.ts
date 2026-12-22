/**
 * What is in a column's type, as the engine writes it (see `typeLabel` there), for the value viewer: a map arrives as a
 * list of its entries, and only the type says that it is one.
 */

/** The parts of a list written between parentheses, by the commas that are in no parentheses or quotes of their own. */
function partsOf(list: string): string[] {
  const parts: string[] = []
  let depth = 0
  let from = 0
  for (let at = 0; at < list.length; at++) {
    const char = list[at]
    if (char === '"' || char === "'") {
      // A quote in the name is written twice, which closes it and opens it again.
      const end = list.indexOf(char, at + 1)
      at = end === -1 ? list.length : end
    } else if (char === '(') depth++
    else if (char === ')') depth--
    else if (char === ',' && depth === 0) {
      parts.push(list.slice(from, at).trim())
      from = at + 1
    }
  }
  return [...parts, list.slice(from).trim()]
}

/** What is between the parentheses of a type that starts with `word`, or null for any other type. */
const inside = (type: string, word: string): string | null =>
  type.startsWith(`${word}(`) && type.endsWith(')') ? type.slice(word.length + 1, -1) : null

/** The types of the keys and of the values of a map, or null for a type that is not a map. */
export function mapTypes(type: string): { key: string; value: string } | null {
  const list = inside(type, 'MAP')
  if (list === null) return null
  const [key = '', value = ''] = partsOf(list)
  return { key, value }
}

/** The type of the member `key` of a value of `type`: of an item of a list, or of a field. Empty where the type does not say. */
export function memberType(type: string, key: string, tag?: unknown): string {
  const item = /^(.*)\[\d*\]$/s.exec(type)
  if (item) return item[1]
  const tuple = inside(type, 'TUPLE')
  if (tuple !== null) return partsOf(tuple)[Number(key)] ?? ''
  const isUnion = inside(type, 'UNION') !== null
  // A union arrives as {tag, value}, and the value is of the member that the tag names.
  if (isUnion && key !== 'value') return ''
  const name = isUnion ? String(tag) : key
  for (const field of partsOf(inside(type, 'STRUCT') ?? inside(type, 'UNION') ?? '')) {
    const named = /^"((?:[^"]|"")*)" (.*)$/s.exec(field)
    if (named && named[1].replaceAll('""', '"') === name) return named[2]
  }
  return ''
}
