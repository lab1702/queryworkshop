/** The fields of a struct, as the text of its type has them. */
import type { CatalogColumn } from './protocol'

/**
 * The fields of a type that is a struct, or the members of a union, which are read with a dot after the name of the
 * column as well: a and b for STRUCT(a INTEGER, b VARCHAR). None for any other type, nor for a list of structs.
 */
export function fieldsOf(type: string): CatalogColumn[] {
  if (!/^(?:STRUCT|UNION)\(/i.test(type)) return []
  const fields: CatalogColumn[] = []
  let field = ''
  let depth = 0
  // The quote that is open: around a name, or around one of the values of an ENUM.
  let quote = ''
  for (let i = type.indexOf('('); i < type.length; i++) {
    const ch = type[i]
    // A quote inside quotes is doubled, which closes it and opens it again.
    if (quote !== '') quote = ch === quote ? '' : quote
    else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(' && depth++ === 0) continue
    else if ((ch === ')' && --depth === 0) || (ch === ',' && depth === 1)) {
      const [, quoted, plain, own] = /^\s*(?:"((?:[^"]|"")*)"|([^\s"]+))\s+(.+)$/s.exec(field) ?? []
      // Those of row(1, 2) have no names.
      if (own !== undefined) fields.push({ name: quoted?.replaceAll('""', '"') ?? plain, type: own, nullable: true })
      field = ''
      if (depth === 0) return i === type.length - 1 ? fields : []
      continue
    }
    field += ch
  }
  return []
}

/** The fields that a path of names leads to, from a column of type `type`; none where it leads to something else. */
export function fieldsAlong(type: string, path: string[], same: (a: string, b: string) => boolean): CatalogColumn[] {
  let fields = fieldsOf(type)
  for (const name of path) fields = fieldsOf(fields.find((field) => same(field.name, name))?.type ?? '')
  return fields
}
