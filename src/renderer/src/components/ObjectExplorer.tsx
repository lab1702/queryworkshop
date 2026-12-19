import { useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type { CatalogDatabase, CatalogObject } from '../../../shared/protocol'
import type { EngineInfo } from '../state'

interface Props {
  engine: EngineInfo
  catalog: CatalogDatabase[]
  onRefresh(): void
}

interface NodeProps {
  id: string
  depth: number
  icon: string
  label: string
  detail?: string
  /** Ids of the nodes the user has flipped away from their default state. */
  toggled: Set<string>
  /** Nodes start open unless this is set. */
  startsClosed?: boolean
  onToggle(id: string): void
  children?: ReactNode
}

/** Node ids are JSON arrays, so names containing any separator cannot collide. */
const nodeId = (...parts: string[]): string => JSON.stringify(parts)

function focusSibling(row: HTMLElement, step: 1 | -1): void {
  const rows = Array.from(row.closest('[role="tree"]')?.querySelectorAll<HTMLElement>('.tree-row') ?? [])
  rows[rows.indexOf(row) + step]?.focus()
}

function TreeNode({ id, depth, icon, label, detail, toggled, startsClosed, onToggle, children }: NodeProps) {
  const expandable = children !== undefined
  const open = expandable && toggled.has(id) === Boolean(startsClosed)

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    switch (event.key) {
      case 'ArrowDown':
        focusSibling(event.currentTarget, 1)
        break
      case 'ArrowUp':
        focusSibling(event.currentTarget, -1)
        break
      case 'ArrowRight':
        if (expandable && !open) onToggle(id)
        break
      case 'ArrowLeft':
        if (open) onToggle(id)
        break
      case 'Enter':
      case ' ':
        if (expandable) onToggle(id)
        break
      default:
        return
    }
    event.preventDefault()
  }

  return (
    <>
      <div
        className="tree-row"
        role="treeitem"
        tabIndex={0}
        aria-level={depth + 1}
        aria-expanded={expandable ? open : undefined}
        style={{ paddingLeft: 6 + depth * 16 }}
        onClick={expandable ? () => onToggle(id) : undefined}
        onKeyDown={onKeyDown}
      >
        <span className="tree-caret">{expandable ? (open ? '▾' : '▸') : ''}</span>
        <span className={`tree-icon icon-${icon}`} aria-hidden="true" />
        <span className="tree-label">{label}</span>
        {detail && <span className="tree-detail">{detail}</span>}
      </div>
      {open && children}
    </>
  )
}

/** The SSMS-style tree on the left: connection, databases, tables and views, columns. */
export function ObjectExplorer({ engine, catalog, onRefresh }: Props) {
  const [toggled, setToggled] = useState<Set<string>>(new Set())
  const toggle = (id: string): void =>
    setToggled((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })

  const common = { toggled, onToggle: toggle }
  const connectionLabel =
    engine.state === 'connecting'
      ? 'Connecting…'
      : `${engine.database === ':memory:' ? '(in-memory)' : engine.database}${engine.version ? ` (DuckDB ${engine.version})` : ''}`

  const objectNodes = (database: string, objects: CatalogObject[], depth: number): ReactNode =>
    objects.map((object) => {
      const id = nodeId('object', database, object.kind, object.schema, object.name)
      return (
        <TreeNode
          key={id}
          id={id}
          depth={depth}
          icon={object.kind}
          label={`${object.schema}.${object.name}`}
          startsClosed
          {...common}
        >
          {object.columns.map((column) => (
            <TreeNode
              key={column.name}
              id={nodeId('column', id, column.name)}
              depth={depth + 1}
              icon="column"
              label={column.name}
              detail={`${column.type}, ${column.nullable ? 'null' : 'not null'}`}
              {...common}
            />
          ))}
        </TreeNode>
      )
    })

  return (
    <div className="explorer">
      <div className="explorer-title">
        <span>Object Explorer</span>
        <button className="icon-button" title="Refresh" aria-label="Refresh Object Explorer" onClick={onRefresh}>
          ⟳
        </button>
      </div>
      <div className="explorer-tree" role="tree" aria-label="Object Explorer">
        <TreeNode id={nodeId('connection')} depth={0} icon="server" label={connectionLabel} {...common}>
          {catalog.map((database) => {
            const tables = database.objects.filter((object) => object.kind === 'table')
            const views = database.objects.filter((object) => object.kind === 'view')
            return (
              <TreeNode
                key={database.name}
                id={nodeId('database', database.name)}
                depth={1}
                icon="database"
                label={database.name}
                {...common}
              >
                <TreeNode id={nodeId('folder', database.name, 'tables')} depth={2} icon="folder" label="Tables" {...common}>
                  {objectNodes(database.name, tables, 3)}
                </TreeNode>
                <TreeNode id={nodeId('folder', database.name, 'views')} depth={2} icon="folder" label="Views" {...common}>
                  {objectNodes(database.name, views, 3)}
                </TreeNode>
              </TreeNode>
            )
          })}
        </TreeNode>
      </div>
    </div>
  )
}
