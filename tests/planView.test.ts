// @vitest-environment happy-dom
/// <reference path="../src/renderer/src/env.d.ts" />
// Finding one's way in a large plan: to the slowest operator, closer and further away, and by dragging it; and a
// plan of hundreds of operators, of which choosing one draws only two again. Also the keys that move through one.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlanView, fittedZoom, planTarget, steppedZoom, wheeledZoom } from '../src/renderer/src/components/PlanView'
import { layoutPlan, operatorSubject, slowestOperator } from '../src/shared/plans'
import type { NumberedPlan } from '../src/renderer/src/state/model'
import type { PlanNode } from '../src/shared/protocol'
import { tagsWith } from './helpers/markup'

vi.mock('../src/shared/plans', async (original) => {
  const plans = await original<typeof import('../src/shared/plans')>()
  // Asked for once each time an operator's box is drawn.
  return { ...plans, operatorSubject: vi.fn(plans.operatorSubject) }
})
const drawn = vi.mocked(operatorSubject)

const operator = (name: string, seconds: number | null, ...children: PlanNode[]): PlanNode => ({
  name,
  details: [],
  estimatedRows: 10,
  rows: seconds === null ? null : 10,
  seconds,
  children
})
const planOf = (root: PlanNode): NumberedPlan => ({ id: 1, number: 1, actual: root.seconds !== null, sql: 'select 1', seconds: null, root })
const joined = (): PlanNode =>
  operator('PROJECTION', 0.01, operator('HASH_JOIN', 0.47, operator('SEQ_SCAN', 0.4), operator('FILTER', 0.02, operator('SEQ_SCAN', 0.1))))
/** A join of joins with `count` operators. */
function joins(count: number): PlanNode {
  let root = operator('SEQ_SCAN', 0.001)
  for (let made = 1; made + 2 <= count; made += 2) root = operator('HASH_JOIN', 0.001, root, operator('SEQ_SCAN', 0.001))
  return root
}

let root: Root
let host: HTMLElement
/** The query window, which each test has one of its own of. */
let tabId = ''
let windows = 0
const show = (...plans: NumberedPlan[]): void => act(() => root.render(createElement(PlanView, { tabId, plans })))
const one = (selector: string): HTMLElement => host.querySelector<HTMLElement>(selector)!
const button = (name: string): HTMLElement => {
  const found = [...host.querySelectorAll('button')].find((each) => each.getAttribute('aria-label') === name || each.textContent === name)
  if (!found) throw new Error(`no button ${name}`)
  return found
}
const press = (target: HTMLElement): void => act(() => target.click())
const size = (): string => one('.plan-zoom-level').textContent!
const chosen = (): (string | null)[] =>
  [...host.querySelectorAll('.plan-node[aria-pressed="true"] .plan-node-title')].map((each) => each.textContent)

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  tabId = `tab${++windows}`
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe('the slowest operator of a plan', () => {
  it('is the one that took the most time, and none in a plan without times', () => {
    expect(slowestOperator(layoutPlan(joined()).nodes)?.node.name).toBe('HASH_JOIN')
    expect(slowestOperator(layoutPlan(operator('PROJECTION', null, operator('SEQ_SCAN', null))).nodes)).toBeNull()
    expect(slowestOperator(layoutPlan(operator('PROJECTION', 0)).nodes)).toBeNull()
  })

  it('is named in the header, and gone to from there', () => {
    show(planOf(joined()))
    expect(chosen()).toEqual(['Projection'])
    const shown = vi.fn()
    host.querySelectorAll('.plan-node')[1].scrollIntoView = shown
    const link = one('.plan-slowest')
    expect(link.textContent).toBe('Slowest: Hash Join 47%')
    press(link)
    expect(chosen()).toEqual(['Hash Join'])
    expect(one('.plan-details-title').textContent).toBe('Hash Join')
    expect(document.activeElement).toBe(host.querySelectorAll('.plan-node')[1])
    expect(shown).toHaveBeenCalledWith({ block: 'center', inline: 'center' })
  })

  it('is not there in an estimated plan', () => {
    show(planOf(operator('PROJECTION', null, operator('SEQ_SCAN', null))))
    expect(one('.plan-slowest')).toBeNull()
  })
})

describe('the size a plan is drawn at', () => {
  it('goes in steps from 25% to 200%, and back', () => {
    expect(steppedZoom(1, 1)).toBe(1.1)
    expect(steppedZoom(1, -1)).toBe(0.9)
    expect(steppedZoom(1.02, -1)).toBe(1)
    expect(steppedZoom(2, 1)).toBe(2)
    expect(steppedZoom(0.25, -1)).toBe(0.25)
    // Smaller than that only by Fit, from which there is a way back but none further.
    expect(steppedZoom(0.1, -1)).toBe(0.1)
    expect(steppedZoom(0.1, 1)).toBe(0.25)
  })

  it('follows the wheel, and comes back to where it was', () => {
    expect(wheeledZoom(1, -100)).toBeGreaterThan(1.1)
    expect(wheeledZoom(wheeledZoom(1, -100), 100)).toBe(1)
    expect(wheeledZoom(1.9, -100)).toBe(2)
    expect(wheeledZoom(0.3, 5000)).toBe(0.25)
    expect(wheeledZoom(0.1, 100)).toBe(0.1)
    expect(wheeledZoom(0.1, -100)).toBeLessThan(0.25)
  })

  it('fits the width and the height, and never enlarges', () => {
    expect(fittedZoom({ width: 1000, height: 100 }, { width: 500, height: 500 })).toBe(0.5)
    expect(fittedZoom({ width: 100, height: 1000 }, { width: 500, height: 333.3 })).toBe(0.333)
    expect(fittedZoom({ width: 100, height: 100 }, { width: 500, height: 500 })).toBe(1)
    expect(fittedZoom({ width: 1e6, height: 100 }, { width: 500, height: 500 })).toBe(0.05)
  })

  it('is changed by the buttons, with room for the scrollbars to go by', () => {
    show(planOf(joined()))
    const width = parseFloat(one('.plan-sizer').style.width)
    press(button('Zoom In'))
    expect(size()).toBe('110%')
    expect(one('.plan-canvas').style.transform).toBe('scale(1.1)')
    expect(parseFloat(one('.plan-canvas').style.width)).toBe(width)
    expect(parseFloat(one('.plan-sizer').style.width)).toBeCloseTo(width * 1.1)
    press(button('Zoom Out'))
    press(button('Zoom Out'))
    expect(size()).toBe('90%')
    press(one('.plan-zoom-level'))
    expect(size()).toBe('100%')
    for (let i = 0; i < 9; i++) press(button('Zoom Out'))
    expect(size()).toBe('25%')
    // Still there for the keyboard.
    expect(button('Zoom Out').getAttribute('aria-disabled')).toBe('true')
    expect(button('Zoom In').getAttribute('aria-disabled')).toBe('false')
  })

  it('is changed by the wheel with Ctrl or Cmd, around the pointer, and the page is not', () => {
    show(planOf(joined()))
    const diagram = one('.plan-diagram')
    const wheel = (more: WheelEventInit): WheelEvent => {
      // happy-dom's own has neither the keys held nor the place of the pointer.
      const event = Object.assign(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true, ...more }), {
        clientX: 200,
        clientY: 50,
        ctrlKey: more.ctrlKey ?? false,
        metaKey: more.metaKey ?? false
      })
      act(() => void diagram.dispatchEvent(event))
      return event
    }
    expect(wheel({}).defaultPrevented).toBe(false)
    expect(size()).toBe('100%')
    diagram.scrollLeft = 100
    diagram.scrollTop = 30
    expect(wheel({ ctrlKey: true }).defaultPrevented).toBe(true)
    expect(size()).toBe('126%')
    const zoom = parseFloat(one('.plan-canvas').style.getPropertyValue('--plan-zoom'))
    expect(diagram.scrollLeft).toBeCloseTo(300 * zoom - 200, 0)
    expect(diagram.scrollTop).toBeCloseTo(80 * zoom - 50, 0)
    wheel({ metaKey: true, deltaY: 100 })
    expect(size()).toBe('100%')
    expect(diagram.scrollLeft).toBeCloseTo(100, 0)
  })

  it('makes the whole plan fit', () => {
    show(planOf(joined()))
    const diagram = one('.plan-diagram')
    Object.defineProperties(diagram, { offsetWidth: { value: 400 }, offsetHeight: { value: 300 } })
    press(button('Fit'))
    const sizer = one('.plan-sizer').style
    expect(parseFloat(sizer.width)).toBeLessThanOrEqual(400)
    expect(parseFloat(sizer.width)).toBeGreaterThan(395)
    expect(parseFloat(sizer.height)).toBeLessThanOrEqual(300)
  })

  it('is as it was when the user comes back to the plan', () => {
    const plan = planOf(joined())
    show(plan)
    press(button('Zoom In'))
    press(host.querySelectorAll<HTMLElement>('.plan-node')[2])
    const diagram = one('.plan-diagram')
    diagram.scrollLeft = 70
    act(() => void diagram.dispatchEvent(new Event('scroll')))
    act(() => root.render(null))
    show(plan)
    expect(size()).toBe('110%')
    expect(chosen()).toEqual(['Seq Scan'])
    expect(one('.plan-diagram').scrollLeft).toBe(70)
    // A plan of another shape is shown from its start, at the size chosen last.
    show(planOf(operator('PROJECTION', 0.01, operator('SEQ_SCAN', 0.4))))
    expect(size()).toBe('110%')
    expect(chosen()).toEqual(['Projection'])
    expect(one('.plan-diagram').scrollLeft).toBe(0)
  })
})

describe('from one run to the next', () => {
  /** Gives the pane a size, which nothing has here, for the plans that are drawn from now on. */
  const sized = (width: number, height: number): void => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(width)
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(height)
  }
  afterEach(() => void vi.restoreAllMocks())
  const wide = (): PlanNode => operator('PROJECTION', 0.1, operator('ORDER_BY', 0.1, joined()))

  it('opens plans fitted once Fit was pressed, but no smaller than can be read, until another size is chosen', () => {
    sized(700, 300)
    show(planOf(joined()))
    expect(size()).toBe('100%')
    press(button('Fit'))
    const fitted = size()
    expect(fitted).toBe('80%')
    show(planOf(wide()))
    expect(size()).toBe('53%')
    // This one would be far smaller, and is with the button.
    show(planOf(joins(41)))
    expect(size()).toBe('50%')
    press(button('Fit'))
    expect(parseInt(size(), 10)).toBeLessThan(25)
    show(planOf(joined()))
    expect(size()).toBe(fitted)
    press(button('Zoom In'))
    const byHand = size()
    show(planOf(wide()))
    expect(size()).toBe(byHand)
  })

  it('keeps each query window to its own', () => {
    show(planOf(joined()))
    press(button('Zoom Out'))
    tabId += ' other'
    show(planOf(joined()))
    expect(size()).toBe('100%')
  })

  it('keeps the chosen operator and the place in a plan of the same shape, whatever its rows and times', () => {
    show(planOf(joined()))
    const scan = host.querySelectorAll<HTMLElement>('.plan-node')[2]
    act(() => scan.focus())
    press(scan)
    const diagram = one('.plan-diagram')
    diagram.scrollLeft = 70
    act(() => void diagram.dispatchEvent(new Event('scroll')))
    const again = joined()
    again.children[0].seconds = 2
    show(planOf(again))
    expect(chosen()).toEqual(['Seq Scan'])
    expect(one('.plan-node[aria-pressed="true"]')).toBe(host.querySelectorAll('.plan-node')[2])
    expect(one('.plan-diagram').scrollLeft).toBe(70)
    // The keyboard was on it, and is again.
    expect(document.activeElement).toBe(host.querySelectorAll('.plan-node')[2])
    show(planOf(wide()))
    expect(chosen()).toEqual(['Projection'])
  })
})

/** Gives everything a place, which nothing has here: each plan is 300 high and the pane 200, with the operators 100 under the top of their plan. */
function placed(): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const body = one('.plans-body')
    const section = [...body.children].indexOf(this.closest('.plan')!)
    if (section === -1) return new DOMRect(0, 0, 500, 200)
    const top = section * 300 - body.scrollTop
    return this.matches('.plan-node') ? new DOMRect(10, top + 100, 100, 50) : new DOMRect(0, top, 500, 300)
  })
}

describe('several plans, from one run to the next', () => {
  let scrolled = 0
  beforeEach(() => {
    placed()
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      const { top, bottom } = this.getBoundingClientRect()
      scrolled++
      if (top < 0) one('.plans-body').scrollTop += top
      else if (bottom > 200) one('.plans-body').scrollTop += bottom - 200
    }
    scrolled = 0
  })
  afterEach(() => {
    vi.restoreAllMocks()
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView
  })
  const run = (...numbers: number[]): NumberedPlan[] => numbers.map((number) => ({ ...planOf(joined()), id: number, number }))
  const rerun = (...numbers: number[]): void => {
    const plans = run(...numbers)
    show(...plans)
  }
  const keyboardIn = (): string | null | undefined => document.activeElement?.closest('.plan')?.getAttribute('aria-label')
  const nodeOf = (section: number): HTMLElement => one(`.plan:nth-child(${section + 1}) .plan-node`)

  it('keeps what is at the top there, also when there are more plans above it', () => {
    rerun(1, 2, 3, 4)
    one('.plans-body').scrollTop = 640
    rerun(1, 3, 4)
    expect(one('.plans-body').scrollTop).toBe(340)
    rerun(1, 2, 3, 4)
    expect(one('.plans-body').scrollTop).toBe(640)
    expect(document.activeElement).toBe(document.body)
    expect(scrolled).toBe(0)
  })

  it('has the keyboard on the operator that had it, all in view', () => {
    rerun(1, 2, 3, 4)
    act(() => nodeOf(2).focus())
    // The operator is at 700 to 750, of which this shows the upper half.
    one('.plans-body').scrollTop = 525
    rerun(1, 2, 3, 4)
    expect(keyboardIn()).toBe('Query 3, actual plan')
    expect(one('.plans-body').scrollTop).toBe(550)
  })

  it('has it on the operator whose details had it', () => {
    rerun(1, 2)
    one('.plans-body').scrollTop = 300
    act(() => one('.plan:nth-child(2) .plan-details').focus())
    rerun(1, 2)
    expect(document.activeElement).toBe(nodeOf(1))
  })

  it('has it in the plan the user has scrolled to, when its own is out of view', () => {
    rerun(1, 2, 3, 4)
    act(() => nodeOf(0).focus())
    one('.plans-body').scrollTop = 640
    rerun(1, 2, 3, 4)
    expect(keyboardIn()).toBe('Query 3, actual plan')
    expect(one('.plans-body').scrollTop).toBe(640)
  })
})

describe('copying a plan', () => {
  const copyText = vi.fn()
  beforeEach(() => {
    copyText.mockClear()
    // What a test before selected is gone from the page, but not from the selection.
    window.getSelection()!.removeAllRanges()
    window.queryWorkshop = { platform: 'win32', copyText } as unknown as typeof window.queryWorkshop
  })
  const labels = (): (string | null)[] => [...host.querySelectorAll('[role="menuitem"]')].map((each) => each.textContent)
  const choose = (label: string): void => press([...host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((each) => each.textContent === label)!)
  const rightClick = (on: Element): Event => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })
    act(() => void on.dispatchEvent(event))
    return event
  }
  const key = (on: Element, init: KeyboardEventInit): KeyboardEvent => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    act(() => void on.dispatchEvent(event))
    return event
  }

  it('is on the right-click menu, for the operator under the pointer', () => {
    show(planOf(joined()))
    expect(rightClick(host.querySelectorAll('.plan-node-title')[2]).defaultPrevented).toBe(true)
    expect(chosen()).toEqual(['Seq Scan'])
    expect(labels()).toEqual(['Copy Operator Details', 'Copy Plan as Text'])
    choose('Copy Operator Details')
    expect(copyText.mock.calls).toEqual([['Seq Scan\r\nActual rows: 10\r\nEstimated rows: 10\r\nTime, all threads together: 400 ms (40% of the time in operators)']])
    expect(labels()).toEqual([])
    rightClick(one('.plan-canvas'))
    choose('Copy Plan as Text')
    expect(copyText.mock.lastCall![0]).toMatch(/^Query 1: actual plan\r\nselect 1\r\n[^]*\r\n-> Hash Join: 10 rows/)
  })

  it.each([{ key: 'F10', shiftKey: true }, { key: 'ContextMenu' }])('has the menu by the keyboard too: $key', (keys) => {
    show(planOf(joined()))
    const node = host.querySelectorAll('.plan-node')[1] as HTMLElement
    act(() => node.focus())
    expect(key(node, keys).defaultPrevented).toBe(true)
    choose('Copy Operator Details')
    expect(copyText.mock.lastCall![0]).toMatch(/^Hash Join\r\n/)
    expect(document.activeElement).toBe(node)
  })

  it('closes the menu when other plans come, and gives the keyboard to the one of the same query', () => {
    const first = { ...planOf(joined()), id: 0 }
    const second = { ...planOf(joined()), id: 1, number: 2 }
    show(first, second)
    placed()
    one('.plans-body').scrollTop = 300
    rightClick(host.querySelectorAll('.plan')[1].querySelectorAll('.plan-node')[2])
    // One more, as the statements of a script are planned one after the other: the plan of the menu is still there.
    show(first, second, { ...planOf(joined()), id: 2, number: 3 })
    expect(labels()).toHaveLength(2)
    show({ ...planOf(joined()), id: 0 }, { ...planOf(joined()), id: 1, number: 2 })
    expect(labels()).toEqual([])
    expect(document.activeElement).toBe(host.querySelectorAll('.plan')[1].querySelectorAll('.plan-node')[2])
    rightClick(document.activeElement!)
    expect(labels()).toHaveLength(2)
    vi.restoreAllMocks()
  })

  it('copies the details of the operator the keyboard is on with Ctrl+C, unless text is selected', () => {
    show(planOf(joined()))
    const node = host.querySelectorAll('.plan-node')[1] as HTMLElement
    act(() => node.focus())
    expect(key(node, { key: 'c', ctrlKey: true }).defaultPrevented).toBe(true)
    expect(copyText.mock.lastCall![0]).toMatch(/^Hash Join\r\n/)
    copyText.mockClear()
    window.getSelection()!.selectAllChildren(one('.plan-details-title'))
    expect(key(node, { key: 'c', ctrlKey: true }).defaultPrevented).toBe(false)
    expect(copyText).not.toHaveBeenCalled()
    // The menu of the panel has the selected text.
    rightClick(one('.plan-details-title'))
    expect(labels()).toEqual(['Copy', 'Copy Operator Details', 'Copy Plan as Text'])
    choose('Copy')
    expect(copyText.mock.calls).toEqual([['Hash Join']])
  })

  it('copies the details with the keyboard in the panel that has them too, by the key and by Edit > Copy', () => {
    show(planOf(joined()))
    act(() => (host.querySelectorAll('.plan-node')[1] as HTMLElement).focus())
    const panel = one('.plan-details')
    act(() => panel.focus())
    expect(key(panel, { key: 'c', ctrlKey: true }).defaultPrevented).toBe(true)
    const copy = new Event('copy', { bubbles: true, cancelable: true })
    act(() => void panel.dispatchEvent(copy))
    expect(copy.defaultPrevented).toBe(true)
    expect(copyText.mock.calls).toEqual([[expect.stringMatching(/^Hash Join\r\n/)], [expect.stringMatching(/^Hash Join\r\n/)]])
    copyText.mockClear()
    window.getSelection()!.selectAllChildren(one('.plan-details-title'))
    expect(key(panel, { key: 'c', ctrlKey: true }).defaultPrevented).toBe(false)
    expect(copyText).not.toHaveBeenCalled()
  })
})

describe('the details beside a plan', () => {
  it('are a stop of the Tab key for every operator, named after it', () => {
    show(planOf(joined()))
    const names = [...host.querySelectorAll<HTMLElement>('.plan-node')].map((node) => {
      press(node)
      const details = one('.plan-details')
      expect(details.tabIndex).toBe(0)
      expect(details.getAttribute('role')).toBe('group')
      return details.getAttribute('aria-label')
    })
    expect(names.slice(0, 3)).toEqual(['Details of Projection', 'Details of Hash Join', 'Details of Seq Scan'])
  })

  it('begin at the top for another operator, and stay where they are for the same one', () => {
    show(planOf(joined()))
    const [first, second] = host.querySelectorAll<HTMLElement>('.plan-node')
    one('.plan-details').scrollTop = 50
    press(first)
    expect(one('.plan-details').scrollTop).toBe(50)
    press(second)
    expect(one('.plan-details').scrollTop).toBe(0)
  })

  it('describe the operator by what is in them, not by their name', () => {
    show(planOf(joined()))
    const described = document.getElementById(one('.plan-node.is-selected').getAttribute('aria-describedby')!)!
    expect(described.textContent).toContain('Actual rows')
    expect(described.hasAttribute('aria-label')).toBe(false)
  })
})

describe('dragging a plan', () => {
  const drag = (from: Element, by: [number, number][]): void => {
    const held = { bubbles: true, cancelable: true, pointerId: 1, buttons: 1 }
    const at = (x: number, y: number): PointerEventInit => ({ ...held, clientX: 100 + x, clientY: 100 + y })
    act(() => void from.dispatchEvent(new PointerEvent('pointerdown', at(0, 0))))
    for (const [x, y] of by) act(() => void one('.plan-diagram').dispatchEvent(new PointerEvent('pointermove', at(x, y))))
  }
  const release = (): void =>
    act(() => void one('.plan-diagram').dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 })))
  beforeEach(() => {
    show(planOf(joined()))
    const diagram = one('.plan-diagram')
    Object.defineProperties(diagram, { clientWidth: { value: 300 }, clientHeight: { value: 200 } })
    diagram.setPointerCapture = vi.fn()
    diagram.scrollLeft = 80
    diagram.scrollTop = 40
  })

  it('moves it with the pointer, once that has gone some way', () => {
    const diagram = one('.plan-diagram')
    drag(one('.plan-canvas'), [[2, 1]])
    expect(diagram.scrollLeft).toBe(80)
    expect(diagram.setPointerCapture).not.toHaveBeenCalled()
    release()
    drag(one('.plan-canvas'), [[2, 1], [-30, 10]])
    expect([diagram.scrollLeft, diagram.scrollTop]).toEqual([110, 30])
    expect(diagram.setPointerCapture).toHaveBeenCalledWith(1)
    expect(diagram.classList.contains('is-panning')).toBe(true)
    release()
    expect(diagram.classList.contains('is-panning')).toBe(false)
  })

  it('does not begin on an operator', () => {
    drag(one('.plan-node-title'), [[-30, 10]])
    expect(one('.plan-diagram').scrollLeft).toBe(80)
  })
})

describe('moving through a plan with the keyboard', () => {
  const operator = (name: string, ...children: PlanNode[]): PlanNode => ({
    name,
    details: [],
    estimatedRows: null,
    rows: null,
    seconds: null,
    children
  })
  // 0 PROJECTION, 1 HASH_JOIN, 2 FILTER, 3 SCAN a, 4 SCAN b: the join's inputs one above the other.
  const root = operator('PROJECTION', operator('HASH_JOIN', operator('FILTER', operator('SEQ_SCAN')), operator('SEQ_SCAN')))
  const { nodes } = layoutPlan(root)

  it('goes right to the first input and left to what an operator feeds, as the lines run', () => {
    expect(planTarget(nodes, 0, 'ArrowRight')).toBe(1)
    expect(planTarget(nodes, 1, 'ArrowRight')).toBe(2)
    expect(planTarget(nodes, 3, 'ArrowRight')).toBe(-1)
    expect(planTarget(nodes, 4, 'ArrowLeft')).toBe(1)
    expect(planTarget(nodes, 0, 'ArrowLeft')).toBe(-1)
  })

  it('goes up and down in a column, to the nearest operator there', () => {
    expect(planTarget(nodes, 2, 'ArrowDown')).toBe(4)
    expect(planTarget(nodes, 4, 'ArrowUp')).toBe(2)
    expect(planTarget(nodes, 4, 'ArrowDown')).toBe(-1)
    expect(planTarget(nodes, 0, 'ArrowUp')).toBe(-1)
  })

  it('goes to the first and the last operator, and leaves the other keys alone', () => {
    expect(planTarget(nodes, 3, 'Home')).toBe(0)
    expect(planTarget(nodes, 0, 'End')).toBe(4)
    expect(planTarget(nodes, 0, 'Home')).toBe(-1)
    expect(planTarget(nodes, 0, 'Enter')).toBe(-1)
  })

  it('stops Tab once in a plan, at the chosen operator', () => {
    const html = renderToStaticMarkup(
      createElement(PlanView, { tabId, plans: [{ id: 1, number: 1, actual: false, sql: 'select 1', seconds: null, root }] })
    )
    const operators = tagsWith(html, 'plan-node').filter((tag) => tag.startsWith('<button'))
    expect(operators).toHaveLength(5)
    expect(operators.filter((tag) => tag.includes('tabindex="0"'))).toHaveLength(1)
    expect(operators[0]).toContain('tabindex="0"')
  })
})

describe('what a plan says of itself', () => {
  it('is headed with the number of its statement in the script, and not of the plan', () => {
    show({ ...planOf(joined()), id: 0, number: 2 }, { ...planOf(joined()), id: 1, number: 5 })
    expect([...host.querySelectorAll('.plan-head-title')].map((each) => each.textContent)).toEqual(['Query 2: actual plan', 'Query 5: actual plan'])
    expect([...host.querySelectorAll('.plan')].map((each) => each.getAttribute('aria-label'))).toEqual(['Query 2, actual plan', 'Query 5, actual plan'])
  })

  it('names the line of its statement, which goes there with a click and with Enter', () => {
    const place = { line: 12, column: 3 }
    const onPlace = vi.fn()
    const plans = [{ ...planOf(joined()), number: 7, place }]
    act(() => root.render(createElement(PlanView, { tabId, plans, onPlace })))
    expect(one('.plan-head-title').textContent).toBe('Query 7 (line 12): actual plan')
    const link = one('.plan-head-title [role="link"]')
    expect([link.textContent, link.tabIndex]).toEqual(['line 12', 0])
    press(link)
    act(() => void link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(onPlace.mock.calls).toEqual([[place], [place]])
    // While another run is under way the script is that one's, and the line is no more than told.
    act(() => root.render(createElement(PlanView, { tabId, plans, onPlace, earlier: true })))
    expect(one('.plan-head-title').textContent).toBe('Query 7 (line 12): actual plan')
    expect(one('.plan-head-title [role="link"]')).toBeNull()
  })

  it('shows no heading in the details with nothing under it', () => {
    show(planOf({ ...operator('SEQ_SCAN', 0.1), details: [{ key: 'Projections', value: '' }, { key: 'Filters', value: '(id = 5)' }] }))
    expect([...host.querySelectorAll('.plan-details dt')].map((each) => each.textContent)).toEqual(['Actual rows', 'Estimated rows', 'Time, all threads together', 'Filters'])
  })

  it('tells the time the query took from the time of an operator, which is of all threads', () => {
    show({ ...planOf(joined()), seconds: 0.196 })
    expect(one('.plan-head-title').textContent).toBe('Query 1: actual plan, 196 ms elapsed')
    const join = [...host.querySelectorAll<HTMLElement>('.plan-node')].find((each) => each.textContent!.startsWith('Hash Join'))!
    expect(join.getAttribute('aria-label')).toBe('Hash Join, 10 rows, 470 ms over all threads, input to Projection')
    expect(join.title).toContain('Time, all threads together: 470 ms')
    expect(one('.plan-slowest').title).toContain('all threads')
    press(join)
    expect(one('.plan-details').textContent).toContain('Time, all threads together470 ms (47% of the time in operators)')
  })

  it('says nothing of threads in an estimated plan', () => {
    show(planOf(operator('SEQ_SCAN', null)))
    expect(host.innerHTML).not.toMatch(/threads|elapsed/)
  })

  it('gives no count for an operator that DuckDB did not count, and says a real 0', () => {
    const uncounted = { ...operator('UPDATE', 0.1), rows: null, estimatedRows: null }
    show(planOf(operator('MERGE_INTO', 0.1, { ...operator('EMPTY_RESULT', 0.1), rows: 0 }, uncounted)))
    const said = [...host.querySelectorAll('.plan-node-rows')].map((each) => each.textContent)
    expect(said).toEqual(['10 rows · 100 ms', '0 rows · 100 ms', '100 ms'])
  })
})

describe('a plan of 500 operators', () => {
  it('draws only the two operators again when another is chosen, and none when it is zoomed', () => {
    show(planOf(joins(501)))
    const nodes = host.querySelectorAll<HTMLElement>('.plan-node')
    expect(nodes).toHaveLength(501)
    expect(nodes[2].getAttribute('aria-label')).toMatch(/input 1 of 2 to Hash Join$/)
    drawn.mockClear()
    press(nodes[300])
    expect(chosen()).toHaveLength(1)
    expect(drawn).toHaveBeenCalledTimes(2)
    drawn.mockClear()
    press(button('Zoom In'))
    expect(size()).toBe('110%')
    expect(drawn).not.toHaveBeenCalled()
  })
})
