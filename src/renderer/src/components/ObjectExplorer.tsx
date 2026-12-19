import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import type { CatalogDatabase, CatalogObject, ScriptAction } from '../../../shared/protocol'
import type { EngineInfo, UnavailableDatabase } from '../state'

export interface DatabaseActions {
  open(mode: 'open' | 'readOnly' | 'create'): void
  detach(name: string): void
  setReadOnly(name: string, readOnly: boolean): void
  newQuery(database: string): void
  /** Writes a script for a table or view into a new query window. */
  script(action: ScriptAction, database: string, object: CatalogObject): void
  /** Tries again to open a database file that could not be opened. */
  retry(database: UnavailableDatabase): void
  /** Stops trying to open it on each launch. */
  forget(database: UnavailableDatabase): void
  refresh(): void
}

interface Props {
  engine: EngineInfo
  catalog: CatalogDatabase[]
  unavailable: UnavailableDatabase[]
  actions: DatabaseActions
}

type MenuItem = { label: string; run(): void } | 'separator'

interface MenuState {
  x: number
  y: number
  items: MenuItem[]
}

interface NodeProps {
  id: string
  depth: number
  icon: string
  label: string
  detail?: string
  title?: string
  /** Ids of the nodes the user has flipped away from their default state. */
  toggled: Set<string>
  /** Nodes start open unless this is set. */
  startsClosed?: boolean
  onToggle(id: string): void
  /** Items for the node's right-click menu. */
  menu?: () => MenuItem[]
  onMenu(menu: MenuState): void
  children?: ReactNode
}

/** Node ids are JSON arrays, so names containing any separator cannot collide. */
const nodeId = (...parts: string[]): string => JSON.stringify(parts)

function focusSibling(row: HTMLElement, step: 1 | -1): void {
  const rows = Array.from(row.closest('[role="tree"]')?.querySelectorAll<HTMLElement>('.tree-row') ?? [])
  rows[rows.indexOf(row) + step]?.focus()
}

function TreeNode(props: NodeProps) {
  const { id, depth, icon, label, detail, title, toggled, startsClosed, onToggle, menu, onMenu, children } = props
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

  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (!menu) return
    event.preventDefault()
    event.currentTarget.focus()
    // Opened from the keyboard, the event has no pointer position: use the row's.
    const fromKeyboard = event.clientX === 0 && event.clientY === 0
    const box = event.currentTarget.getBoundingClientRect()
    onMenu({
      x: fromKeyboard ? box.left + 24 : event.clientX,
      y: fromKeyboard ? box.bottom : event.clientY,
      items: menu()
    })
  }

  return (
    <>
      <div
        className="tree-row"
        role="treeitem"
        tabIndex={0}
        title={title}
        aria-level={depth + 1}
        aria-expanded={expandable ? open : undefined}
        aria-haspopup={menu ? 'menu' : undefined}
        style={{ paddingLeft: 6 + depth * 16 }}
        onClick={expandable ? () => onToggle(id) : undefined}
        onKeyDown={onKeyDown}
        onContextMenu={onContextMenu}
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

/** A right-click menu. Closes on a choice, Escape, a click elsewhere, or when the window loses focus. */
function ContextMenu({ menu, onClose }: { menu: MenuState; onClose(): void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: menu.x, top: menu.y })
  const returnFocus = useRef<Element | null>(null)

  useLayoutEffect(() => {
    const element = ref.current!
    returnFocus.current = document.activeElement
    // Keep the whole menu inside the window.
    setPosition({
      left: Math.max(0, Math.min(menu.x, window.innerWidth - element.offsetWidth - 4)),
      top: Math.max(0, Math.min(menu.y, window.innerHeight - element.offsetHeight - 4))
    })
    element.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
  }, [menu])

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (!ref.current?.contains(event.target as Node)) onClose()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('blur', onClose)
    window.addEventListener('resize', onClose)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('blur', onClose)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])

  const close = (): void => {
    onClose()
    if (returnFocus.current instanceof HTMLElement) returnFocus.current.focus()
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])
    const index = items.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'Escape' || event.key === 'Tab') close()
    else if (event.key === 'ArrowDown') items[(index + 1) % items.length]?.focus()
    else if (event.key === 'ArrowUp') items[(index - 1 + items.length) % items.length]?.focus()
    else if (event.key === 'Home') items[0]?.focus()
    else if (event.key === 'End') items.at(-1)?.focus()
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <div className="context-menu" role="menu" ref={ref} style={position} onKeyDown={onKeyDown}>
      {menu.items.map((item, index) =>
        item === 'separator' ? (
          <div className="context-menu-separator" role="separator" key={index} />
        ) : (
          <button
            className="context-menu-item"
            role="menuitem"
            key={index}
            onClick={() => {
              close()
              item.run()
            }}
          >
            {item.label}
          </button>
        )
      )}
    </div>
  )
}

/** The SSMS-style tree on the left: connection, databases, tables and views, columns. */
export function ObjectExplorer({ engine, catalog, unavailable, actions }: Props) {
  const [toggled, setToggled] = useState<Set<string>>(new Set())
  const [menu, setMenu] = useState<MenuState | null>(null)
  const toggle = (id: string): void =>
    setToggled((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })

  const common = { toggled, onToggle: toggle, onMenu: setMenu }
  const connectionLabel =
    engine.state === 'connecting' ? 'Connecting…' : `Local${engine.version ? ` (DuckDB ${engine.version})` : ''}`

  const openItems: MenuItem[] = [
    { label: 'Open Database…', run: () => actions.open('open') },
    { label: 'Open Database Read-Only…', run: () => actions.open('readOnly') },
    { label: 'New Database…', run: () => actions.open('create') }
  ]
  const connectionMenu = (): MenuItem[] => [...openItems, 'separator', { label: 'Refresh', run: actions.refresh }]
  const databaseMenu = (database: CatalogDatabase): MenuItem[] => {
    const items: MenuItem[] = [{ label: 'New Query', run: () => actions.newQuery(database.name) }]
    // Only an attached file can be released or reopened; the session's own database stays.
    if (database.path !== null && database.name !== engine.database) {
      items.push(
        'separator',
        database.readOnly
          ? { label: 'Reopen Read-Write', run: () => actions.setReadOnly(database.name, false) }
          : { label: 'Reopen Read-Only', run: () => actions.setReadOnly(database.name, true) },
        { label: 'Detach (Release File)', run: () => actions.detach(database.name) }
      )
    }
    return items
  }

  const objectMenu = (database: string, object: CatalogObject): MenuItem[] => {
    const item = (label: string, action: ScriptAction): MenuItem => ({
      label,
      run: () => actions.script(action, database, object)
    })
    return [
      item('Select Top 1000 Rows', 'selectTop'),
      item('Summarize', 'summarize'),
      'separator',
      item('Script as CREATE', 'create'),
      item('Script as SELECT', 'select'),
      // Rows go into tables, not views.
      ...(object.kind === 'table' ? [item('Script as INSERT', 'insert')] : []),
      item('Script as DROP', 'drop')
    ]
  }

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
          menu={() => objectMenu(database, object)}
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
        <span>
          <button
            className="icon-button"
            title="Open Database…"
            aria-label="Open Database"
            onClick={() => actions.open('open')}
          >
            +
          </button>
          <button className="icon-button" title="Refresh" aria-label="Refresh Object Explorer" onClick={actions.refresh}>
            ⟳
          </button>
        </span>
      </div>
      <div className="explorer-tree" role="tree" aria-label="Object Explorer">
        <TreeNode
          id={nodeId('connection')}
          depth={0}
          icon="server"
          label={connectionLabel}
          menu={connectionMenu}
          {...common}
        >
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
                detail={database.readOnly ? 'read-only' : undefined}
                title={database.path ?? 'In memory: gone when the app closes'}
                menu={() => databaseMenu(database)}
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
          {unavailable.map((database) => (
            <TreeNode
              key={database.path}
              id={nodeId('unavailable', database.path)}
              depth={1}
              icon="database"
              label={database.name}
              detail="not available"
              title={`${database.path}\n${database.error}`}
              menu={() => [
                { label: 'Try Again', run: () => actions.retry(database) },
                { label: 'Forget', run: () => actions.forget(database) }
              ]}
              {...common}
            />
          ))}
        </TreeNode>
      </div>
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </div>
  )
}
