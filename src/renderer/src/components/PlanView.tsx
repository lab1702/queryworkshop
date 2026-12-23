import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  UIEvent as ReactUIEvent
} from 'react'
import { formatSeconds, layoutPlan, operatorSeconds, operatorSubject, operatorTitle, slowestOperator } from '../../../shared/plans'
import type { PlacedNode, PlanLayout } from '../../../shared/plans'
import { operatorAsText, operatorFacts, operatorTip, planAsText } from '../../../shared/planText'
import type { PlanNode, ScriptPlace } from '../../../shared/protocol'
import { asksForMenu, keyHint, letterOf } from '../keys'
import { habitsOf, viewOf } from '../planViews'
import type { KeptView, PlanHabits } from '../planViews'
import type { NumberedPlan } from '../state/model'
import { ContextMenu } from './ContextMenu'
import type { MenuItem, MenuState } from './ContextMenu'
import { textIsSelected } from './ObjectExplorer'
import { PlaceLink } from './PlaceLink'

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
/** A plan that is made to fit as it opens is no smaller than this, at which its text can still be made out: it is not asked for each time. */
const MIN_OPENING_FIT = 0.5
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
  const title = operatorTitle(node)
  const panel = useRef<HTMLDivElement>(null)
  // Those of another operator begin with its name and its rows, however far these were scrolled.
  useLayoutEffect(() => {
    panel.current!.scrollTop = 0
  }, [node])
  return (
    // In the Tab order also where all of it fits, so that Tab goes the same way from every operator.
    <div className="plan-details" ref={panel} data-testid="plan-details" role="group" aria-label={`Details of ${title}`} tabIndex={0}>
      <div className="plan-details-title">{title}</div>
      {/* What describes the operator is the list and not the panel, whose name would be read in place of what is in it. */}
      <dl id={id}>
        {operatorFacts(node, total, actual).map((fact, index) => (
          <div className="plan-detail" key={index}>
            <dt>{fact.key}</dt>
            <dd>{fact.value}</dd>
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
  /** The time of all operators of the plan together. */
  total: number
  actual: boolean
  /** Its share of the time, or null when the plan has no times. */
  part: number | null
  /** What it passes its rows to, as `feedsOf` says it. */
  feeds: string
  chosen: boolean
  detailsId: string
  onChoose(id: number): void
}

/** One operator's box. Memoised, so choosing another in a plan of hundreds draws two of them again and not all. */
const Operator = memo(function Operator({ placed, total, actual, part, feeds, chosen, detailsId, onChoose }: OperatorProps) {
  const { node, id } = placed
  const rows = flow(node)
  const subject = operatorSubject(node)
  const figures = [
    rows === null ? '' : node.rows === null ? `~${rowsText(rows)}` : rowsText(rows),
    node.seconds === null ? '' : formatSeconds(node.seconds)
  ]
  const label = [
    operatorTitle(node),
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
      // All of it, as a plan that is made to fit may be too small to read, and the box cuts long names short.
      title={operatorTip(node, total, actual)}
      aria-label={label}
      aria-pressed={chosen}
      aria-describedby={chosen ? detailsId : undefined}
      tabIndex={chosen ? 0 : -1}
      onClick={() => onChoose(id)}
      onFocus={() => onChoose(id)}
    >
      <span className="plan-node-title">{operatorTitle(node)}</span>
      {part !== null && <span className="plan-node-share">{percent(part)}</span>}
      <span className="plan-node-subject">{subject}</span>
      <span className="plan-node-rows">{figures.filter((figure) => figure !== '').join(' · ')}</span>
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
    const { node } = nodes[parent]
    const { children } = node
    // The inputs of an operator are placed in their order.
    const place = (placedInputs.get(parent) ?? 0) + 1
    placedInputs.set(parent, place)
    return `${children.length > 1 ? `input ${place} of ${children.length}` : 'input'} to ${operatorTitle(node)}`
  })
}

/** Whether the mouse is on the diagram but on no operator, nor on a scrollbar: where it takes hold of the plan. */
function onEmptyCanvas(event: ReactMouseEvent<HTMLDivElement>): boolean {
  const box = event.currentTarget
  const { left, top } = box.getBoundingClientRect()
  if (event.button !== 0 || (event.target as Element).closest('.plan-node')) return false
  return event.clientX - left < box.clientWidth && event.clientY - top < box.clientHeight
}

interface PlanProps {
  plan: NumberedPlan
  kept: KeptView
  habits: PlanHabits
  onMenu(menu: MenuState, plan: NumberedPlan): void
  /** Goes to the statement in the script. Not there while a run is under way that brings other plans: the script is by then that one's. */
  onPlace?(place: ScriptPlace): void
}

/** One plan: the operators as boxes, the result on the left, and what is known about the chosen one beside them. */
const Plan = memo(function Plan({ plan, kept, habits, onMenu, onPlace }: PlanProps) {
  const { number, place } = plan
  const layout = useMemo(() => layoutPlan(plan.root), [plan.root])
  const total = useMemo(() => operatorSeconds(plan.root), [plan.root])
  const feeds = useMemo(() => feedsOf(layout), [layout])
  const slowest = useMemo(() => slowestOperator(layout.nodes), [layout])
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
  /** The size at which all of the plan shows, or null while the pane has no size to go by. */
  const fitted = (): number | null => {
    const box = diagram.current!
    // One of several plans is as high as it needs to be, up to a height of its own; a single plan fills the pane.
    const most = parseFloat(getComputedStyle(box).maxHeight)
    const view = { width: box.offsetWidth, height: Number.isNaN(most) ? box.offsetHeight : most }
    return view.width > 0 && view.height > 0 ? fittedZoom({ width, height }, view) : null
  }
  // Before it is first seen, so that it is not seen at another size.
  useLayoutEffect(() => {
    if (!kept.fits) return
    const size = fitted()
    if (size === null) return
    kept.fits = false
    const next = Math.max(MIN_OPENING_FIT, size)
    if (next === kept.zoom) return
    hold.current = { x: kept.left / kept.zoom, y: kept.top / kept.zoom, atX: 0, atY: 0 }
    kept.zoom = next
    setZoom(next)
    // Once, as the plan is first drawn.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [kept])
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

  /** As `zoomTo`, for a size the user has chosen, which the next plans of the window have too. */
  const zoomByHand = useCallback(
    (next: number, at?: { x: number; y: number }): void => {
      habits.zoom = next
      zoomTo(next, at)
    },
    [habits, zoomTo]
  )

  // Not by React, whose wheel listeners are passive: they cannot keep the wheel from scrolling as well.
  useEffect(() => {
    const box = diagram.current!
    const onWheel = (event: WheelEvent): void => {
      // Pinching a touchpad comes as the wheel with Ctrl too, on every system.
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const { left, top } = box.getBoundingClientRect()
      const delta = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? event.deltaY : event.deltaY * 33
      zoomByHand(wheeledZoom(kept.zoom, delta), { x: event.clientX - left, y: event.clientY - top })
    }
    box.addEventListener('wheel', onWheel, { passive: false })
    return () => box.removeEventListener('wheel', onWheel)
  }, [kept, zoomByHand])

  const fit = (): void => {
    habits.zoom = 'fit'
    const size = fitted()
    if (size !== null) zoomTo(size, { x: 0, y: 0 })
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
  const eol = window.queryWorkshop?.platform === 'win32' ? '\r\n' : '\n'
  const copyOperator = (node: PlanNode): void =>
    window.queryWorkshop.copyText(operatorAsText(node, plan.root, plan.actual, eol))
  /** What the right-click menu has, for an operator and for the text selected in the panel beside the plan. */
  const menuItems = (node: PlanNode, selected = ''): MenuItem[] => [
    ...(selected === '' ? [] : [{ label: 'Copy', shortcut: keyHint('Mod+C'), run: () => window.queryWorkshop.copyText(selected) }]),
    { label: 'Copy Operator Details', ...(selected === '' ? { shortcut: keyHint('Mod+C') } : {}), run: () => copyOperator(node) },
    { label: 'Copy Plan as Text', run: () => window.queryWorkshop.copyText(planAsText(plan, eol)) }
  ]
  const onContextMenu = (event: ReactMouseEvent<HTMLElement>): void => {
    event.preventDefault()
    const on = event.target as Element
    const box = on.closest<HTMLElement>('.plan-node')
    const placed = box ? layout.nodes[[...canvas.current!.querySelectorAll('.plan-node')].indexOf(box)] : chosen
    if (box) {
      choose(placed.id)
      box.focus({ preventScroll: true })
    }
    const text = on.closest('.plan-details') && textIsSelected() ? window.getSelection()!.toString() : ''
    onMenu({ x: event.clientX, y: event.clientY, items: menuItems(placed.node, text) }, plan)
  }
  // Tab stops once in a plan, at the chosen operator, and the arrow keys go between operators, so
  // a plan of many operators is not as many presses of Tab to get past.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (asksForMenu(event)) {
      event.preventDefault()
      const box = (event.target as Element).getBoundingClientRect()
      onMenu({ x: box.left, y: box.bottom, items: menuItems(chosen.node) }, plan)
      return
    }
    const target = planTarget(layout.nodes, chosen.id, event.key)
    if (target === -1) return
    event.preventDefault()
    goTo(target, 'nearest')
  }
  /** Copies the details of the chosen operator, from the diagram and from the panel alike. Text that is selected is copied as text. */
  const copyChosen = (event: { preventDefault(): void }): void => {
    if (textIsSelected()) return
    event.preventDefault()
    copyOperator(chosen.node)
  }
  const onCopyKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const mod = event.ctrlKey || event.metaKey
    if (mod && !event.altKey && !event.shiftKey && letterOf(event.nativeEvent) === 'c') copyChosen(event)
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
    <section
      className="plan"
      aria-label={`Query ${number}, ${plan.actual ? 'actual' : 'estimated'} plan`}
      onContextMenu={onContextMenu}
    >
      <header className="plan-head">
        <span className="plan-head-title">
          Query {number}
          {place && (
            <>
              {' ('}
              {onPlace ? <PlaceLink text={`line ${place.line}`} onGo={() => onPlace(place)} /> : `line ${place.line}`})
            </>
          )}
          : {plan.actual ? 'actual plan' : 'estimated plan'}
          {plan.seconds !== null ? `, ${formatSeconds(plan.seconds)} elapsed` : ''}
        </span>
        <span className="plan-head-sql" title={plan.sql}>
          {plan.sql.replace(/\s+/g, ' ')}
        </span>
        {slowest && (
          <button className="plan-slowest" title="Go to the operator that took the most time, added up over all threads" onClick={() => goTo(slowest.id, 'center')}>
            Slowest: {operatorTitle(slowest.node)} {percent(share(slowest.node, total) ?? 0)}
          </button>
        )}
        <span className="plan-zoom" role="group" aria-label="Zoom">
          {/* Not disabled at the end of the range, which would take the keyboard from the button that got there. */}
          <button
            title="Zoom Out"
            aria-label="Zoom Out"
            aria-disabled={smallest}
            onClick={() => zoomByHand(steppedZoom(kept.zoom, -1))}
          >
            −
          </button>
          <button
            className="plan-zoom-level"
            title="Zoom to 100%"
            aria-label={`${percent(zoom)}, zoom to 100%`}
            onClick={() => zoomByHand(1)}
          >
            {percent(zoom)}
          </button>
          <button title="Zoom In" aria-label="Zoom In" aria-disabled={largest} onClick={() => zoomByHand(steppedZoom(kept.zoom, 1))}>
            +
          </button>
          <button title="Show the whole plan, and the next ones of this query window" onClick={fit}>
            Fit
          </button>
        </span>
      </header>
      {/* Edit > Copy arrives here rather than as a key press. */}
      <div className="plan-body" onKeyDown={onCopyKey} onCopy={copyChosen}>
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
                  total={total}
                  actual={plan.actual}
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

interface Props {
  /** The query window the plans are of. */
  tabId: string
  plans: NumberedPlan[]
  /** Whether they are those of the run before, while another is under way that may bring new ones. */
  earlier?: boolean
  panel?: PanelProps
  /** The line of a plan's statement was chosen, to go to it in the script. */
  onPlace?(place: ScriptPlace): void
}

/** How the plans were left that others take the place of. */
interface LeftView {
  /** Those others. */
  plans: NumberedPlan[]
  /** The number of the query whose plan had the keyboard, on an operator, in the details or by its menu, and is not among them. */
  held?: number
  /** What was at the top: the number of the query, how much of its plan was above, and how far all was scrolled. */
  top?: { number: number; above: number; scrolled: number }
}

/** How the plans in `body` are left, as far as `others` go on from it. */
function leftView(body: HTMLElement | null, before: NumberedPlan[], menuOf: NumberedPlan | undefined, others: NumberedPlan[]): LeftView {
  if (!body) return { plans: others }
  const sections = [...body.children]
  const active = document.activeElement
  const held = menuOf && active?.closest('.context-menu') ? menuOf : active?.closest('.plan-node, .plan-details') && before[sections.indexOf(active.closest('.plan')!)]
  const { top } = body.getBoundingClientRect()
  const tops = sections.map((section) => section.getBoundingClientRect().top)
  // Half a pixel to spare, as places on a zoomed page are not whole ones.
  const index = tops.findLastIndex((each) => each <= top + 0.5)
  return {
    plans: others,
    ...(held && !others.includes(held) ? { held: held.number } : {}),
    ...(before[index] ? { top: { number: before[index].number, above: top - tops[index], scrolled: body.scrollTop } } : {})
  }
}

/** Whether `inner` is all within what shows of `outer`, or with `part`, whether anything of it is. */
function within(outer: Element, inner: Element, part = false): boolean {
  const view = outer.getBoundingClientRect()
  const { left, right, top, bottom } = inner.getBoundingClientRect()
  if (part) return top < view.bottom && bottom > view.top
  return left >= view.left && right <= view.right && top >= view.top && bottom <= view.bottom
}

/**
 * Scrolls plans that took the place of others to where those were, and gives them the keyboard if those had it. It goes
 * to the plan of the same query, or where the user had scrolled that out of view, to one that is in view: never to an
 * operator that cannot be seen, and never by scrolling to another query.
 */
function takeOver(body: HTMLElement, { plans, held, top }: LeftView): void {
  const sectionOf = (number: number): Element | undefined => body.children[plans.findIndex((plan) => plan.number === number)]
  const atTop = top && sectionOf(top.number)
  if (top) body.scrollTop = atTop ? body.scrollTop + atTop.getBoundingClientRect().top - body.getBoundingClientRect().top + top.above : top.scrolled
  const active = document.activeElement
  if (held === undefined || (active && active !== document.body && !body.contains(active))) return
  const chosenIn = (section: Element | undefined): HTMLElement | null | undefined => section?.querySelector<HTMLElement>('.plan-node[tabindex="0"]')
  let section = sectionOf(held) ?? body.children[0]
  if (section && !within(body, section, true)) {
    const seen = [...body.children].find((each) => {
      const node = chosenIn(each)
      return node && within(body, node) && within(node.closest('.plan-diagram')!, node)
    })
    section = seen ?? atTop ?? section
  }
  const node = chosenIn(section)
  node?.focus({ preventScroll: true })
  node?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
}

/** The Execution Plan tab: one diagram per statement that has a plan. */
export function PlanView({ tabId, plans, earlier = false, panel, onPlace }: Props) {
  const habits = habitsOf(tabId)
  const [opened, setOpened] = useState<{ menu: MenuState; plan: NumberedPlan } | null>(null)
  const openMenu = useCallback((menu: MenuState, plan: NumberedPlan) => setOpened({ menu, plan }), [setOpened])
  // The menu goes with its plan, which it would otherwise copy while another is shown.
  const menu = opened && plans.includes(opened.plan) ? opened.menu : null
  const body = useRef<HTMLDivElement>(null)
  // Asked as the render begins that brings other plans, before those that were there have gone.
  const left = useRef<LeftView>({ plans })
  if (left.current.plans !== plans) left.current = leftView(body.current, left.current.plans, opened?.plan, plans)
  const [settled, setSettled] = useState(plans)
  useLayoutEffect(() => {
    setSettled(plans)
    setOpened((now) => (now && plans.includes(now.plan) ? now : null))
    takeOver(body.current!, left.current)
  }, [plans])
  // Again once a plan that is made to fit as it opens has its size, and with it those below it their place.
  useLayoutEffect(() => takeOver(body.current!, left.current), [settled])
  return (
    <>
      <div className={'plans-body' + (earlier ? ' is-earlier' : '')} data-testid="plans" aria-busy={earlier} ref={body} {...panel}>
        {plans.map((plan) => {
          const kept = viewOf(plan, habits)
          return <Plan key={kept.key} plan={plan} kept={kept} habits={habits} onMenu={openMenu} onPlace={earlier ? undefined : onPlace} />
        })}
      </div>
      {earlier && <div className="plans-earlier">Executing query… This is the plan from before.</div>}
      {menu && <ContextMenu menu={menu} onClose={() => setOpened(null)} />}
    </>
  )
}
