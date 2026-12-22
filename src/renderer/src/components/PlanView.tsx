import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  UIEvent as ReactUIEvent
} from 'react'
import { formatSeconds, layoutPlan, operatorSeconds, operatorSubject, operatorTitle, slowestOperator } from '../../../shared/plans'
import type { PlacedNode, PlanLayout } from '../../../shared/plans'
import type { PlanNode } from '../../../shared/protocol'
import type { NumberedPlan } from '../state/model'

const NODE_WIDTH = 176
const NODE_HEIGHT = 60
const GAP_X = 48
const GAP_Y = 14
const MARGIN = 12

/** The sizes the buttons go through. The wheel goes to any size between the first and the last. */
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]
const MIN_ZOOM = ZOOM_STEPS[0]
const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1]
/** Fit goes below what can be read, down to this: the colours still say where the time went. */
const MIN_FIT = 0.05
/** How far the wheel turns to double or halve the size. One notch of a mouse wheel is about 100. */
const WHEEL_DOUBLES = 300
/** How far the pointer moves with the button down before the plan goes with it. */
const PAN_THRESHOLD = 4

const rowsText = (rows: number): string => `${rows.toLocaleString('en-US')} ${rows === 1 ? 'row' : 'rows'}`

/** The rows an operator passes on: what it really produced, or failing that what was expected. */
const flow = (node: PlanNode): number | null => node.rows ?? node.estimatedRows

/** Thicker for more rows, as in SSMS; each step is ten times as many. */
function lineWidth(node: PlanNode): number {
  const rows = flow(node)
  return rows === null ? 1 : Math.min(9, 1 + Math.log10(rows + 1))
}

function share(node: PlanNode, total: number): number | null {
  return node.seconds !== null && total > 0 ? node.seconds / total : null
}

const percent = (part: number): string => `${Math.round(part * 100)}%`

const leftOf = (placed: PlacedNode): number => MARGIN + placed.column * (NODE_WIDTH + GAP_X)
const topOf = (placed: PlacedNode): number => MARGIN + placed.row * (NODE_HEIGHT + GAP_Y)

/** The next size after `zoom` for the + button, or before it for the − button. At the end of the range it stays. */
export function steppedZoom(zoom: number, step: 1 | -1): number {
  // A little to spare, for a size the wheel left just beside a step.
  const next = step === 1 ? ZOOM_STEPS.find((size) => size > zoom + 0.005) : ZOOM_STEPS.findLast((size) => size < zoom - 0.005)
  return next ?? zoom
}

/** The size after the wheel has turned by `delta` pixels, away from the user to come closer. */
export function wheeledZoom(zoom: number, delta: number): number {
  const turned = Math.max(-WHEEL_DOUBLES, Math.min(WHEEL_DOUBLES, delta))
  // From a size that Fit made smaller than the range, the wheel does not jump back into it by turning the other way.
  const next = Math.max(Math.min(MIN_ZOOM, zoom), Math.min(MAX_ZOOM, zoom * 2 ** (-turned / WHEEL_DOUBLES)))
  // As many notches back as there were forth give 1 again, and not something beside it that blurs the text.
  return Math.round(next * 10_000) / 10_000
}

/** The size at which all of a plan shows in a view, but never larger than it is drawn. */
export function fittedZoom(plan: { width: number; height: number }, view: { width: number; height: number }): number {
  const most = Math.min(view.width / plan.width, view.height / plan.height)
  // Rounded down, or the last fraction of a pixel would bring the scrollbars back.
  return Math.max(MIN_FIT, Math.min(1, Math.floor(most * 1000) / 1000))
}

/** How a plan was left. Only the pane that is showing is in the DOM, and a plan comes back to it as it was. */
interface KeptView {
  zoom: number
  left: number
  top: number
  selected: number
}

/** By the first operator of the plan, which stays the same object for as long as the plan is there. */
const keptViews = new WeakMap<PlanNode, KeptView>()

function viewOf(root: PlanNode): KeptView {
  let view = keptViews.get(root)
  if (!view) keptViews.set(root, (view = { zoom: 1, left: 0, top: 0, selected: 0 }))
  return view
}

/**
 * The operator a key moves to from operator `index`, as an index into `nodes`, or -1 when the key
 * does not move. Left goes to the operator it feeds and right to its first input, as the lines
 * run; up and down go to the nearest operator above or below in the same column.
 */
export function planTarget(nodes: PlacedNode[], index: number, key: string): number {
  const here = nodes[index]
  if (!here) return -1
  switch (key) {
    case 'ArrowLeft':
      return here.parent ?? -1
    case 'ArrowRight':
      // The first input is placed right after the operator it feeds.
      return nodes[index + 1]?.parent === index ? index + 1 : -1
    case 'ArrowUp':
    case 'ArrowDown': {
      let best = -1
      for (const other of nodes) {
        if (other.column !== here.column) continue
        const gap = key === 'ArrowDown' ? other.row - here.row : here.row - other.row
        if (gap > 0 && (best === -1 || gap < Math.abs(nodes[best].row - here.row))) best = other.id
      }
      return best
    }
    case 'Home':
      return index > 0 ? 0 : -1
    case 'End':
      return index < nodes.length - 1 ? nodes.length - 1 : -1
    default:
      return -1
  }
}

function Details({ id, node, total, actual }: { id: string; node: PlanNode; total: number; actual: boolean }) {
  const part = share(node, total)
  return (
    <div className="plan-details" data-testid="plan-details" id={id}>
      <div className="plan-details-title">{operatorTitle(node.name)}</div>
      <dl>
        {actual && node.rows !== null && (
          <>
            <dt>Actual rows</dt>
            <dd>{node.rows.toLocaleString('en-US')}</dd>
          </>
        )}
        {node.estimatedRows !== null && (
          <>
            <dt>Estimated rows</dt>
            <dd>{node.estimatedRows.toLocaleString('en-US')}</dd>
          </>
        )}
        {node.seconds !== null && (
          <>
            <dt>Time, all threads together</dt>
            <dd>
              {formatSeconds(node.seconds)}
              {part !== null ? ` (${percent(part)} of the time in operators)` : ''}
            </dd>
          </>
        )}
        {node.details.map((detail, index) => (
          <div className="plan-detail" key={index}>
            <dt>{detail.key}</dt>
            <dd>{detail.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/** The lines between the operators. Drawn once: nothing the user does changes them. */
const Lines = memo(function Lines({ layout, width, height, id }: {
  layout: PlanLayout
  width: number
  height: number
  /** The plan's, which no other in the pane has. */
  id: number
}) {
  return (
    <svg className="plan-lines" width={width} height={height} aria-hidden="true">
      <defs>
        {/* The same size on every line, however thick. */}
        <marker
          id={`plan-arrow-${id}`}
          viewBox="0 0 9 13"
          refX="0"
          refY="6.5"
          markerWidth="9"
          markerHeight="13"
          markerUnits="userSpaceOnUse"
          orient="auto"
        >
          <path d="M0,0 L9,6.5 L0,13 z" />
        </marker>
      </defs>
      {layout.nodes.map((placed) => {
        if (placed.parent === null) return null
        const parent = layout.nodes[placed.parent]
        // From the left edge of an input to the right edge of the operator it feeds.
        const fromX = leftOf(placed)
        const fromY = topOf(placed) + NODE_HEIGHT / 2
        const toX = leftOf(parent) + NODE_WIDTH + 10
        const toY = topOf(parent) + NODE_HEIGHT / 2
        const bend = fromX - GAP_X / 2
        return (
          <path
            key={placed.id}
            d={`M${fromX},${fromY} H${bend} V${toY} H${toX}`}
            style={{ ['--plan-line-width' as string]: `${lineWidth(placed.node)}px` }}
            markerEnd={`url(#plan-arrow-${id})`}
          />
        )
      })}
    </svg>
  )
})

interface OperatorProps {
  placed: PlacedNode
  /** Its share of the time, or null when the plan has no times. */
  part: number | null
  /** What it passes its rows to, as `feedsOf` says it. */
  feeds: string
  chosen: boolean
  detailsId: string
  onChoose(id: number): void
}

/** One operator's box. Memoised, so choosing another in a plan of hundreds draws two of them again and not all. */
const Operator = memo(function Operator({ placed, part, feeds, chosen, detailsId, onChoose }: OperatorProps) {
  const { node, id } = placed
  const rows = flow(node)
  const subject = operatorSubject(node)
  const label = [
    operatorTitle(node.name),
    subject,
    rows !== null ? `${node.rows === null ? 'about ' : ''}${rowsText(rows)}` : '',
    node.seconds !== null ? `${formatSeconds(node.seconds)} over all threads` : '',
    feeds
  ]
    .filter((piece) => piece !== '')
    .join(', ')
  return (
    <button
      className={'plan-node' + (chosen ? ' is-selected' : '')}
      style={{
        left: leftOf(placed),
        top: topOf(placed),
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        // The more of the time an operator took, the warmer it is.
        ['--plan-heat' as string]: part === null ? 0 : Math.round(part * 100) / 100
      }}
      aria-label={label}
      aria-pressed={chosen}
      aria-describedby={chosen ? detailsId : undefined}
      tabIndex={chosen ? 0 : -1}
      onClick={() => onChoose(id)}
      onFocus={() => onChoose(id)}
    >
      <span className="plan-node-title">{operatorTitle(node.name)}</span>
      {part !== null && <span className="plan-node-share">{percent(part)}</span>}
      <span className="plan-node-subject">{subject}</span>
      <span className="plan-node-rows" title={node.seconds !== null ? 'The time is added up over all threads' : undefined}>
        {rows === null ? '' : node.rows === null ? `~${rowsText(rows)}` : rowsText(rows)}
        {node.seconds !== null ? ` · ${formatSeconds(node.seconds)}` : ''}
      </span>
    </button>
  )
})

/**
 * What each operator passes its rows to, as "input 2 of 2 to Hash Join".
 * The lines that show it are not there for a screen reader.
 */
function feedsOf({ nodes }: PlanLayout): string[] {
  const placedInputs = new Map<number, number>()
  return nodes.map(({ parent }) => {
    if (parent === null) return 'the result'
    const { name, children } = nodes[parent].node
    // The inputs of an operator are placed in their order.
    const place = (placedInputs.get(parent) ?? 0) + 1
    placedInputs.set(parent, place)
    return `${children.length > 1 ? `input ${place} of ${children.length}` : 'input'} to ${operatorTitle(name)}`
  })
}

/** Whether the mouse is on the diagram but on no operator, nor on a scrollbar: where it takes hold of the plan. */
function onEmptyCanvas(event: ReactMouseEvent<HTMLDivElement>): boolean {
  const box = event.currentTarget
  const { left, top } = box.getBoundingClientRect()
  if (event.button !== 0 || (event.target as Element).closest('.plan-node')) return false
  return event.clientX - left < box.clientWidth && event.clientY - top < box.clientHeight
}

/** One plan: the operators as boxes, the result on the left, and what is known about the chosen one beside them. */
const Plan = memo(function Plan({ plan }: { plan: NumberedPlan }) {
  const { number } = plan
  const layout = useMemo(() => layoutPlan(plan.root), [plan.root])
  const total = useMemo(() => operatorSeconds(plan.root), [plan.root])
  const feeds = useMemo(() => feedsOf(layout), [layout])
  const slowest = useMemo(() => slowestOperator(layout.nodes), [layout])
  const kept = viewOf(plan.root)
  const [selected, setSelected] = useState(kept.selected)
  const [zoom, setZoom] = useState(kept.zoom)
  const [panning, setPanning] = useState(false)
  const detailsId = useId()
  const diagram = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLDivElement>(null)

  const width = MARGIN * 2 + layout.columns * NODE_WIDTH + (layout.columns - 1) * GAP_X
  const height = MARGIN * 2 + layout.rows * NODE_HEIGHT + (layout.rows - 1) * GAP_Y
  const chosen = layout.nodes[selected] ?? layout.nodes[0]

  const choose = useCallback(
    (id: number): void => {
      kept.selected = id
      setSelected(id)
    },
    [kept]
  )

  /** The size the plan is drawn at now. `kept.zoom` is ahead of it until what was asked for has been drawn. */
  const drawn = useRef(zoom)
  /** The point of the plan, in its own pixels, that is to be at `atX`, `atY` of the view once it is drawn anew. */
  const hold = useRef<{ x: number; y: number; atX: number; atY: number } | null>(null)
  /** Draws the plan at another size, with what is at `at` in the view staying there: its middle, unless said. */
  const zoomTo = useCallback(
    (next: number, at?: { x: number; y: number }): void => {
      const box = diagram.current
      if (!box || next === kept.zoom) return
      const { x: atX, y: atY } = at ?? { x: box.clientWidth / 2, y: box.clientHeight / 2 }
      hold.current = { x: (box.scrollLeft + atX) / drawn.current, y: (box.scrollTop + atY) / drawn.current, atX, atY }
      kept.zoom = next
      setZoom(next)
    },
    [kept]
  )
  // A plan that comes back is drawn at the size it was left at from the start, so it can be scrolled there at once.
  useLayoutEffect(() => {
    diagram.current!.scrollLeft = kept.left
    diagram.current!.scrollTop = kept.top
  }, [kept])
  useLayoutEffect(() => {
    drawn.current = zoom
    const held = hold.current
    if (!held) return
    hold.current = null
    diagram.current!.scrollLeft = held.x * zoom - held.atX
    diagram.current!.scrollTop = held.y * zoom - held.atY
  }, [zoom])

  // Not by React, whose wheel listeners are passive: they cannot keep the wheel from scrolling as well.
  useEffect(() => {
    const box = diagram.current!
    const onWheel = (event: WheelEvent): void => {
      // Pinching a touchpad comes as the wheel with Ctrl too, on every system.
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const { left, top } = box.getBoundingClientRect()
      const delta = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? event.deltaY : event.deltaY * 33
      zoomTo(wheeledZoom(kept.zoom, delta), { x: event.clientX - left, y: event.clientY - top })
    }
    box.addEventListener('wheel', onWheel, { passive: false })
    return () => box.removeEventListener('wheel', onWheel)
  }, [kept, zoomTo])

  const fit = (): void => {
    const box = diagram.current!
    // One of several plans is as high as it needs to be, up to a height of its own; a single plan fills the pane.
    const most = parseFloat(getComputedStyle(box).maxHeight)
    const view = { width: box.offsetWidth, height: Number.isNaN(most) ? box.offsetHeight : most }
    zoomTo(fittedZoom({ width, height }, view), { x: 0, y: 0 })
  }

  const nodeAt = (id: number): HTMLElement | undefined => canvas.current?.querySelectorAll<HTMLElement>('.plan-node')[id]
  /**
   * Puts the keyboard on an operator, and all of it in view. The browser's own scrolling to what gets focus
   * is content with a part of it.
   */
  const goTo = (id: number, where: 'nearest' | 'center'): void => {
    const node = nodeAt(id)
    node?.focus({ preventScroll: true })
    node?.scrollIntoView?.({ block: where, inline: where })
    choose(id)
  }
  // Tab stops once in a plan, at the chosen operator, and the arrow keys go between operators, so
  // a plan of many operators is not as many presses of Tab to get past.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const target = planTarget(layout.nodes, chosen.id, event.key)
    if (target === -1) return
    event.preventDefault()
    goTo(target, 'nearest')
  }

  /** Where the plan was taken hold of, until the button is let go. It moves only once the pointer has gone some way. */
  const pan = useRef<{ pointer: number; x: number; y: number; left: number; top: number; moving: boolean } | null>(null)
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    // A finger scrolls the plan by itself.
    if (event.pointerType === 'touch' || !onEmptyCanvas(event)) return
    const { scrollLeft: left, scrollTop: top } = event.currentTarget
    pan.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left, top, moving: false }
  }
  const endPan = (): void => {
    pan.current = null
    setPanning(false)
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const from = pan.current
    if (!from || from.pointer !== event.pointerId) return
    // Let go outside the diagram, before it had the pointer to itself.
    if ((event.buttons & 1) === 0) return endPan()
    const box = event.currentTarget
    const [x, y] = [event.clientX - from.x, event.clientY - from.y]
    if (!from.moving) {
      if (Math.hypot(x, y) < PAN_THRESHOLD) return
      from.moving = true
      box.setPointerCapture(event.pointerId)
      setPanning(true)
    }
    box.scrollLeft = from.left - x
    box.scrollTop = from.top - y
  }

  const smallest = steppedZoom(zoom, -1) === zoom
  const largest = steppedZoom(zoom, 1) === zoom
  return (
    <section className="plan" aria-label={`Query ${number}, ${plan.actual ? 'actual' : 'estimated'} plan`}>
      <header className="plan-head">
        <span className="plan-head-title">
          Query {number}: {plan.actual ? 'actual plan' : 'estimated plan'}
          {plan.seconds !== null ? `, ${formatSeconds(plan.seconds)} elapsed` : ''}
        </span>
        <span className="plan-head-sql" title={plan.sql}>
          {plan.sql.replace(/\s+/g, ' ')}
        </span>
        {slowest && (
          <button className="plan-slowest" title="Go to the operator that took the most time, added up over all threads" onClick={() => goTo(slowest.id, 'center')}>
            Slowest: {operatorTitle(slowest.node.name)} {percent(share(slowest.node, total) ?? 0)}
          </button>
        )}
        <span className="plan-zoom" role="group" aria-label="Zoom">
          {/* Not disabled at the end of the range, which would take the keyboard from the button that got there. */}
          <button
            title="Zoom Out"
            aria-label="Zoom Out"
            aria-disabled={smallest}
            onClick={() => zoomTo(steppedZoom(kept.zoom, -1))}
          >
            −
          </button>
          <button
            className="plan-zoom-level"
            title="Zoom to 100%"
            aria-label={`${percent(zoom)}, zoom to 100%`}
            onClick={() => zoomTo(1)}
          >
            {percent(zoom)}
          </button>
          <button title="Zoom In" aria-label="Zoom In" aria-disabled={largest} onClick={() => zoomTo(steppedZoom(kept.zoom, 1))}>
            +
          </button>
          <button title="Show the whole plan" onClick={fit}>
            Fit
          </button>
        </span>
      </header>
      <div className="plan-body">
        <div
          className={'plan-diagram' + (panning ? ' is-panning' : '')}
          ref={diagram}
          onScroll={(event) => {
            kept.left = event.currentTarget.scrollLeft
            kept.top = event.currentTarget.scrollTop
          }}
          onMouseDown={(event) => {
            if (!onEmptyCanvas(event)) return
            // The keyboard goes to the plan, as it does to a grid, and not to nothing at all.
            event.preventDefault()
            nodeAt(chosen.id)?.focus({ preventScroll: true })
          }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPan}
          onPointerCancel={endPan}
        >
          {/* As large as the plan is drawn, which the scrollbars go by: a transform changes no layout. */}
          <div className="plan-sizer" style={{ width: width * zoom, height: height * zoom }}>
            <div
              className="plan-canvas"
              style={{ width, height, transform: zoom === 1 ? undefined : `scale(${zoom})`, ['--plan-zoom' as string]: zoom }}
              ref={canvas}
              onKeyDown={onKeyDown}
            >
              <Lines layout={layout} width={width} height={height} id={plan.id} />
              {layout.nodes.map((placed) => (
                <Operator
                  key={placed.id}
                  placed={placed}
                  part={share(placed.node, total)}
                  feeds={feeds[placed.id]}
                  chosen={placed.id === chosen.id}
                  detailsId={detailsId}
                  onChoose={choose}
                />
              ))}
            </div>
          </div>
        </div>
        <Details id={detailsId} node={chosen.node} total={total} actual={plan.actual} />
      </div>
    </section>
  )
})

/** What makes the plans the panel of the tab that shows them. */
interface PanelProps {
  role: string
  id: string
  'aria-labelledby': string
  onScroll(event: ReactUIEvent<HTMLDivElement>): void
}

/** The Execution Plan tab: one diagram per statement that has a plan. */
export function PlanView({ plans, panel }: { plans: NumberedPlan[]; panel?: PanelProps }) {
  return (
    <div className="plans-body" data-testid="plans" {...panel}>
      {plans.map((plan) => (
        <Plan key={plan.id} plan={plan} />
      ))}
    </div>
  )
}
