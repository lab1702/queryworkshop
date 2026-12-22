// The status bar of a run that was asked for plans, or had no statement in it.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { StatusBar } from '../src/renderer/src/components/StatusBar'
import { blankTab } from '../src/renderer/src/state/model'
import type { QueryTab } from '../src/renderer/src/state/model'

const bar = (more: Partial<QueryTab>): string => {
  const engine = { state: 'ready' as const, version: 'v1', database: 'memory' }
  return renderToStaticMarkup(createElement(StatusBar, { engine, tab: { ...blankTab('t', 1), ...more }, notice: null, tabMovesFocus: false }))
}
const plan = {
  id: 0,
  number: 1,
  actual: true,
  sql: 'select 1',
  seconds: 1,
  root: { name: 'DUMMY_SCAN', details: [], estimatedRows: null, rows: 1, seconds: 1, children: [] }
}

it('says that a run gave no actual plan, only where they were asked for and none came', () => {
  const without = 'Query executed successfully, without an actual plan: see Messages.'
  expect(bar({ status: 'ok', actualPlans: true })).toContain(without)
  expect(bar({ status: 'ok', actualPlans: true, plans: [plan] })).toContain('Query executed successfully.')
  expect(bar({ status: 'ok' })).toContain('Query executed successfully.')
  expect(bar({ status: 'error', actualPlans: true })).toContain('Query completed with errors.')
})

it('says that there is no estimated plan, or not one for every statement', () => {
  const none = 'No estimated plan: see Messages. No statement was executed.'
  expect(bar({ status: 'ok', planOnly: true })).toContain(none)
  expect(bar({ status: 'ok', planOnly: true, unplanned: true })).toContain(none)
  expect(bar({ status: 'ok', planOnly: true, unplanned: true, plans: [plan] })).toContain('Estimated plan displayed, but not for every statement: see Messages.')
  expect(bar({ status: 'ok', planOnly: true, plans: [plan] })).toContain('Estimated plan displayed. No statement was executed.')
  expect(bar({ status: 'error', planOnly: true, unplanned: true })).toContain('Estimated plan completed with errors.')
})

it('does not call a run without a statement a success', () => {
  const nothing = 'Nothing was executed: there are only comments here.'
  expect(bar({ status: 'ok', nothing })).toContain(nothing)
  expect(bar({ status: 'ok', nothing, actualPlans: true })).toContain(nothing)
  expect(bar({ status: 'ok', nothing })).not.toContain('successfully')
})
