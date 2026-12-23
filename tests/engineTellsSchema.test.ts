/** What the engine tells the page of a query window's schema once its database has been picked. */
import { afterEach, expect, it, vi } from 'vitest'
import { startEngine, stopEngine } from './helpers/engineProcess'

afterEach(stopEngine)

it('tells the schema a query window is in after a switch of its database, which the reply names alone', async () => {
  const { page } = await startEngine({
    useDatabase: async () => 'shop',
    schemaOf: () => ({ database: 'shop', schema: 'sales' })
  })
  page.ask({ type: 'useDatabase', requestId: 'r', tabId: 'tab', database: 'shop' })
  await vi.waitFor(() => expect(page.told('tabSchema')).toEqual([{ type: 'tabSchema', tabId: 'tab', database: 'shop', schema: 'sales' }]))
  // After the reply, by which the page puts the window in main of the database it names.
  const types = page.posted.map(({ type }) => type)
  expect(types.indexOf('reply')).toBeGreaterThan(-1)
  expect(types.indexOf('reply')).toBeLessThan(types.indexOf('tabSchema'))
})
