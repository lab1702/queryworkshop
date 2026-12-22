import {
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode, Ref } from 'react'
import { nameInSql, objectNameParts } from '../../../shared/names'
import type {
  CatalogColumn,
  CatalogDatabase,
  CatalogIndex,
  CatalogMacro,
  CatalogObject,
  CatalogSequence,
  CatalogTrigger,
  CatalogType,
  MacroScriptAction,
  PartKind,
  PartScriptAction,
  ScriptAction,
  Vocabulary
} from '../../../shared/protocol'
import { asksForMenu, keyHint, letterOf } from '../keys'
import { countFound, databaseIsNamed, everythingIn, objectFinder } from '../objectFilter'
import type { FoundDatabase, FoundIn, FoundObject } from '../objectFilter'
import { loadOpenNodes, saveOpenNodes, withChoice } from '../openNodes'
import type { OpenNodes } from '../openNodes'
import type { EngineInfo, UnavailableDatabase } from '../state/model'
import { ContextMenu } from './ContextMenu'
import type { MenuItem, MenuState } from './ContextMenu'

/** What a script is written for that is neither a table, a view nor a macro. The `schema` of a schema is its own name. */
export interface ScriptedPart {
  kind: PartKind
  schema: string
  name: string
  /** The table of a trigger. */
  table?: string
}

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
  /** Writes a script for an index, a trigger, a sequence, a type or a schema into a new query window. */
  scriptPart(action: PartScriptAction, database: string, part: ScriptedPart): void
  /** Tries again to open a database file that could not be opened. */
  retry(database: UnavailableDatabase): void
  /** Stops trying to open it on each launch. */
  forget(database: UnavailableDatabase): void
  /** Shows a database file in the system's file manager. */
  showInFolder(path: string): void
  refresh(): void
}

export interface ObjectExplorerHandle {
  /** Puts the keyboard in the filter box, for Edit > Find while the keyboard is in Object Explorer. */
  focusFilter(): void
  /**
   * Brings the row of a database that was just opened near the top of the tree and marks it, as soon as it is there. The
   * keyboard stays where it is, unless that is on another row.
   */
  showDatabase(name: string): void
}

interface Props {
  engine: EngineInfo
  catalog: CatalogDatabase[]
  unavailable: UnavailableDatabase[]
  actions: DatabaseActions
  /** Why the catalog could not be read the last time, so that what is shown may be out of date. */
  catalogProblem?: string | null
  /** Its reserved words are quoted in the names that are copied and dragged. Without it every name is. */
  vocabulary?: Vocabulary
  /** The database of the query window in front. Names in another one are copied and dragged with their database. */
  currentDatabase?: string
  /** The current schema of that window where it is not main, and its temporary tables: they decide what a name means there. */
  currentSchema?: string
  temporary?: CatalogObject[]
  ref?: Ref<ObjectExplorerHandle>
}

interface NodeProps {
  id: string
  depth: number
  /** Where the node is among those under the same parent, counted from 1, and how many there are. */
  position: number
  of: number
  icon: string
  label: string
  /** What typing on the tree finds the row by, where that is not the label: the name without its schema. */
  name?: string
  detail?: string
  /** What the tooltip says, after the text of the row where that does not fit in the tree. */
  title?: string
  /** Set where the title has all that the label says. */
  titleHasLabel?: boolean
  /** Marks the row as one with something wrong. */
  problem?: boolean
  /** The name as SQL has it, which is what the row is copied and dragged as. */
  sqlName?: () => string
  isOpen: IsOpen
  /** Nodes start open unless this is set. */
  startsClosed?: boolean
  onToggle(id: string, open: boolean): void
  /** Items for the node's menu, opened with a right-click or from the keyboard. */
  menu?: () => MenuItem[]
  onMenu(menu: MenuState): void
  tabStop: TabStop
  /** The id of the node the last click in the tree landed on, shared by every node of the tree. */
  lastClick: { current: string | null }
  /** What has been typed to find a row, shared as well. */
  typed: { current: Typed }
  children?: ReactNode
}

type IsOpen = (id: string, startsClosed?: boolean) => boolean

/** The letters typed one after the other on the tree, and when the last of them was. */
interface Typed {
  text: string
  at: number
}

/** How long after a letter the next one still belongs to the same name, in milliseconds. */
const TYPING_PAUSE = 1000

/**
 * A folder of more tables, sequences, types or schemas than this starts closed: open, it would push everything after it out of sight. That is
 * worked out as the folder first shows, and not again as they are made or dropped, which would take away or bring
 * back all the rows the user was working with.
 */
const MANY_TABLES = 100
const FOLDERS_OF_MANY = ['tables', 'sequences', 'types', 'schemas']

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
 * deeper rows that follow it. `page` is how many rows Page Up and Page Down go.
 */
export function treeTarget(levels: number[], index: number, key: string, open: boolean, page = 1): number {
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
    case 'PageDown':
      return index < last ? Math.min(last, index + page) : -1
    case 'PageUp':
      return index > 0 ? Math.max(0, index - page) : -1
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

/**
 * The row that typing `text` with the keyboard on the row at `index` goes to, as an index into `names`, or -1 when no
 * name starts with it. It is the next one that does, going round past the end. A first letter goes on from
 * the row, and so does the same letter typed again, which steps through the names that start with it; more letters
 * stay on the row for as long as its name starts with them.
 */
export function typedTarget(names: string[], index: number, text: string): number {
  const typed = text.toLowerCase()
  const letters = [...typed]
  const oneLetter = letters.every((letter) => letter === letters[0])
  const wanted = oneLetter ? letters[0] : typed
  for (let step = oneLetter ? 1 : 0; step <= names.length; step++) {
    const at = (index + step) % names.length
    if (names[at].toLowerCase().startsWith(wanted)) return at
  }
  return -1
}

/** Whether text is selected on the page that the user sees as selected, for which Copy is then meant. */
export function textIsSelected(): boolean {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.toString() === '') return false
  // For a screen reader, the editor has a copy of its text on the page that is not seen, and selects in that
  // what is selected in the script.
  const node = selection.anchorNode
  return !(node instanceof Element ? node : node?.parentElement)?.closest('.monaco-editor')
}

/** Node ids are JSON arrays, so names containing any separator cannot collide. */
const nodeId = (...parts: string[]): string => JSON.stringify(parts)

/**
 * Scrolls the tree back to the names when that of a row is out of sight to the left. A row is as wide as the longest, so
 * a tree that is scrolled to the right shows a part of every row, and would stay where it is with nothing of a short one
 * to be seen.
 */
function showName(row: HTMLElement): void {
  const tree = row.closest('[role="tree"]')
  const name = row.querySelector('.tree-label')
  if (tree && name && name.getBoundingClientRect().left < tree.getBoundingClientRect().left) tree.scrollLeft = 0
}

/** Puts the keyboard on a row, with its name in sight. */
function goTo(row: HTMLElement | null | undefined): void {
  if (!row) return
  row.focus()
  showName(row)
}

/** Moves the keyboard from a row to the one the key leads to, when it leads anywhere. */
function focusTarget(row: HTMLElement, key: string, open: boolean): void {
  const tree = row.closest('[role="tree"]')
  const rows = Array.from(tree?.querySelectorAll<HTMLElement>('.tree-row') ?? [])
  const levels = rows.map((each) => Number(each.getAttribute('aria-level')))
  // One row less than there is room for, so that a row of the page before is still there to go on from, as in the grid.
  const page = Math.max(1, Math.floor((tree?.clientHeight ?? 0) / (row.offsetHeight || 1)) - 1)
  goTo(rows[treeTarget(levels, rows.indexOf(row), key, open, page)])
}

/**
 * The tooltip of the row under the pointer: all of its text where some of that is out of sight, as in the results
 * grid, and then what there is to say of it anyway.
 */
function tooltipOf(row: HTMLElement, text: string, title: string | undefined): string {
  const view = row.closest('[role="tree"]')
  const first = row.querySelector('.tree-label')
  if (!view || !first || !row.lastElementChild) return title ?? ''
  const left = view.getBoundingClientRect().left
  // A pixel of leeway, as where the text and the edge are need not be whole pixels.
  const cut = first.getBoundingClientRect().left < left - 1 || row.lastElementChild.getBoundingClientRect().right > left + view.clientWidth + 1
  return [...(cut ? [text] : []), ...(title === undefined ? [] : [title])].join('\n')
}

/** Moves the keyboard to the next row that is named as typed. A name with its schema can be typed too. */
function focusTyped(row: HTMLElement, text: string): void {
  const rows = Array.from(row.closest('[role="tree"]')?.querySelectorAll<HTMLElement>('.tree-row') ?? [])
  const index = rows.indexOf(row)
  let target = typedTarget(rows.map((each) => each.dataset.name ?? ''), index, text)
  if (target < 0) target = typedTarget(rows.map((each) => each.querySelector('.tree-label')?.textContent ?? ''), index, text)
  goTo(rows[target])
}

function TreeNode(props: NodeProps) {
  const { id, depth, position, of, icon, label, name = label, detail, title, titleHasLabel, problem, sqlName } = props
  const { isOpen, startsClosed, onToggle, menu, onMenu, tabStop, lastClick, typed, children } = props
  const expandable = children !== undefined
  const open = expandable && isOpen(id, startsClosed)
  // Until a row has had the keyboard, Tab stops at the first row of the tree.
  const isTabStop = (): boolean => (tabStop.current() === null ? depth === 0 : tabStop.current() === id)
  const tabbable = useSyncExternalStore(tabStop.subscribe, isTabStop, isTabStop)
  // The row clicked or gone to last, which stays marked when the keyboard goes to the editor or the row's menu.
  const isCurrent = (): boolean => tabStop.current() === id
  const current = useSyncExternalStore(tabStop.subscribe, isCurrent, isCurrent)

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    if (menu && asksForMenu(event)) {
      event.preventDefault()
      const box = event.currentTarget.getBoundingClientRect()
      onMenu({ x: box.left + 24, y: box.bottom, items: menu() })
      return
    }
    const mod = event.ctrlKey || event.metaKey
    if (sqlName && mod && !event.altKey && !event.shiftKey && letterOf(event.nativeEvent) === 'c' && !textIsSelected()) {
      event.preventDefault()
      window.queryWorkshop.copyText(sqlName())
      return
    }
    // A letter, or a space in the middle of a name being typed; a space on its own opens and closes the node.
    const typing = typed.current.text !== '' && event.timeStamp - typed.current.at < TYPING_PAUSE
    if (!mod && !event.altKey && !event.nativeEvent.isComposing && [...event.key].length === 1 && (event.key !== ' ' || typing)) {
      event.preventDefault()
      typed.current = { text: (typing ? typed.current.text : '') + event.key, at: event.timeStamp }
      focusTyped(event.currentTarget, typed.current.text)
      return
    }
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
      case 'Home':
      case 'End':
      case 'PageUp':
      case 'PageDown':
        focusTarget(event.currentTarget, event.key, open)
        break
      case 'ArrowRight':
        // Opens a closed node; on an open one, goes to its first child.
        if (expandable && !open) onToggle(id, true)
        else focusTarget(event.currentTarget, event.key, open)
        break
      case 'ArrowLeft':
        // Closes an open node; on a closed one or a leaf, goes to its parent.
        if (open) onToggle(id, false)
        else focusTarget(event.currentTarget, event.key, open)
        break
      case 'Enter':
      case ' ':
        if (expandable) onToggle(id, !open)
        break
      default:
        return
    }
    event.preventDefault()
  }

  const setTooltip = ({ currentTarget: row }: ReactMouseEvent<HTMLDivElement>): void => {
    const said = titleHasLabel ? (title ?? '') : tooltipOf(row, detail ? `${label} (${detail})` : label, title)
    if (said === (row.getAttribute('title') ?? '')) return
    if (said === '') row.removeAttribute('title')
    else row.title = said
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
        data-id={id}
        data-name={name}
        tabIndex={tabbable ? 0 : -1}
        title={title}
        aria-level={depth + 1}
        aria-posinset={position}
        aria-setsize={of}
        aria-expanded={expandable ? open : undefined}
        aria-selected={current}
        aria-haspopup={menu ? 'menu' : undefined}
        style={{ paddingLeft: 6 + depth * 16 }}
        onClick={(event) => {
          const previous = lastClick.current
          lastClick.current = id
          if (expandable && togglesOnClick(event.detail, id, previous)) onToggle(id, !open)
        }}
        onFocus={({ currentTarget: row }) => {
          tabStop.move(id)
          // Come to with the Tab key, that is. A click leaves the tree where it was scrolled to, as to read a long type.
          if (row.matches(':focus-visible')) showName(row)
        }}
        onMouseEnter={setTooltip}
        // Also on the row it is on already: the tree may have been scrolled to the right under it, with the name now out of sight.
        onMouseMove={setTooltip}
        onKeyDown={onKeyDown}
        onContextMenu={onContextMenu}
        // Edit > Copy arrives here rather than as a key press.
        onCopy={(event) => {
          if (!sqlName || event.target !== event.currentTarget || textIsSelected()) return
          event.preventDefault()
          window.queryWorkshop.copyText(sqlName())
        }}
        draggable={sqlName !== undefined}
        onDragStart={(event) => {
          if (!sqlName) return
          event.dataTransfer.setData('text/plain', sqlName())
          event.dataTransfer.effectAllowed = 'copy'
          // The name alone goes along with the pointer. The row is as wide as the longest, and would cover the script.
          const name = event.currentTarget.querySelector('.tree-label')
          if (!name) return
          const { left, top } = name.getBoundingClientRect()
          event.dataTransfer.setDragImage(name, event.clientX - left, event.clientY - top)
        }}
      >
        {/* Drawn, as the triangles there are in a font are too small to tell apart. */}
        <svg className="tree-caret" viewBox="0 0 10 10" aria-hidden="true">
          {expandable && <path d={open ? 'M1 3l4 4 4-4' : 'M3 1l4 4-4 4'} />}
        </svg>
        {icon !== 'none' && <span className={`tree-icon icon-${icon}`} aria-hidden="true" />}
        {problem && <span className="problem-mark" aria-hidden="true" />}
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

/** What is said of a column after its name: its part in the keys first, as SSMS has it, then whether it is unique, and its type. */
export function columnDetail(column: CatalogColumn): string {
  const keys = (column.references ?? []).map(({ schema, name }) => `FK -> ${schema}.${name}`)
  return [
    ...(column.primaryKey ? ['PK'] : []),
    ...keys,
    ...(column.unique ? ['unique'] : []),
    ...(column.generated ? ['generated'] : []),
    column.type,
    column.nullable ? 'null' : 'not null'
  ].join(', ')
}

/** What there is to say of a column that its row has no room for: its comment, its default and the constraints it is in. */
export function columnTitle(column: CatalogColumn): string | undefined {
  const lines = [
    ...(column.comment === undefined ? [] : [column.comment]),
    ...(column.default === undefined ? [] : [`DEFAULT ${column.default}`]),
    ...(column.constraints ?? [])
  ]
  return lines.length > 0 ? lines.join('\n') : undefined
}

/** What is said of an index after its name: whether it is unique, and what it is on, where that is known. */
export function indexDetail({ unique, on }: CatalogIndex): string | undefined {
  const parts = [...(unique ? ['unique'] : []), ...(on.length > 0 ? [`on ${on.join(', ')}`] : [])]
  return parts.length > 0 ? parts.join(' ') : undefined
}

const inWords = (count: number): string => count.toLocaleString('en-US')

/** Whether a database's path is one of a file on this computer or its network, and not an address such as https:// or md:. */
const isFilePath = (path: string): boolean => /^(?:[a-z]:)?[\\/]/i.test(path)

/** The SSMS-style tree on the left: connection, databases, tables, views and macros, columns, indexes and triggers. */
export function ObjectExplorer(props: Props) {
  const { engine, catalog, unavailable, actions, catalogProblem, vocabulary, currentDatabase, currentSchema, temporary, ref } = props
  // What the user has opened and closed, from the last launch on.
  const [choices, setChoices] = useState(loadOpenNodes)
  const saved = useRef(choices)
  useEffect(() => {
    if (choices === saved.current) return
    saved.current = choices
    saveOpenNodes(choices)
  }, [choices])

  const [text, setText] = useState('')
  /** The database to bring into view, until it is there. */
  const [showing, setShowing] = useState<string | null>(null)
  const latestText = useRef(text)
  latestText.current = text
  // The box shows each letter at once, and the tree what it finds as soon as there is time to draw that.
  const drawnFor = useDeferredValue(text.trim())
  const filtering = drawnFor !== ''
  const find = useMemo(() => objectFinder(catalog), [catalog])
  const found = useMemo(() => (drawnFor === '' ? null : find(drawnFor)), [find, drawnFor])
  // What is opened and closed among the things found is not kept: all is as it was once the box is cleared.
  const [foundChoices, setFoundChoices] = useState<{ text: string; nodes: OpenNodes }>({ text: '', nodes: new Map() })
  const nodes = !filtering ? choices : foundChoices.text === drawnFor ? foundChoices.nodes : null
  const isOpen: IsOpen = (id, startsClosed) => nodes?.get(id) ?? !startsClosed
  const toggle = (id: string, open: boolean): void => {
    if (!filtering) setChoices((prev) => withChoice(prev, id, open))
    else {
      setFoundChoices((prev) => ({ text: drawnFor, nodes: withChoice(prev.text === drawnFor ? prev.nodes : new Map(), id, open) }))
    }
  }

  /**
   * Whether the folder of tables, sequences, types or schemas of each database started closed, as it first showed with any in it since the
   * database came. One that goes, as a file is detached, is forgotten: attached again, it may hold other tables.
   */
  const startedClosed = useRef(new Map<string, boolean>())
  if (!filtering) {
    for (const id of startedClosed.current.keys()) {
      const kept = catalog.some((database) => FOLDERS_OF_MANY.some((kind) => nodeId('folder', database.name, kind) === id))
      if (!kept) startedClosed.current.delete(id)
    }
  }

  const [menu, setMenu] = useState<MenuState | null>(null)
  const [tabStop] = useState(createTabStop)
  const lastClick = useRef<string | null>(null)
  const typed = useRef<Typed>({ text: '', at: 0 })
  const treeRef = useRef<HTMLDivElement>(null)
  const treeId = useId()
  const filterRef = useRef<HTMLInputElement>(null)
  /**
   * The rows to go back to once the box is cleared, the last one gone to at the end: the one Tab stopped at before
   * anything was typed, and those gone to since that what was typed next left out. The last may not be there without
   * the filter, as a column of a table that is closed then.
   */
  const beforeFilter = useRef<string[]>([])
  /** Set while the keyboard is on its way from the box to the tree: to the first thing `found`, or to the row `id`. */
  const goingToTree = useRef<{ found: boolean; id: string | null } | null>(null)
  // The tree is kept from one render to the next, so its menus read the actions, and its names
  // what they are written by, through this when they are used. The actions are new on every render of the app.
  const latest = useRef({ actions, vocabulary, currentDatabase, currentSchema, temporary, catalog })
  latest.current = { actions, vocabulary, currentDatabase, currentSchema, temporary, catalog }
  const act = (): DatabaseActions => latest.current.actions

  /** A name of one part or more as SQL has it, each part in quotes only where it needs them. */
  const inSql = (...parts: string[]): string => {
    const words = latest.current.vocabulary?.keywords ?? []
    const reserved = words.length === 0 ? null : new Set(words.filter((word) => word.reserved).map((word) => word.name))
    return parts.map((part) => nameInSql(part, reserved)).join('.')
  }
  /** What a table, view or macro is called in the query window in front: with its schema or database only where needed. */
  const objectInSql = (database: string, schema: string, name: string, table = false): string => {
    const { currentDatabase: current, currentSchema, temporary, catalog: attached } = latest.current
    // Only a table or a view is taken for a temporary one of its name.
    const scope = { schema: currentSchema, temporary: table ? temporary?.map((each) => each.name) : undefined }
    return inSql(...objectNameParts({ database, schema, name }, current, attached.map((each) => each.name), scope))
  }
  const copyItem = (name: () => string): MenuItem => ({
    label: 'Copy Name',
    shortcut: keyHint('Mod+C'),
    run: () => window.queryWorkshop.copyText(name())
  })
  /** What there is for the file of a database, also of one that could not be opened. */
  const fileItems = (path: string): MenuItem[] => [
    { label: 'Copy Full Path', run: () => window.queryWorkshop.copyText(path) },
    ...(isFilePath(path) ? [{ label: 'Open Containing Folder', run: () => act().showInFolder(path) }] : [])
  ]
  const refreshItem: MenuItem = { label: 'Refresh', shortcut: 'F5', run: () => act().refresh() }
  /** All there is to do with a folder, so that a right-click on it is not without an answer. */
  const folderMenu = (): MenuItem[] => [refreshItem]

  const common = { isOpen, onToggle: toggle, onMenu: setMenu, tabStop, lastClick, typed }
  const connectionLabel =
    engine.state === 'connecting' ? 'Connecting…' : `Local${engine.version ? ` (DuckDB ${engine.version})` : ''}`

  const openItems: MenuItem[] = [
    { label: 'Open Database…', run: () => act().open('open') },
    { label: 'Open Database Read-Only…', run: () => act().open('readOnly') },
    { label: 'New Database…', run: () => act().open('create') }
  ]
  const connectionMenu = (): MenuItem[] => [
    ...openItems,
    'separator',
    refreshItem
  ]
  const databaseMenu = (database: CatalogDatabase, name: () => string): MenuItem[] => {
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
    if (database.path === null) {
      items.push(
        'separator',
        { label: 'Save to Database File…', run: () => act().saveToFile(database.name) },
        ...(database.name === engine.database ? [] : [{ label: 'Detach', run: () => act().detach(database.name) }])
      )
    }
    items.push('separator', copyItem(name), ...(database.path === null ? [] : fileItems(database.path)), 'separator', refreshItem)
    return items
  }

  const objectMenu = (database: string, object: CatalogObject, name: () => string): MenuItem[] => {
    const item = (label: string, action: ScriptAction): MenuItem => ({
      label,
      run: () => act().script(action, database, object)
    })
    return [
      item('Select Top 1000 Rows', 'selectTop'),
      item('Summarize', 'summarize'),
      'separator',
      item('Script as CREATE', 'create'),
      // As SSMS has ALTER for: Script as CREATE fails for what is there. Not for a table, whose rows it would delete.
      ...(object.kind === 'view' ? [item('Script as CREATE OR REPLACE', 'createOrReplace')] : []),
      item('Script as SELECT', 'select'),
      // Rows go into tables, not views.
      ...(object.kind === 'table' ? [item('Script as INSERT', 'insert')] : []),
      item('Script as DROP', 'drop'),
      'separator',
      copyItem(name)
    ]
  }

  const macroMenu = (database: string, macro: CatalogMacro, name: () => string): MenuItem[] => {
    const item = (label: string, action: MacroScriptAction): MenuItem => ({
      label,
      run: () => act().scriptMacro(action, database, macro)
    })
    return [
      item('Script as CREATE', 'create'),
      item('Script as CREATE OR REPLACE', 'createOrReplace'),
      item('Script as SELECT', 'select'),
      item('Script as DROP', 'drop'),
      'separator',
      copyItem(name)
    ]
  }

  const macroNode = (database: string, macro: CatalogMacro, position: number, of: number): ReactNode => {
    // A table macro and another macro can share a name.
    const id = nodeId('macro', database, macro.table ? 'table' : 'scalar', macro.schema, macro.name)
    const sqlName = (): string => objectInSql(database, macro.schema, macro.name)
    return (
      <TreeNode
        key={id}
        id={id}
        depth={3}
        position={position}
        of={of}
        icon={macro.table ? 'table-macro' : 'macro'}
        label={`${macro.schema}.${macro.name}`}
        name={macro.name}
        detail={macro.table ? 'table' : undefined}
        title={macro.comment}
        startsClosed
        sqlName={sqlName}
        menu={() => macroMenu(database, macro, sqlName)}
        {...common}
      >
        {/* Each overload, with its parameters. DuckDB does not list their defaults. */}
        {isOpen(id, true)
          ? macro.overloads.map((parameters, at) => (
              <TreeNode
                key={at}
                id={nodeId('overload', id, String(at))}
                depth={4}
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
  }

  /**
   * The folder of a table's indexes or of its triggers, after its columns: of those in `found` where it was found by its parts.
   */
  const partFolder = <T extends { name: string }>(
    kind: 'indexes' | 'triggers',
    { objectId, position, of }: { objectId: string; position: number; of: number },
    all: T[],
    found: T[] | null,
    node: (part: T, position: number, of: number) => ReactNode
  ): ReactNode => {
    const id = nodeId(kind, objectId)
    const parts = found ?? all
    return (
      <TreeNode
        key={kind}
        id={id}
        depth={4}
        position={position}
        of={of}
        icon="folder"
        label={kind === 'indexes' ? 'Indexes' : 'Triggers'}
        detail={found ? `${inWords(found.length)} of ${inWords(all.length)}` : inWords(all.length)}
        menu={folderMenu}
        {...common}
      >
        {isOpen(id) ? parts.map((part, at) => node(part, at + 1, parts.length)) : null}
      </TreeNode>
    )
  }

  /** The scripts there are for what is neither a table, a view nor a macro, and its name to copy. */
  const partMenu = (database: string, part: ScriptedPart, name: () => string): MenuItem[] => [
    { label: 'Script as CREATE', run: () => act().scriptPart('create', database, part) },
    { label: 'Script as DROP', run: () => act().scriptPart('drop', database, part) },
    'separator',
    copyItem(name)
  ]

  const indexNode = (database: string, object: CatalogObject, objectId: string) => (index: CatalogIndex, position: number, of: number) => {
    const sqlName = (): string => objectInSql(database, object.schema, index.name)
    return (
      <TreeNode
        key={index.name}
        id={nodeId('index', objectId, index.name)}
        depth={5}
        position={position}
        of={of}
        icon="index"
        label={index.name}
        detail={indexDetail(index)}
        title={index.comment}
        sqlName={sqlName}
        menu={() => partMenu(database, { kind: 'index', schema: object.schema, name: index.name }, sqlName)}
        {...common}
      />
    )
  }

  const triggerNode = (database: string, object: CatalogObject, objectId: string) => (trigger: CatalogTrigger, position: number, of: number) => {
    // A trigger is named with its table after it in SQL, and never with a schema.
    const sqlName = (): string => inSql(trigger.name)
    return (
      <TreeNode
        key={trigger.name}
        id={nodeId('trigger', objectId, trigger.name)}
        depth={5}
        position={position}
        of={of}
        icon="trigger"
        label={trigger.name}
        detail={trigger.when}
        title={trigger.sql}
        sqlName={sqlName}
        menu={() => partMenu(database, { kind: 'trigger', schema: object.schema, name: trigger.name, table: object.name }, sqlName)}
        {...common}
      />
    )
  }

  const typeNode = (database: string, type: CatalogType, position: number, of: number): ReactNode => {
    const id = nodeId('type', database, type.schema, type.name)
    const sqlName = (): string => objectInSql(database, type.schema, type.name)
    return (
      <TreeNode
        key={id}
        id={id}
        depth={3}
        position={position}
        of={of}
        icon="type"
        label={`${type.schema}.${type.name}`}
        name={type.name}
        detail={type.definition}
        title={type.comment}
        sqlName={sqlName}
        menu={() => partMenu(database, { kind: 'type', schema: type.schema, name: type.name }, sqlName)}
        {...common}
      />
    )
  }

  const sequenceNode = (database: string, sequence: CatalogSequence, position: number, of: number): ReactNode => {
    const id = nodeId('sequence', database, sequence.schema, sequence.name)
    const sqlName = (): string => objectInSql(database, sequence.schema, sequence.name)
    return (
      <TreeNode
        key={id}
        id={id}
        depth={3}
        position={position}
        of={of}
        icon="sequence"
        label={`${sequence.schema}.${sequence.name}`}
        name={sequence.name}
        detail={`start ${sequence.start}, increment ${sequence.increment}`}
        title={sequence.comment}
        sqlName={sqlName}
        menu={() => partMenu(database, { kind: 'sequence', schema: sequence.schema, name: sequence.name }, sqlName)}
        {...common}
      />
    )
  }

  const schemaNode = (database: string, schema: string, position: number, of: number): ReactNode => {
    const id = nodeId('schema', database, schema)
    // With its database where a name in it would have that too.
    const sqlName = (): string => {
      const { currentDatabase: current, catalog: attached } = latest.current
      return inSql(...objectNameParts({ database, schema, name: '' }, current, attached.map((each) => each.name)).slice(0, -1))
    }
    return (
      <TreeNode
        key={id}
        id={id}
        depth={3}
        position={position}
        of={of}
        icon="schema"
        label={schema}
        sqlName={sqlName}
        menu={() => partMenu(database, { kind: 'schema', schema, name: schema }, sqlName)}
        {...common}
      />
    )
  }

  const objectNode = (database: string, { object, columns, indexes, triggers }: FoundObject, position: number, of: number): ReactNode => {
    const id = nodeId('object', database, object.kind, object.schema, object.name)
    const sqlName = (): string => objectInSql(database, object.schema, object.name, true)
    // Found by its columns, indexes or triggers, it shows those, and is open for them to be seen.
    const startsClosed = columns === null
    const shown = columns ?? object.columns
    const shownIndexes = indexes ?? object.indexes ?? []
    const shownTriggers = triggers ?? object.triggers ?? []
    // DuckDB lists no columns for some views, as those of a SQLite file, which an empty view would not say.
    const unlisted = object.kind === 'view' && object.columns.length === 0
    const parts = shown.length + (unlisted ? 1 : 0) + (shownIndexes.length > 0 ? 1 : 0) + (shownTriggers.length > 0 ? 1 : 0)
    return (
      <TreeNode
        key={id}
        id={id}
        depth={3}
        position={position}
        of={of}
        icon={object.kind}
        label={`${object.schema}.${object.name}`}
        name={object.name}
        title={object.comment}
        startsClosed={startsClosed}
        sqlName={sqlName}
        menu={() => objectMenu(database, object, sqlName)}
        {...common}
      >
        {/* A table's columns are only built while it is open: most tables never are. */}
        {isOpen(id, startsClosed) ? (
          <>
            {shown.map((column, at) => {
              const columnName = (): string => inSql(column.name)
              return (
                <TreeNode
                  key={column.name}
                  id={nodeId('column', id, column.name)}
                  depth={4}
                  position={at + 1}
                  of={parts}
                  icon="column"
                  label={column.name}
                  detail={columnDetail(column)}
                  title={columnTitle(column)}
                  sqlName={columnName}
                  menu={() => [copyItem(columnName)]}
                  {...common}
                />
              )
            })}
            {unlisted && (
              <TreeNode
                id={nodeId('unlisted', id)}
                depth={4}
                position={1}
                of={parts}
                icon="none"
                label="DuckDB does not list its columns"
                title="Select Top 1000 Rows shows them."
                {...common}
              />
            )}
            {shownIndexes.length > 0 &&
              partFolder(
                'indexes',
                { objectId: id, position: parts - (shownTriggers.length > 0 ? 1 : 0), of: parts },
                object.indexes ?? [],
                indexes,
                indexNode(database, object, id)
              )}
            {shownTriggers.length > 0 &&
              partFolder(
                'triggers',
                { objectId: id, position: parts, of: parts },
                object.triggers ?? [],
                triggers,
                triggerNode(database, object, id)
              )}
          </>
        ) : null}
      </TreeNode>
    )
  }

  const folderNodes = ({ database, whole, tables, views, macros, sequences, types, schemas }: FoundDatabase): ReactNode => {
    // With all that is in it, also while filtering, where the database was found by its own name.
    const partly = filtering && !whole
    interface Folder {
      kind: string
      label: string
      /** How many there are in the database, found or not. */
      total: number
      found: FoundIn<unknown>
      nodes(of: number): ReactNode[]
      startsClosed?: boolean
      /** Set for a folder that is only there where there is something in it, as most databases have nothing for it. */
      ifAny?: true
    }
    const totalOf = (kind: CatalogObject['kind']): number => database.objects.filter((object) => object.kind === kind).length
    const objects = (from: FoundIn<FoundObject>) => (of: number) =>
      from.listed.map((each, index) => objectNode(database.name, each, index + 1, of))
    // What is found is shown open; anything else as the folder first showed with tables in it. A database listed
    // before it has any, as one not read yet, is decided when they come, so that hundreds then start closed. In a
    // database found by its name it goes by how many there are now.
    const ofMany = (kind: string, { count, matched }: FoundIn<unknown>): boolean | undefined => {
      const id = nodeId('folder', database.name, kind)
      if (!filtering && !startedClosed.current.has(id) && count > 0) startedClosed.current.set(id, count > MANY_TABLES)
      if (filtering) return whole && matched === 0 && count > MANY_TABLES
      return startedClosed.current.get(id)
    }
    const folders: Folder[] = [
      {
        kind: 'tables',
        label: 'Tables',
        total: totalOf('table'),
        found: tables,
        nodes: objects(tables),
        startsClosed: ofMany('tables', tables)
      },
      { kind: 'views', label: 'Views', total: totalOf('view'), found: views, nodes: objects(views) },
      {
        kind: 'macros',
        label: 'Macros',
        total: database.macros.length,
        found: macros,
        nodes: (of) => macros.listed.map((macro, index) => macroNode(database.name, macro, index + 1, of))
      },
      {
        kind: 'sequences',
        label: 'Sequences',
        total: database.sequences?.length ?? 0,
        found: sequences,
        nodes: (of) => sequences.listed.map((sequence, index) => sequenceNode(database.name, sequence, index + 1, of)),
        startsClosed: ofMany('sequences', sequences),
        ifAny: true
      },
      {
        kind: 'types',
        label: 'Types',
        total: database.types?.length ?? 0,
        found: types,
        nodes: (of) => types.listed.map((type, index) => typeNode(database.name, type, index + 1, of)),
        startsClosed: ofMany('types', types),
        ifAny: true
      },
      {
        // All but main, so that one just made is seen, which has nothing in it for the other folders to show it by.
        kind: 'schemas',
        label: 'Schemas',
        total: database.schemas?.length ?? 0,
        found: schemas,
        nodes: (of) => schemas.listed.map((schema, index) => schemaNode(database.name, schema, index + 1, of)),
        startsClosed: ofMany('schemas', schemas),
        ifAny: true
      }
    ]
    const shown = folders.filter((folder) => folder.found.count > 0 || (!partly && !folder.ifAny))
    return shown.map((folder, index) => {
      const id = nodeId('folder', database.name, folder.kind)
      const listed = folder.found.listed.length
      const rest = folder.found.count - listed
      const of = listed + (rest > 0 ? 1 : 0)
      return (
        <TreeNode
          key={folder.kind}
          id={id}
          depth={2}
          position={index + 1}
          of={shown.length}
          icon="folder"
          label={folder.label}
          detail={partly ? `${inWords(folder.found.count)} of ${inWords(folder.total)}` : inWords(folder.total)}
          menu={folderMenu}
          startsClosed={folder.startsClosed}
          {...common}
        >
          {/* Built only while it is open as well: closed, a folder of thousands costs nothing. */}
          {folder.found.count === 0 ? undefined : isOpen(id, folder.startsClosed) ? (
            <>
              {folder.nodes(of)}
              {rest > 0 && (
                <TreeNode
                  id={nodeId('rest', id)}
                  depth={3}
                  position={of}
                  of={of}
                  icon="none"
                  label={`${inWords(rest)} more. Type more of the name to find them.`}
                  {...common}
                />
              )}
            </>
          ) : null}
        </TreeNode>
      )
    })
  }

  /** What is under a database that could not be read, in place of folders that would look empty. */
  const problemNode = (database: string, problem: string): ReactNode => (
    <TreeNode
      id={nodeId('problem', database)}
      depth={2}
      position={1}
      of={1}
      icon="none"
      problem
      label={`Could not be read: ${problem.split('\n')[0]}`}
      title={problem}
      titleHasLabel
      {...common}
    />
  )

  // Those that could not be opened have nothing but their names to find them by.
  const missing = useMemo(
    () => (drawnFor === '' ? unavailable : unavailable.filter(({ name }) => databaseIsNamed(name, drawnFor))),
    [unavailable, drawnFor]
  )

  // The app renders again for every batch of rows a query sends. The tree is only built again
  // when what it shows has changed: for a catalog of thousands of tables it is a lot of work.
  const tree = useMemo(
    () => {
      const databases = found ?? catalog.map(everythingIn)
      return (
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
          {databases.map((each, index) => {
            const { database, startsClosed } = each
            const { problem } = database
            const details = [
              // Said in the tree and not only in the tooltip, as what is made in it goes when the app closes. "Not
              // saved" would contradict the message that a copy of it was just saved to a file.
              database.path === null ? 'in memory' : database.readOnly ? 'read-only' : '',
              // For when the database is closed, with the reason under it out of sight.
              problem === undefined ? '' : 'could not be read'
            ].filter((detail) => detail !== '')
            const place = database.path ?? 'In memory: what is in it is gone when the app closes. Right-click it to save it to a database file.'
            const sqlName = (): string => inSql(database.name)
            return (
              <TreeNode
                key={database.name}
                id={nodeId('database', database.name)}
                depth={1}
                position={index + 1}
                of={databases.length + missing.length}
                icon="database"
                label={database.name}
                detail={details.length > 0 ? details.join(', ') : undefined}
                title={problem === undefined ? place : `${place}\nCould not be read: ${problem}`}
                problem={problem !== undefined}
                startsClosed={startsClosed}
                sqlName={sqlName}
                menu={() => databaseMenu(database, sqlName)}
                {...common}
              >
                {problem === undefined ? folderNodes(each) : problemNode(database.name, problem)}
              </TreeNode>
            )
          })}
          {missing.map((database, index) => (
            <TreeNode
              key={database.path}
              id={nodeId('unavailable', database.path)}
              depth={1}
              position={databases.length + index + 1}
              of={databases.length + missing.length}
              icon="database"
              label={database.name}
              detail="not available"
              title={`${database.path}\n${database.error}`}
              menu={() => [
                { label: 'Try Again', run: () => act().retry(database) },
                { label: 'Forget', run: () => act().forget(database) },
                'separator',
                ...fileItems(database.path)
              ]}
              {...common}
            />
          ))}
        </TreeNode>
      )
    },
    // The menus and labels are made from these and from nothing else that changes.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [catalog, missing, found, nodes, engine.state, engine.version, engine.database]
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
  // What is found is shown from the top, and not from as far down or to the right as the tree was scrolled before. Once the box is
  // cleared, the row Tab stops at is brought into sight, which the keyboard may go back to. That is the one gone to last,
  // which may have been left out by what was typed since.
  useLayoutEffect(() => {
    const scroller = treeRef.current
    if (!scroller) return
    scroller.scrollTop = 0
    scroller.scrollLeft = 0
    const rows = Array.from(scroller.querySelectorAll<HTMLElement>('.tree-row'))
    const row = (id: string | null): HTMLElement | undefined => rows.find((each) => each.dataset.id === id)
    if (drawnFor !== '') {
      // The stop leaves a row that is not among those found, right after this.
      const stop = tabStop.current()
      if (stop !== null && !row(stop)) beforeFilter.current.push(stop)
      return
    }
    const before = row(tabStop.current()) ? undefined : beforeFilter.current.findLast((id) => row(id))
    if (before !== undefined) tabStop.move(before)
    ;(row(tabStop.current()) ?? rows[0])?.scrollIntoView({ block: 'nearest' })
  }, [drawnFor, tabStop])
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
    if (goingToTree.current && drawnFor === latestText.current.trim()) focusTree()
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [tree, tabStop])
  // Detach takes away the row it was chosen on, and a refresh the row of a table dropped. The arrow
  // keys carry on from the row in its place. Looked at as the menu closes too: a row can go while its
  // menu is open, and the menu has then nowhere to give the keyboard back to.
  useLayoutEffect(() => {
    if (hadFocus.current && standsIn.current && document.activeElement === document.body) goTo(keyboardRow.current)
  }, [tree, menu])

  // The catalog with a database just opened comes with the answer that it is, or a moment before or after.
  useLayoutEffect(() => {
    const scroller = treeRef.current
    if (showing === null || filtering || !scroller) return
    const id = nodeId('database', showing)
    const row = Array.from(scroller.querySelectorAll<HTMLElement>('.tree-row')).find((each) => each.dataset.id === id)
    if (!row) return
    setShowing(null)
    if (treeRef.current?.contains(document.activeElement)) row.focus({ preventScroll: true })
    else tabStop.move(id)
    // With the row above it still there, to show that there is more. Its tables come after it, and are what it is opened for.
    scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - row.offsetHeight
    scroller.scrollLeft = 0
  }, [tree, showing, filtering, tabStop])

  /** Puts the keyboard on the row it is on its way to. */
  const focusTree = (): void => {
    const to = goingToTree.current
    goingToTree.current = null
    const rows = Array.from(treeRef.current?.querySelectorAll<HTMLElement>('.tree-row') ?? [])
    const row = (id: string | null | undefined): HTMLElement | undefined => rows.find((each) => each.dataset.id === id)
    // What was found is listed in the folders; the rows above those only lead to it, unless a database was itself found.
    const atLevel = (level: string): HTMLElement | undefined => rows.find((each) => each.getAttribute('aria-level') === level)
    const wanted = to?.found ? ((found?.[0]?.whole && !found[0].startsClosed ? undefined : atLevel('4')) ?? atLevel('2')) : (row(tabStop.current()) ?? row(to?.id))
    goTo(wanted ?? rows[0])
  }
  /** Goes to the tree, once that shows what is asked for in the box, which it may not yet do. */
  const leaveFilter = (to: { found: boolean; id: string | null }, asked: string): void => {
    goingToTree.current = to
    if (drawnFor === asked.trim()) focusTree()
  }
  const onFilterKey = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    // While an input method is composing, these keys are its own.
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    if (event.key === 'Escape') {
      setText('')
      leaveFilter({ found: false, id: beforeFilter.current.at(-1) ?? null }, '')
    } else if (event.key === 'ArrowDown') leaveFilter({ found: text.trim() !== '', id: null }, text)
    else return
    event.preventDefault()
  }

  const focusFilter = (): void => {
    filterRef.current?.focus()
    filterRef.current?.select()
  }
  const showDatabase = (name: string): void => {
    setShowing(name)
    // What was looked for would leave it out, and so would a tree that is closed at its top.
    goingToTree.current = null
    setText('')
    const top = nodeId('connection')
    setChoices((prev) => (prev.get(top) === false ? withChoice(prev, top, true) : prev))
  }
  useImperativeHandle(ref, () => ({ focusFilter, showDatabase }), [])
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const mac = window.queryWorkshop.platform === 'darwin'
    const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
    if (!mod || event.altKey || event.shiftKey || letterOf(event.nativeEvent) !== 'f') return
    event.preventDefault()
    focusFilter()
  }

  const count = found?.reduce((sum, each) => sum + countFound(each), missing.length)
  const foundText =
    count === undefined ? '' : count === 0 ? '(no matches)' : `${inWords(count)} ${count === 1 ? 'match' : 'matches'}`

  return (
    <div
      className="explorer"
      ref={rootRef}
      onKeyDown={onKeyDown}
      // A press on its title, its scrollbar or below its rows takes the keyboard to the row Tab stops at. It would
      // otherwise be nowhere, and F5, which the user means for the tree, would run the script. A keyboard that is in
      // here already stays where it was, as in the box while what it found is scrolled. While the box leaves out the
      // row Tab stops at, the keyboard goes to the box: the first row, which the stop then falls back to, would be
      // taken for the one gone to last.
      tabIndex={-1}
      onFocus={(event) => {
        if (event.target !== event.currentTarget) return
        const from = event.relatedTarget
        const leftOut = tabStop.current() === null && (filtering || text.trim() !== '')
        const to =
          from instanceof HTMLElement && event.currentTarget.contains(from)
            ? from
            : leftOut
              ? filterRef.current
              : treeRef.current?.querySelector<HTMLElement>('.tree-row[tabindex="0"]')
        to?.focus({ preventScroll: true })
      }}
    >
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
          <button className="icon-button" title="Refresh (F5)" aria-label="Refresh Object Explorer" onClick={actions.refresh}>
            ⟳
          </button>
        </span>
      </div>
      <div className="explorer-filter">
        <input
          ref={filterRef}
          type="text"
          value={text}
          aria-label="Filter objects"
          aria-controls={treeId}
          placeholder="Filter objects"
          title={'Shows the databases, tables, views, macros, sequences, types and schemas with this in their names, and the tables and views with it in the name of a column, an index or a trigger. Names can have quotes, and dots between them, as in sales."Order Details"'}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            // Not while the tree still shows what was found for a text just cleared: the row is yet to be gone back to.
            if (text === '' && !filtering) {
              const stop = tabStop.current()
              beforeFilter.current = stop === null ? [] : [stop]
            }
            goingToTree.current = null
            setShowing(null)
            setText(event.target.value)
          }}
          onKeyDown={onFilterKey}
        />
        {text !== '' && (
          <button
            className="icon-button"
            title="Clear Filter"
            aria-label="Clear Filter"
            onClick={() => {
              setText('')
              filterRef.current?.focus()
            }}
          >
            ×
          </button>
        )}
      </div>
      {/* This and the status below are there also while they are empty: what then comes into one is read out. */}
      <div className="explorer-found" role="status">
        {foundText}
      </div>
      <div className={catalogProblem ? 'explorer-problem' : undefined} title={catalogProblem ?? undefined}>
        {catalogProblem && <span className="problem-mark" aria-hidden="true" />}
        <span className="explorer-problem-text" role="status">
          {catalogProblem ? `Not up to date: ${catalogProblem}` : ''}
        </span>
        {catalogProblem && (
          <button className="explorer-again" onClick={() => actions.refresh()}>
            Try Again
          </button>
        )}
      </div>
      <div
        className="explorer-tree"
        id={treeId}
        role="tree"
        aria-label="Object Explorer"
        ref={treeRef}
        onFocus={(event) => {
          keyboardRow.current = event.target
          standsIn.current = false
        }}
      >
        <div className="tree-rows">{tree}</div>
      </div>
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </div>
  )
}
