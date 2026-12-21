import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import type { CatalogDatabase, CatalogMacro, CatalogObject, MacroScriptAction, ScriptAction } from '../../../shared/protocol'
import { asksForMenu } from '../keys'
import type { EngineInfo, UnavailableDatabase } from '../state'
import { ContextMenu } from './ContextMenu'
import type { MenuItem, MenuState } from './ContextMenu'

export interface DatabaseActions {
  open(mode: 'open' | 'readOnly' | 'create'): void
  detach(name: string): void
  setReadOnly(name: string, readOnly: boolean): void
  newQuery(database: string): void
  /** Copies an in-memory database to a new database file, which the user is asked for. */
  saveToFile(database: string): void
  /** Writes a script for a table or view into a new query window. */
  script(action: ScriptAction, database: string, object: CatalogObject): void
  /** Writes a script for a macro into a new query window. */
  scriptMacro(action: MacroScriptAction, database: string, macro: CatalogMacro): void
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

interface NodeProps {
  id: string
  depth: number
  /** Where the node is among those under the same parent, counted from 1, and how many there are. */
  position: number
  of: number
  icon: string
  label: string
  detail?: string
  title?: string
  /** Ids of the nodes the user has flipped away from their default state. */
  toggled: Set<string>
  /** Nodes start open unless this is set. */
  startsClosed?: boolean
  onToggle(id: string): void
  /** Items for the node's menu, opened with a right-click or from the keyboard. */
  menu?: () => MenuItem[]
  onMenu(menu: MenuState): void
  tabStop: TabStop
  /** The id of the node the last click in the tree landed on, shared by every node of the tree. */
  lastClick: { current: string | null }
  children?: ReactNode
}

/**
 * Which row of the tree the Tab key stops at: the one that last had the
 * keyboard, so Tab goes past the tree in one press however many rows it has.
 * It is kept outside React state so that moving through the tree renders the
 * two rows that change and not the whole tree.
 */
export interface TabStop {
  /** The id of the row, or null for the first row of the tree. */
  current(): string | null
  move(id: string | null): void
  subscribe(listener: () => void): () => void
}

export function createTabStop(): TabStop {
  let id: string | null = null
  const listeners = new Set<() => void>()
  return {
    current: () => id,
    move(next) {
      if (next === id) return
      id = next
      for (const listener of listeners) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}

/**
 * The row a key moves to, as an index into the rows shown, or -1 when the key
 * does not move. `levels` holds how deep each row is; a row's children are the
 * deeper rows that follow it.
 */
export function treeTarget(levels: number[], index: number, key: string, open: boolean): number {
  const last = levels.length - 1
  switch (key) {
    case 'ArrowDown':
      return index < last ? index + 1 : -1
    case 'ArrowUp':
      return index > 0 ? index - 1 : -1
    case 'Home':
      return index > 0 ? 0 : -1
    case 'End':
      return index < last ? last : -1
    case 'ArrowRight':
      // Into an open node: its first child is the next row.
      return open && index < last && levels[index + 1] > levels[index] ? index + 1 : -1
    case 'ArrowLeft':
      // Out to the parent: the nearest row above that is less deep.
      for (let i = index - 1; i >= 0; i--) if (levels[i] < levels[index]) return i
      return -1
    default:
      return -1
  }
}

/**
 * The row the keyboard goes to when the row at `index` it was on has gone from the tree: the next
 * of its siblings, or else the one before it, or else their parent. When the parent has gone as well,
 * it is the row in place of that. `levels` holds how deep each row was, and `kept` whether it is
 * still there. -1 when nothing is left to go to.
 */
export function rowInPlaceOf(levels: number[], kept: boolean[], index: number): number {
  const level = levels[index]
  for (let i = index + 1; i < levels.length && levels[i] >= level; i++) if (levels[i] === level && kept[i]) return i
  let parent = index - 1
  for (; parent >= 0 && levels[parent] >= level; parent--) if (levels[parent] === level && kept[parent]) return parent
  return parent < 0 || kept[parent] ? parent : rowInPlaceOf(levels, kept, parent)
}

/**
 * Whether a click, the `detail`th in a row, opens or closes `node`, when the click before it landed
 * on `previous`. Only the first click on a node does: the second click of a double-click, the usual
 * way to open a node, would otherwise close it straight away. The count is the system's and knows
 * nothing of rows, so a quick click on a row that closing the one above slid under the pointer counts
 * as a second; it is a first click on that row, and toggles it.
 */
export function togglesOnClick(detail: number, node: string, previous: string | null): boolean {
  return detail <= 1 || node !== previous
}

/** Node ids are JSON arrays, so names containing any separator cannot collide. */
const nodeId = (...parts: string[]): string => JSON.stringify(parts)

/** Moves the keyboard from a row to the one the key leads to, when it leads anywhere. */
function focusTarget(row: HTMLElement, key: string, open: boolean): void {
  const rows = Array.from(row.closest('[role="tree"]')?.querySelectorAll<HTMLElement>('.tree-row') ?? [])
  const levels = rows.map((each) => Number(each.getAttribute('aria-level')))
  rows[treeTarget(levels, rows.indexOf(row), key, open)]?.focus()
}

function TreeNode(props: NodeProps) {
  const { id, depth, position, of, icon, label, detail, title } = props
  const { toggled, startsClosed, onToggle, menu, onMenu, tabStop, lastClick, children } = props
  const expandable = children !== undefined
  const open = expandable && toggled.has(id) === Boolean(startsClosed)
  // Until a row has had the keyboard, Tab stops at the first row of the tree.
  const isTabStop = (): boolean => (tabStop.current() === null ? depth === 0 : tabStop.current() === id)
  const tabbable = useSyncExternalStore(tabStop.subscribe, isTabStop, isTabStop)

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    if (menu && asksForMenu(event)) {
      event.preventDefault()
      const box = event.currentTarget.getBoundingClientRect()
      onMenu({ x: box.left + 24, y: box.bottom, items: menu() })
      return
    }
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
      case 'Home':
      case 'End':
        focusTarget(event.currentTarget, event.key, open)
        break
      case 'ArrowRight':
        // Opens a closed node; on an open one, goes to its first child.
        if (expandable && !open) onToggle(id)
        else focusTarget(event.currentTarget, event.key, open)
        break
      case 'ArrowLeft':
        // Closes an open node; on a closed one or a leaf, goes to its parent.
        if (open) onToggle(id)
        else focusTarget(event.currentTarget, event.key, open)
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
    onMenu({ x: event.clientX, y: event.clientY, items: menu() })
  }

  return (
    <>
      <div
        className="tree-row"
        role="treeitem"
        tabIndex={tabbable ? 0 : -1}
        title={title}
        aria-level={depth + 1}
        aria-posinset={position}
        aria-setsize={of}
        aria-expanded={expandable ? open : undefined}
        aria-haspopup={menu ? 'menu' : undefined}
        style={{ paddingLeft: 6 + depth * 16 }}
        onClick={(event) => {
          const previous = lastClick.current
          lastClick.current = id
          if (expandable && togglesOnClick(event.detail, id, previous)) onToggle(id)
        }}
        onFocus={() => tabStop.move(id)}
        onKeyDown={onKeyDown}
        onContextMenu={onContextMenu}
      >
        <span className="tree-caret" aria-hidden="true">{expandable ? (open ? '▾' : '▸') : ''}</span>
        <span className={`tree-icon icon-${icon}`} aria-hidden="true" />
        <span className="tree-label">{label}</span>
        {detail && <span className="tree-detail">{detail}</span>}
      </div>
      {open && children}
    </>
  )
}

/** How a macro's overload is shown: its name and parameters, with the types it declares. */
export function macroSignature(macro: CatalogMacro, parameters: CatalogMacro['overloads'][number]): string {
  const list = parameters.map((parameter) => (parameter.type === null ? parameter.name : `${parameter.name} ${parameter.type}`))
  return `${macro.name}(${list.join(', ')})`
}

/** The SSMS-style tree on the left: connection, databases, tables, views and macros, columns. */
export function ObjectExplorer({ engine, catalog, unavailable, actions }: Props) {
  const [toggled, setToggled] = useState<Set<string>>(new Set())
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [tabStop] = useState(createTabStop)
  const lastClick = useRef<string | null>(null)
  const treeRef = useRef<HTMLDivElement>(null)
  const toggle = useCallback(
    (id: string): void =>
      setToggled((prev) => {
        const next = new Set(prev)
        if (!next.delete(id)) next.add(id)
        return next
      }),
    []
  )
  // The tree is kept from one render to the next, so its menus read the actions through
  // this when they are used. The actions are new on every render of the app.
  const latest = useRef(actions)
  latest.current = actions
  const act = (): DatabaseActions => latest.current

  const common = { toggled, onToggle: toggle, onMenu: setMenu, tabStop, lastClick }
  const connectionLabel =
    engine.state === 'connecting' ? 'Connecting…' : `Local${engine.version ? ` (DuckDB ${engine.version})` : ''}`

  const openItems: MenuItem[] = [
    { label: 'Open Database…', run: () => act().open('open') },
    { label: 'Open Database Read-Only…', run: () => act().open('readOnly') },
    { label: 'New Database…', run: () => act().open('create') }
  ]
  const connectionMenu = (): MenuItem[] => [...openItems, 'separator', { label: 'Refresh', run: () => act().refresh() }]
  const databaseMenu = (database: CatalogDatabase): MenuItem[] => {
    const items: MenuItem[] = [{ label: 'New Query', run: () => act().newQuery(database.name) }]
    // Only an attached file can be released or reopened; the session's own database stays.
    if (database.path !== null && database.name !== engine.database) {
      items.push(
        'separator',
        database.readOnly
          ? { label: 'Reopen Read-Write', run: () => act().setReadOnly(database.name, false) }
          : { label: 'Reopen Read-Only', run: () => act().setReadOnly(database.name, true) },
        { label: 'Detach (Release File)', run: () => act().detach(database.name) }
      )
    }
    if (database.path === null) items.push('separator', { label: 'Save to Database File…', run: () => act().saveToFile(database.name) })
    return items
  }

  const objectMenu = (database: string, object: CatalogObject): MenuItem[] => {
    const item = (label: string, action: ScriptAction): MenuItem => ({
      label,
      run: () => act().script(action, database, object)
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

  const macroMenu = (database: string, macro: CatalogMacro): MenuItem[] => {
    const item = (label: string, action: MacroScriptAction): MenuItem => ({
      label,
      run: () => act().scriptMacro(action, database, macro)
    })
    return [item('Script as CREATE', 'create'), item('Script as SELECT', 'select'), item('Script as DROP', 'drop')]
  }

  const macroNodes = (database: string, macros: CatalogMacro[], depth: number): ReactNode =>
    macros.map((macro, index) => {
      // A table macro and another macro can share a name.
      const id = nodeId('macro', database, macro.table ? 'table' : 'scalar', macro.schema, macro.name)
      return (
        <TreeNode
          key={id}
          id={id}
          depth={depth}
          position={index + 1}
          of={macros.length}
          icon={macro.table ? 'table-macro' : 'macro'}
          label={`${macro.schema}.${macro.name}`}
          detail={macro.table ? 'table' : undefined}
          startsClosed
          menu={() => macroMenu(database, macro)}
          {...common}
        >
          {/* Each overload, with its parameters. DuckDB does not list their defaults. */}
          {toggled.has(id)
            ? macro.overloads.map((parameters, at) => (
                <TreeNode
                  key={at}
                  id={nodeId('overload', id, String(at))}
                  depth={depth + 1}
                  position={at + 1}
                  of={macro.overloads.length}
                  icon="column"
                  label={macroSignature(macro, parameters)}
                  {...common}
                />
              ))
            : null}
        </TreeNode>
      )
    })

  const objectNodes = (database: string, objects: CatalogObject[], depth: number): ReactNode =>
    objects.map((object, index) => {
      const id = nodeId('object', database, object.kind, object.schema, object.name)
      return (
        <TreeNode
          key={id}
          id={id}
          depth={depth}
          position={index + 1}
          of={objects.length}
          icon={object.kind}
          label={`${object.schema}.${object.name}`}
          startsClosed
          menu={() => objectMenu(database, object)}
          {...common}
        >
          {/* A table's columns are only built while it is open: most tables never are. */}
          {toggled.has(id)
            ? object.columns.map((column, at) => (
                <TreeNode
                  key={column.name}
                  id={nodeId('column', id, column.name)}
                  depth={depth + 1}
                  position={at + 1}
                  of={object.columns.length}
                  icon="column"
                  label={column.name}
                  detail={`${column.type}, ${column.nullable ? 'null' : 'not null'}`}
                  {...common}
                />
              ))
            : null}
        </TreeNode>
      )
    })

  // The app renders again for every batch of rows a query sends. The tree is only built again
  // when what it shows has changed: for a catalog of thousands of tables it is a lot of work.
  const tree = useMemo(
    () => (
      <TreeNode
        id={nodeId('connection')}
        depth={0}
        position={1}
        of={1}
        icon="server"
        label={connectionLabel}
        menu={connectionMenu}
        {...common}
      >
        {catalog.map((database, index) => {
          const tables = database.objects.filter((object) => object.kind === 'table')
          const views = database.objects.filter((object) => object.kind === 'view')
          return (
            <TreeNode
              key={database.name}
              id={nodeId('database', database.name)}
              depth={1}
              position={index + 1}
              of={catalog.length + unavailable.length}
              icon="database"
              label={database.name}
              // Said in the tree and not only in the tooltip: what is made in it is lost without a question.
              detail={database.path === null ? 'not saved' : database.readOnly ? 'read-only' : undefined}
              title={database.path ?? 'In memory: what is in it is gone when the app closes. Right-click it to save it to a database file.'}
              menu={() => databaseMenu(database)}
              {...common}
            >
              <TreeNode
                id={nodeId('folder', database.name, 'tables')}
                depth={2}
                position={1}
                of={3}
                icon="folder"
                label="Tables"
                {...common}
              >
                {objectNodes(database.name, tables, 3)}
              </TreeNode>
              <TreeNode
                id={nodeId('folder', database.name, 'views')}
                depth={2}
                position={2}
                of={3}
                icon="folder"
                label="Views"
                {...common}
              >
                {objectNodes(database.name, views, 3)}
              </TreeNode>
              <TreeNode
                id={nodeId('folder', database.name, 'macros')}
                depth={2}
                position={3}
                of={3}
                icon="folder"
                label="Macros"
                {...common}
              >
                {macroNodes(database.name, database.macros, 3)}
              </TreeNode>
            </TreeNode>
          )
        })}
        {unavailable.map((database, index) => (
          <TreeNode
            key={database.path}
            id={nodeId('unavailable', database.path)}
            depth={1}
            position={catalog.length + index + 1}
            of={catalog.length + unavailable.length}
            icon="database"
            label={database.name}
            detail="not available"
            title={`${database.path}\n${database.error}`}
            menu={() => [
              { label: 'Try Again', run: () => act().retry(database) },
              { label: 'Forget', run: () => act().forget(database) }
            ]}
            {...common}
          />
        ))}
      </TreeNode>
    ),
    // The menus and labels are made from these and from nothing else that changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [catalog, unavailable, toggled, engine.state, engine.version, engine.database]
  )

  // Whether focus is in here, on the tree or its menu, as this render begins. A row that goes takes
  // focus with it without a word, and once it has gone it is too late to ask.
  const rootRef = useRef<HTMLDivElement>(null)
  const hadFocus = useRef(false)
  hadFocus.current = rootRef.current !== null && rootRef.current.contains(document.activeElement)
  /** The rows as they were last drawn, with how deep each is. */
  const drawn = useRef<{ rows: HTMLElement[]; levels: number[] }>({ rows: [], levels: [] })
  /** The row that last had the keyboard, and once that has gone, the one that takes its place. */
  const keyboardRow = useRef<HTMLElement | null>(null)
  /** Whether `keyboardRow` is such a stand-in, which has not had the keyboard yet. */
  const standsIn = useRef(false)
  useLayoutEffect(() => {
    const rows = Array.from(treeRef.current?.querySelectorAll<HTMLElement>('.tree-row') ?? [])
    const was = keyboardRow.current
    if (was && !was.isConnected) {
      const { rows: before, levels } = drawn.current
      const place = rowInPlaceOf(levels, before.map((row) => row.isConnected), before.indexOf(was))
      keyboardRow.current = before[place] ?? rows[0] ?? null
      standsIn.current = true
    }
    drawn.current = { rows, levels: rows.map((row) => Number(row.getAttribute('aria-level'))) }
    // The row Tab stopped at may have gone: its table dropped, or a node above it closed.
    // The stop goes back to the first row then, or Tab could not reach the tree at all.
    if (!treeRef.current?.querySelector('.tree-row[tabindex="0"]')) tabStop.move(null)
  }, [tree, tabStop])
  // Detach takes away the row it was chosen on, and a refresh the row of a table dropped. The arrow
  // keys carry on from the row in its place. Looked at as the menu closes too: a row can go while its
  // menu is open, and the menu has then nowhere to give the keyboard back to.
  useLayoutEffect(() => {
    if (hadFocus.current && standsIn.current && document.activeElement === document.body) keyboardRow.current?.focus()
  }, [tree, menu])

  return (
    <div className="explorer" ref={rootRef}>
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
      <div
        className="explorer-tree"
        role="tree"
        aria-label="Object Explorer"
        ref={treeRef}
        onFocus={(event) => {
          keyboardRow.current = event.target
          standsIn.current = false
        }}
      >
        {tree}
      </div>
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </div>
  )
}
