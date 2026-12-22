/** How the plans in the results pane are shown: the size, the place and the operator chosen, also from one run to the next. */
import type { PlanNode } from '../../shared/protocol'
import type { NumberedPlan } from './state/model'

/** How a plan was left. Only the pane that is showing is in the DOM, and a plan comes back to it as it was. */
export interface KeptView {
  /** Tells the plan from every other, also from the one with its number in another run. */
  key: number
  zoom: number
  /** Set until it is first drawn for a plan that is to be made to fit then, which goes by the size of the pane. */
  fits: boolean
  left: number
  top: number
  selected: number
}

/** By the first operator of the plan, which stays the same object for as long as the plan is there. */
const keptViews = new WeakMap<PlanNode, KeptView>()
let lastKey = 0

/** What the plans of a query window start with, from how the user left the ones before: tuning is a round of runs. */
export interface PlanHabits {
  /** The size last chosen, or that a plan is to fit. */
  zoom: number | 'fit'
  /** By the number of its query, the shape and the view of the last plan. */
  last: Map<number, { shape: string; view: KeptView }>
}

const planHabits = new Map<string, PlanHabits>()

/** Those of a query window, which stay the same object until it is closed. */
export function habitsOf(tabId: string): PlanHabits {
  let habits = planHabits.get(tabId)
  if (!habits) planHabits.set(tabId, (habits = { zoom: 1, last: new Map() }))
  return habits
}

/** Forgets how the plans of a query window that is closing were left. */
export function forgetPlanViews(tabId: string): void {
  planHabits.delete(tabId)
}

/** The operators of a plan and which feeds which. Two plans that have this alike are of the same shape. */
const planShape = (node: PlanNode): string => `${node.name}(${node.children.map(planShape).join()})`

/**
 * How a plan is shown. A new one has the size the user last chose in the window. Where it has the shape of the one it
 * takes the place of, it has the same operator chosen and is scrolled the same; in another plan the first is chosen.
 */
export function viewOf({ root, number }: NumberedPlan, habits: PlanHabits): KeptView {
  const kept = keptViews.get(root)
  if (kept) return kept
  const last = habits.last.get(number)
  const shape = planShape(root)
  const fits = habits.zoom === 'fit'
  const from = last?.shape === shape ? last.view : { zoom: 1, left: 0, top: 0, selected: 0 }
  const zoom = habits.zoom === 'fit' ? from.zoom : habits.zoom
  // What is at the top left stays there at another size.
  const scale = zoom / from.zoom
  const view = { key: ++lastKey, zoom, fits, left: from.left * scale, top: from.top * scale, selected: from.selected }
  keptViews.set(root, view)
  habits.last.set(number, { shape, view })
  return view
}
