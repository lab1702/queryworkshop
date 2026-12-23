/** When the engine tells the page of the columns of files. */
import { afterEach, expect, it, vi } from 'vitest'
import type { FileColumns } from '../src/shared/fileSources'
import { startEngine, stopEngine } from './helpers/engineProcess'

afterEach(stopEngine)

const files: FileColumns = { "'a.csv'": [{ name: 'id', type: 'BIGINT', nullable: true }] }
const read = [{ sources: [], taken: [], searchPath: '', home: '' }]

it('tells the columns of the files of a run after its end and after the catalog', async () => {
  const { page } = await startEngine({
    run: async () => ({ done: ['select 1'], files: read }),
    learnFiles: async (given: unknown) => (given === read ? files : {})
  })
  page.ask({ type: 'run', tabId: 'tab', runId: 'r', sql: 'select 1' })
  await vi.waitFor(() => expect(page.told('fileColumns')).toEqual([{ type: 'fileColumns', tabId: 'tab', files }]))
  const types = page.posted.map(({ type }) => type)
  expect(types.lastIndexOf('catalog')).toBeLessThan(types.indexOf('fileColumns'))
})

it('tells nothing of a run that read none, nor where none could be learnt', async () => {
  const learnFiles = vi.fn(async () => ({}))
  let trace: object = { done: ['select 1'] }
  const asked = vi.fn(async () => trace)
  const { page } = await startEngine({ run: asked, learnFiles })
  page.ask({ type: 'run', tabId: 'tab', runId: 'r', sql: 'select 1' })
  await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce())
  trace = { done: ['select 1'], files: read }
  page.ask({ type: 'run', tabId: 'tab', runId: 's', sql: 'select 1' })
  await vi.waitFor(() => expect(learnFiles).toHaveBeenCalled())
  expect(learnFiles).toHaveBeenCalledOnce()
  expect(page.told('fileColumns')).toEqual([])
})
