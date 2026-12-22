// @vitest-environment happy-dom
// Which tab of the pane a run shows when Execution Plan was showing as it started.
import { afterEach, expect, it } from 'vitest'
import type { QueryPlan } from '../src/shared/protocol'
import { startPage, stopPage } from './helpers/page'
import type { StartedPage } from './helpers/page'

afterEach(stopPage)

const plan = (name: string): QueryPlan => ({ actual: true, sql: 'select 1', seconds: null, root: { name, details: [], estimatedRows: 1, rows: 1, seconds: 0, children: [] } })
const shown = (app: StartedPage): string => app.one('.pane-tab.is-active').textContent!
const operators = (app: StartedPage): (string | null)[] => [...app.host.querySelectorAll('.plan-node-title')].map((each) => each.textContent)

/** The events of a run, up to but not its end. */
async function begin(app: StartedPage, name: string | null, grid = true): Promise<void> {
  await app.command('execute')
  const { tabId, runId } = app.runs().at(-1)!
  if (grid) {
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns: [{ name: 'a', type: 'INTEGER', align: 'right' }] })
    await app.say({ type: 'resultEnd', tabId, runId, resultId: 0, rowCount: 0, truncated: false })
  }
  if (name) await app.say({ type: 'plan', tabId, runId, planId: 0, number: 1, plan: plan(name) })
}
/** A page with Actual Plan on and the plan of a first run showing. */
async function onPlan(): Promise<StartedPage> {
  const app = await startPage()
  await app.command('toggleActualPlan')
  await begin(app, 'FILTER')
  await app.end()
  expect(shown(app)).toBe('Results')
  await app.click([...app.host.querySelectorAll('.pane-tab')].at(-1)!)
  expect(operators(app)).toEqual(['Filter'])
  return app
}

it('stays on the plan, with the one from before until the run is over', async () => {
  const app = await onPlan()
  await begin(app, 'ORDER_BY')
  expect(shown(app)).toBe('Execution Plan')
  expect(operators(app)).toEqual(['Filter'])
  expect(app.one('.plans-body').getAttribute('aria-busy')).toBe('true')
  await app.end()
  expect(shown(app)).toBe('Execution Plan')
  expect(operators(app)).toEqual(['Order By'])
  expect(app.one('.plans-body').getAttribute('aria-busy')).toBe('false')
})

it('goes where a run goes when it gives no plan or fails', async () => {
  const app = await onPlan()
  await begin(app, null)
  await app.end()
  expect(shown(app)).toBe('Results')
  expect(app.host.querySelectorAll('.pane-tab')).toHaveLength(2)

  const failing = await onPlan()
  await begin(failing, 'ORDER_BY')
  await failing.end({ status: 'error' })
  expect(shown(failing)).toBe('Messages')

  const cancelled = await onPlan()
  await begin(cancelled, 'ORDER_BY')
  await cancelled.end({ status: 'cancelled' })
  expect(shown(cancelled)).toBe('Results')
})

it('goes to the results at once with Actual Plan off, and leaves a tab chosen meanwhile', async () => {
  const app = await onPlan()
  await app.command('toggleActualPlan')
  await begin(app, null)
  expect(shown(app)).toBe('Results')
  expect(app.host.querySelector('.plan')).toBeNull()
  await app.end()

  const moved = await onPlan()
  await begin(moved, 'ORDER_BY')
  await moved.click(moved.one('.pane-tab'))
  await moved.end()
  expect(shown(moved)).toBe('Results')
})

it('keeps the plan of before while the next is estimated, too', async () => {
  const app = await onPlan()
  await app.command('estimatedPlan')
  expect(operators(app)).toEqual(['Filter'])
  await app.end({ status: 'error' })
  expect(shown(app)).toBe('Messages')
})
