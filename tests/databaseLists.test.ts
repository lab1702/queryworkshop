// What the editor goes on suggesting of a database that cannot be read for now.
import { expect, it } from 'vitest'
import { withLastRead } from '../src/renderer/src/state/databaseLists'
import type { CatalogDatabase } from '../src/shared/protocol'

it('has all that was in a database when it was last read, and how it is attached now', () => {
  const before: CatalogDatabase = {
    name: 'shop',
    path: '/data/shop.db',
    readOnly: false,
    objects: [],
    macros: [],
    sequences: [{ schema: 'main', name: 'numbers', start: '1', increment: '1' }],
    types: [{ schema: 'main', name: 'mood', definition: "ENUM('ok')" }],
    schemas: ['crm', 'staging']
  }
  const locked: CatalogDatabase = { name: 'shop', path: '/data/shop.db', readOnly: true, objects: [], macros: [], problem: 'IO Error: locked' }
  expect(withLastRead([locked], [before])).toEqual([{ ...before, readOnly: true, reopenable: undefined, problem: 'IO Error: locked' }])
  // Never read, or another file under the name.
  expect(withLastRead([locked], [])).toEqual([locked])
  expect(withLastRead([locked], [{ ...before, path: '/data/other.db' }])).toEqual([locked])
})
