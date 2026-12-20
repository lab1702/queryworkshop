import { memo, useId, useMemo, useState } from 'react'
import { formatSeconds, layoutPlan, operatorSeconds, operatorSubject, operatorTitle } from '../../../shared/plans'
import type { PlacedNode } from '../../../shared/plans'
import type { PlanNode, QueryPlan } from '../../../shared/protocol'

const NODE_WIDTH = 176
const NODE_HEIGHT = 60
const GAP_X = 48
const GAP_Y = 14
const MARGIN = 12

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
            <dt>Time</dt>
            <dd>
              {formatSeconds(node.seconds)}
              {part !== null ? ` (${Math.round(part * 100)}% of the time in operators)` : ''}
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

/** One plan: the operators as boxes, the result on the left, and what is known about the chosen one beside them. */
const Plan = memo(function Plan({ plan, number }: { plan: QueryPlan; number: number }) {
  const layout = useMemo(() => layoutPlan(plan.root), [plan.root])
  const total = useMemo(() => operatorSeconds(plan.root), [plan.root])
  const [selected, setSelected] = useState(0)
  const detailsId = useId()

  const left = (placed: PlacedNode): number => MARGIN + placed.column * (NODE_WIDTH + GAP_X)
  const top = (placed: PlacedNode): number => MARGIN + placed.row * (NODE_HEIGHT + GAP_Y)
  const width = MARGIN * 2 + layout.columns * NODE_WIDTH + (layout.columns - 1) * GAP_X
  const height = MARGIN * 2 + layout.rows * NODE_HEIGHT + (layout.rows - 1) * GAP_Y
  const chosen = layout.nodes[selected] ?? layout.nodes[0]
  /** "input 2 of 2 to Hash Join". */
  const feeds = (placed: PlacedNode): string => {
    if (placed.parent === null) return 'the result'
    const parent = layout.nodes[placed.parent].node
    const of = parent.children.length
    return `${of > 1 ? `input ${parent.children.indexOf(placed.node) + 1} of ${of}` : 'input'} to ${operatorTitle(parent.name)}`
  }

  return (
    <section className="plan" aria-label={`Query ${number}, ${plan.actual ? 'actual' : 'estimated'} plan`}>
      <header className="plan-head">
        <span className="plan-head-title">
          Query {number}: {plan.actual ? 'actual plan' : 'estimated plan'}
          {plan.seconds !== null ? `, ${formatSeconds(plan.seconds)}` : ''}
        </span>
        <span className="plan-head-sql" title={plan.sql}>
          {plan.sql.replace(/\s+/g, ' ')}
        </span>
      </header>
      <div className="plan-body">
        <div className="plan-diagram">
          <div className="plan-canvas" style={{ width, height }}>
            <svg className="plan-lines" width={width} height={height} aria-hidden="true">
              <defs>
                {/* The same size on every line, however thick. */}
                <marker
                  id={`plan-arrow-${number}`}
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
                const fromX = left(placed)
                const fromY = top(placed) + NODE_HEIGHT / 2
                const toX = left(parent) + NODE_WIDTH + 10
                const toY = top(parent) + NODE_HEIGHT / 2
                const bend = fromX - GAP_X / 2
                return (
                  <path
                    key={placed.id}
                    d={`M${fromX},${fromY} H${bend} V${toY} H${toX}`}
                    strokeWidth={lineWidth(placed.node)}
                    markerEnd={`url(#plan-arrow-${number})`}
                  />
                )
              })}
            </svg>
            {layout.nodes.map((placed) => {
              const { node } = placed
              const part = share(node, total)
              const rows = flow(node)
              const subject = operatorSubject(node)
              const label = [
                operatorTitle(node.name),
                subject,
                rows !== null ? `${node.rows === null ? 'about ' : ''}${rowsText(rows)}` : '',
                node.seconds !== null ? formatSeconds(node.seconds) : '',
                // The lines that show this are not there for a screen reader.
                feeds(placed)
              ]
                .filter((piece) => piece !== '')
                .join(', ')
              return (
                <button
                  key={placed.id}
                  className={'plan-node' + (placed.id === chosen.id ? ' is-selected' : '')}
                  style={{
                    left: left(placed),
                    top: top(placed),
                    width: NODE_WIDTH,
                    height: NODE_HEIGHT,
                    // The more of the time an operator took, the warmer it is.
                    ['--plan-heat' as string]: part === null ? 0 : Math.round(part * 100) / 100
                  }}
                  aria-label={label}
                  aria-pressed={placed.id === chosen.id}
                  aria-describedby={placed.id === chosen.id ? detailsId : undefined}
                  onClick={() => setSelected(placed.id)}
                  onFocus={() => setSelected(placed.id)}
                >
                  <span className="plan-node-title">{operatorTitle(node.name)}</span>
                  {part !== null && <span className="plan-node-share">{Math.round(part * 100)}%</span>}
                  <span className="plan-node-subject">{subject}</span>
                  <span className="plan-node-rows">
                    {rows === null ? '' : node.rows === null ? `~${rowsText(rows)}` : rowsText(rows)}
                    {node.seconds !== null ? ` · ${formatSeconds(node.seconds)}` : ''}
                  </span>
                </button>
              )
            })}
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
}

/** The Execution Plan tab: one diagram per statement that has a plan. */
export function PlanView({ plans, panel }: { plans: (QueryPlan & { id: number })[]; panel?: PanelProps }) {
  return (
    <div className="plans-body" data-testid="plans" {...panel}>
      {plans.map((plan, index) => (
        <Plan key={plan.id} plan={plan} number={index + 1} />
      ))}
    </div>
  )
}
