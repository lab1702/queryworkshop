// @vitest-environment happy-dom
// Object Explorer drawn by React: the box that filters it, typing to find a row, what is open from one
// launch to the next, names copied and dragged out of it, and what it says of a catalog it could not read.
/// <reference path="../src/renderer/src/env.d.ts" />
import { act, createElement, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CatalogDatabase, CatalogMacro, CatalogObject, Vocabulary } from '../src/shared/protocol'
import { nameInSql } from '../src/shared/names'
import { ObjectExplorer, typedTarget } from '../src/renderer/src/components/ObjectExplorer'
import type { DatabaseActions, ObjectExplorerHandle } from '../src/renderer/src/components/ObjectExplorer'
import { MOST_LISTED } from '../src/renderer/src/objectFilter'
import { loadOpenNodes, saveOpenNodes, withChoice } from '../src/renderer/src/openNodes'

const table = (name: string, columns: string[] = ['id'], schema = 'main'): CatalogObject => ({
  kind: 'table',
  schema,
  name,
  columns: columns.map((column) => ({ name: column, type: 'INTEGER', nullable: true }))
})
const view = (name: string): CatalogObject => ({ ...table(name), kind: 'view' })
const macro = (name: string): CatalogMacro => ({ schema: 'main', name, table: false, overloads: [[{ name: 'x', type: null }]] })
const database = (name: string, objects: CatalogObject[], more: Partial<CatalogDatabase> = {}): CatalogDatabase => ({
  name,
  path: name === 'memory' ? null : `C:/data/${name}.duckdb`,
  readOnly: false,
  objects,
  macros: [],
  ...more
})

const vocabulary: Vocabulary = {
  keywords: [
    { name: 'order', reserved: true },
    { name: 'abort', reserved: false }
  ],
  functions: [],
  types: [],
  help: [],
  settings: [],
  pragmas: []
}

type Props = Parameters<typeof ObjectExplorer>[0]

let root: Root | null = null
let host: HTMLElement
const copied = vi.fn<(text: string) => void>()
const actions = { refresh: vi.fn(), showInFolder: vi.fn(), scriptPart: vi.fn(), detach: vi.fn() } as unknown as DatabaseActions

const shop = (): CatalogDatabase =>
  database(
    'shop',
    [table('customers', ['id', 'full name']), table('Orders', ['id', 'customer_id']), table('order', [], 'sales'), view('recent_orders')],
    { macros: [macro('order_total')] }
  )
let given: Props

function draw(props: Partial<Props> = {}): void {
  given = { ...given, ...props }
  root ??= createRoot(host)
  act(() => root!.render(createElement(ObjectExplorer, given)))
}

/** Takes the page away and starts it again, as the next launch does. */
function relaunch(props: Partial<Props> = {}): void {
  act(() => root!.unmount())
  root = null
  draw(props)
}

const rows = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.tree-row')]
const labels = (): string[] => rows().map((row) => row.querySelector('.tree-label')!.textContent!)
const row = (label: string): HTMLElement => {
  const found = rows().find((each) => each.querySelector('.tree-label')!.textContent === label)
  if (!found) throw new Error(`No row ${label} among ${labels().join(', ')}`)
  return found
}
const detail = (label: string): string | undefined => row(label).querySelector('.tree-detail')?.textContent ?? undefined
const focused = (): string | null => document.activeElement?.querySelector('.tree-label')?.textContent ?? null
const box = (): HTMLInputElement => host.querySelector<HTMLInputElement>('input[aria-label="Filter objects"]')!
const says = (): string => host.querySelector('.explorer-found[role="status"]')!.textContent!

/** Sends a key to what has the keyboard. Returns whether its default was prevented. */
function press(key: string, held: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...held })
  act(() => void document.activeElement!.dispatchEvent(event))
  return event.defaultPrevented
}
const type = (text: string): void => [...text].forEach((letter) => press(letter))
const click = (element: Element): void => act(() => void element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
function filter(text: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box(), text)
    box().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
function menuItems(label: string): HTMLElement[] {
  act(() => void row(label).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
  return [...host.querySelectorAll<HTMLElement>('[role="menuitem"]')]
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  localStorage.clear()
  copied.mockClear()
  vi.mocked(actions.refresh).mockClear()
  vi.mocked(actions.showInFolder).mockClear()
  vi.mocked(actions.scriptPart).mockClear()
  vi.mocked(actions.detach).mockClear()
  window.queryWorkshop = { platform: 'win32', copyText: copied } as unknown as typeof window.queryWorkshop
  host = document.body.appendChild(document.createElement('div'))
  given = {
    engine: { state: 'ready', version: '1.2.3', database: 'memory' },
    catalog: [database('memory', [table('people'), table('pets'), table('tasks')]), shop()],
    unavailable: [{ name: 'gone', path: '/tmp/gone.duckdb', readOnly: false, error: 'No such file' }],
    actions,
    vocabulary,
    currentDatabase: 'memory'
  }
})
afterEach(() => {
  act(() => root?.unmount())
  root = null
  host.remove()
})

describe('the filter box of Object Explorer', () => {
  it('shows what has the text in its name, whatever the case, under open parents, and hides the rest', () => {
    draw()
    filter('ORDERS')
    expect(labels()).toEqual(['Local (DuckDB 1.2.3)', 'shop', 'Tables', 'main.Orders', 'Views', 'main.recent_orders'])
    expect(says()).toBe('2 matches')
    expect(detail('Tables')).toBe('1 of 3')
    expect(row('shop').getAttribute('aria-setsize')).toBe('1')
    expect(row('Views').getAttribute('aria-posinset')).toBe('2')
  })

  it('shows what it finds from the top, however far down or to the right the tree was scrolled', () => {
    draw()
    const tree = host.querySelector<HTMLElement>('[role="tree"]')!
    for (const text of ['p', 'pe', 'people', '']) {
      tree.scrollTop = 400
      tree.scrollLeft = 200
      filter(text)
      expect([tree.scrollTop, tree.scrollLeft], text).toEqual([0, 0])
    }
  })

  it('looks in every database, and in macros', () => {
    draw()
    filter('p')
    expect(labels()).toContain('main.people')
    filter('total')
    expect(labels()).toEqual(['Local (DuckDB 1.2.3)', 'shop', 'Macros', 'main.order_total'])
    expect(says()).toBe('1 match')
  })

  it('takes a name with its schema, and does not find everything by the schema main', () => {
    draw()
    filter('sales.o')
    expect(labels()).toContain('sales.order')
    expect(says()).toBe('1 match')
    filter('sal')
    expect(labels()).toContain('sales.order')
    filter('main.pe')
    expect(labels().slice(3)).toEqual(['main.people', 'main.pets'])
    // In "main", but in none of the names.
    filter('ain')
    expect(says()).toBe('(no matches)')
  })

  it('finds a table by its columns, shows those of them, and puts it after the ones found by name', () => {
    draw()
    filter('customer')
    expect(labels()).toEqual(['Local (DuckDB 1.2.3)', 'shop', 'Tables', 'main.customers', 'main.Orders', 'customer_id'])
    expect(row('main.customers').getAttribute('aria-expanded')).toBe('false')
    expect(row('main.Orders').getAttribute('aria-expanded')).toBe('true')
  })

  it('says politely that nothing was found', () => {
    draw()
    expect(says()).toBe('')
    filter('nowhere')
    expect(says()).toBe('(no matches)')
    expect(labels()).toEqual(['Local (DuckDB 1.2.3)'])
  })

  it('opens what was closed only for as long as it filters, and keeps nothing opened meanwhile', () => {
    draw()
    click(row('memory'))
    const before = labels()
    expect(before).not.toContain('main.people')
    filter('people')
    expect(labels()).toContain('main.people')
    click(row('main.people'))
    expect(labels()).toContain('id')
    filter('')
    expect(labels()).toEqual(before)
    click(row('memory'))
    expect(row('main.people').getAttribute('aria-expanded')).toBe('false')
  })

  it('is cleared by its button, which leaves the keyboard in the box', () => {
    draw()
    expect(host.querySelector('[aria-label="Clear Filter"]')).toBeNull()
    filter('people')
    click(host.querySelector('[aria-label="Clear Filter"]')!)
    expect(box().value).toBe('')
    expect(document.activeElement).toBe(box())
    expect(labels()).toContain('main.customers')
  })

  it('is gone to with Ctrl+F from the tree, and left for the first thing found with Down', () => {
    draw()
    act(() => row('main.pets').focus())
    expect(press('f', { ctrlKey: true, code: 'KeyF' })).toBe(true)
    expect(document.activeElement).toBe(box())
    filter('order')
    press('ArrowDown')
    expect(focused()).toBe('main.Orders')
  })

  it('is gone to with Cmd+F on macOS, where Ctrl+F is another key', () => {
    window.queryWorkshop = { ...window.queryWorkshop, platform: 'darwin' }
    draw()
    act(() => row('main.pets').focus())
    press('f', { ctrlKey: true, code: 'KeyF' })
    expect(focused()).toBe('main.pets')
    press('f', { metaKey: true, code: 'KeyF' })
    expect(document.activeElement).toBe(box())
  })

  it('is cleared by Escape, which goes back to the row the keyboard was on', () => {
    draw()
    act(() => row('main.pets').focus())
    press('f', { ctrlKey: true, code: 'KeyF' })
    filter('order')
    press('Escape')
    expect(box().value).toBe('')
    expect(focused()).toBe('main.pets')
    expect(labels()).toContain('main.people')
  })

  it('can be gone to from outside', () => {
    const ref = createRef<ObjectExplorerHandle>()
    draw({ ref })
    act(() => ref.current!.focusFilter())
    expect(document.activeElement).toBe(box())
  })

  it('lists no more than so many rows of a folder, those found by name first, and says how many there are', () => {
    const many = Array.from({ length: 2000 }, (_each, index) => table(`t${index}`, ['order_id']))
    draw({ catalog: [database('memory', [...many, table('orders')])] })
    filter('order')
    const shown = labels()
    expect(says()).toBe('2,001 matches')
    expect(shown[3]).toBe('main.orders')
    expect(shown.length).toBeLessThan(MOST_LISTED + 10)
    const tables = shown.filter((label) => label.startsWith('main.')).length
    expect(shown.at(-1)).toBe(`${(2001 - tables).toLocaleString('en-US')} more. Type more of the name to find them.`)
  })

  it('goes by the new catalog when that arrives', () => {
    draw()
    filter('new_one')
    expect(says()).toBe('(no matches)')
    draw({ catalog: [database('memory', [table('new_one')])] })
    expect(labels()).toContain('main.new_one')
  })
})

describe('what Object Explorer shows of a database beyond its tables', () => {
  const orders: CatalogObject = {
    ...table('orders', [], 'sales'),
    comment: 'One row for each order',
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true, comment: 'Counted by order_ids' },
      { name: 'customer', type: 'INTEGER', nullable: true, references: [{ schema: 'sales', name: 'customers' }, { schema: 'main', name: 'people' }] },
      { name: 'tax', type: 'DOUBLE', nullable: true, generated: true }
    ],
    triggers: [{ name: 'On Insert', when: 'AFTER INSERT', sql: 'CREATE TRIGGER "On Insert" AFTER INSERT ON orders FOR EACH STATEMENT SELECT 1;' }],
    indexes: [
      { name: 'by_customer', unique: false, on: ['customer', '(tax + 1)'], comment: 'For the monthly report' },
      { name: 'by_tax', unique: true, on: [] }
    ]
  }
  const rich = (): CatalogDatabase =>
    database('shop', [orders, table('customers', ['id'], 'sales')], {
      sequences: [{ schema: 'main', name: 'order_ids', start: '100', increment: '5', comment: 'For orders' }],
      types: [{ schema: 'main', name: 'mood', definition: "ENUM('sad', 'ok')", comment: 'How it is' }],
      schemas: ['fresh', 'sales'],
      macros: [{ ...macro('vat'), comment: 'In percent' }]
    })

  it('says of a column which keys it is in, and that it is generated, before its type', () => {
    draw({ catalog: [rich()] })
    click(row('sales.orders'))
    expect(detail('id')).toBe('PK, INTEGER, not null')
    expect(detail('customer')).toBe('FK -> sales.customers, FK -> main.people, INTEGER, null')
    expect(detail('tax')).toBe('generated, DOUBLE, null')
  })

  it('says that a column is unique, and has its default and its constraints in its tooltip', () => {
    const columns = [
      { name: 'code', type: 'VARCHAR', nullable: true, unique: true as const },
      { name: 'total', type: 'INTEGER', nullable: true, comment: 'In euros', default: '5', constraints: ['CHECK (total > 0)', 'UNIQUE (id, total)'] }
    ]
    draw({ catalog: [database('shop', [{ ...table('orders'), columns }])] })
    click(row('main.orders'))
    expect(detail('code')).toBe('unique, VARCHAR, null')
    expect(row('total').getAttribute('title')).toBe('In euros\nDEFAULT 5\nCHECK (total > 0)\nUNIQUE (id, total)')
  })

  it('says of a sequence where it starts and by how much it goes on, and of a type what it is made of', () => {
    draw({ catalog: [rich()] })
    expect(detail('main.order_ids')).toBe('start 100, increment 5')
    expect(detail('main.mood')).toBe("ENUM('sad', 'ok')")
  })

  it('says so where DuckDB does not list the columns of a view', () => {
    draw({ catalog: [database('shop', [{ ...view('old'), columns: [] }])] })
    click(row('main.old'))
    expect(labels().slice(labels().indexOf('main.old'))).toEqual(['main.old', 'DuckDB does not list its columns', 'Macros', 'gone'])
  })

  it('has comments as tooltips', () => {
    draw({ catalog: [rich()] })
    click(row('sales.orders'))
    const said = ['sales.orders', 'id', 'customer', 'by_customer', 'main.order_ids', 'main.vat', 'main.mood'].map((label) => row(label).getAttribute('title'))
    expect(said).toEqual(['One row for each order', 'Counted by order_ids', null, 'For the monthly report', 'For orders', 'In percent', 'How it is'])
    expect(row('On Insert').getAttribute('title')).toContain('CREATE TRIGGER')
  })

  it('has the whole text of a row that is cut off in its tooltip, before the comment, and not once it fits', () => {
    draw({ catalog: [rich(), { ...database('locked', []), problem: 'It is locked' }] })
    click(row('sales.orders'))
    // Nothing has a size here: the tree is given one, and every text an end of its own.
    const tree = host.querySelector<HTMLElement>('[role="tree"]')!
    let width = 100
    Object.defineProperty(tree, 'clientWidth', { get: () => width })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, this.closest('.tree-row') ? 300 : width, 20)
    })
    const tooltip = (label: string): string | null => {
      act(() => void row(label).dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
      return row(label).getAttribute('title')
    }
    expect(tooltip('id')).toBe('id (PK, INTEGER, not null)\nCounted by order_ids')
    expect(tooltip('customer')).toBe('customer (FK -> sales.customers, FK -> main.people, INTEGER, null)')
    expect(tooltip('main.vat')).toBe('main.vat\nIn percent')
    // What could not be read, and why, is all there already.
    expect(tooltip('Could not be read: It is locked')).toBe('It is locked')
    width = 400
    act(() => void document.body.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
    expect(tooltip('id')).toBe('Counted by order_ids')
    expect(tooltip('customer')).toBeNull()
    vi.restoreAllMocks()
  })

  it('has folders of indexes and triggers under a table with any, after its columns', () => {
    draw({ catalog: [rich()] })
    click(row('sales.customers'))
    expect(labels()).not.toContain('Indexes')
    expect(labels()).not.toContain('Triggers')
    click(row('sales.orders'))
    expect(labels().slice(labels().indexOf('tax'), labels().indexOf('tax') + 6)).toEqual(['tax', 'Indexes', 'by_customer', 'by_tax', 'Triggers', 'On Insert'])
    expect(['aria-level', 'aria-posinset', 'aria-setsize'].map((name) => row('Indexes').getAttribute(name))).toEqual(['5', '4', '5'])
    expect(['aria-posinset', 'aria-setsize'].map((name) => row('Triggers').getAttribute(name))).toEqual(['5', '5'])
    expect(row('tax').getAttribute('aria-setsize')).toBe('5')
    expect(detail('On Insert')).toBe('AFTER INSERT')
    expect(detail('by_customer')).toBe('on customer, (tax + 1)')
    expect(detail('by_tax')).toBe('unique')
    click(row('Indexes'))
    expect(labels()).not.toContain('by_tax')
  })

  it('has folders of sequences, types and schemas only in a database with any', () => {
    draw({ catalog: [database('memory', []), rich()] })
    expect(labels()).toEqual([
      'Local (DuckDB 1.2.3)',
      ...['memory', 'Tables', 'Views', 'Macros'],
      ...['shop', 'Tables', 'sales.orders', 'sales.customers', 'Views', 'Macros', 'main.vat', 'Sequences', 'main.order_ids', 'Types', 'main.mood', 'Schemas', 'fresh', 'sales'],
      'gone'
    ])
  })

  it('starts a folder of hundreds of sequences closed, as one of tables', () => {
    const sequences = Array.from({ length: 101 }, (_each, index) => ({ schema: 'main', name: `s${index}`, start: '1', increment: '1' }))
    draw({ catalog: [database('memory', [], { sequences, schemas: ['one'] })] })
    expect(row('Sequences').getAttribute('aria-expanded')).toBe('false')
    expect(row('Schemas').getAttribute('aria-expanded')).toBe('true')
    draw({ catalog: [database('memory', [], { sequences: sequences.slice(0, 3) })] })
    expect(row('Sequences').getAttribute('aria-expanded')).toBe('false')
  })

  it.each([
    ['by_customer', 'shop.sales.by_customer'],
    ['main.order_ids', 'shop.main.order_ids'],
    ['main.mood', 'shop.main.mood'],
    ['On Insert', '"On Insert"'],
    ['fresh', 'shop.fresh']
  ])('copies and drags the name of %s', (label, name) => {
    draw({ catalog: [rich()] })
    click(row('sales.orders'))
    const items = menuItems(label)
    expect(items.map((each) => each.textContent)).toEqual(['Script as CREATE', 'Script as DROP', 'Copy Name'])
    click(items[2])
    expect(copied.mock.calls).toEqual([[name]])
    const setData = vi.fn()
    const event = Object.assign(new Event('dragstart', { bubbles: true, cancelable: true }), { dataTransfer: { setData, setDragImage: () => {} } })
    act(() => void row(label).dispatchEvent(event))
    expect(setData.mock.calls).toEqual([['text/plain', name]])
  })

  it('names a schema alone in the query window that is in its database', () => {
    draw({ catalog: [rich()], currentDatabase: 'shop' })
    click(menuItems('fresh').at(-1)!)
    expect(copied.mock.calls).toEqual([['fresh']])
  })

  it.each([
    ['by_customer', { kind: 'index', schema: 'sales', name: 'by_customer' }],
    ['On Insert', { kind: 'trigger', schema: 'sales', name: 'On Insert', table: 'orders' }],
    ['main.order_ids', { kind: 'sequence', schema: 'main', name: 'order_ids' }],
    ['main.mood', { kind: 'type', schema: 'main', name: 'mood' }],
    ['fresh', { kind: 'schema', schema: 'fresh', name: 'fresh' }]
  ])('scripts %s from its menu', (label, part) => {
    draw({ catalog: [rich()] })
    click(row('sales.orders'))
    click(menuItems(label)[0])
    click(menuItems(label)[1])
    expect(vi.mocked(actions.scriptPart).mock.calls).toEqual([
      ['create', 'shop', part],
      ['drop', 'shop', part]
    ])
  })

  it('is found by the filter: a table by its indexes and triggers, and sequences, types and schemas by their names', () => {
    draw({ catalog: [rich()] })
    filter('by_cust')
    expect(labels().slice(1)).toEqual(['shop', 'Tables', 'sales.orders', 'Indexes', 'by_customer'])
    expect(says()).toBe('1 match')
    filter('on ins')
    expect(labels().slice(1)).toEqual(['shop', 'Tables', 'sales.orders', 'Triggers', 'On Insert'])
    filter('mood')
    expect(labels().slice(1)).toEqual(['shop', 'Types', 'main.mood'])
    filter('order_id')
    expect(labels().slice(1)).toEqual(['shop', 'Sequences', 'main.order_ids'])
    filter('FRE')
    expect(labels().slice(1)).toEqual(['shop', 'Schemas', 'fresh'])
    expect(detail('Schemas')).toBe('1 of 2')
    // Found by its own name, it has all it has, once it is opened.
    filter('orders')
    click(row('sales.orders'))
    expect(labels()).toEqual(expect.arrayContaining(['id', 'Indexes', 'by_tax']))
  })
})

describe('the current row of Object Explorer', () => {
  const current = (): (string | null)[] =>
    rows().filter((each) => each.getAttribute('aria-selected') === 'true').map((each) => each.querySelector('.tree-label')!.textContent)

  it('is the one the keyboard was on last, also while its menu is open or the keyboard is elsewhere', () => {
    draw()
    expect(current()).toEqual([])
    act(() => row('main.pets').focus())
    expect(current()).toEqual(['main.pets'])
    press('ArrowDown')
    expect(current()).toEqual(['main.tasks'])
    menuItems('main.people')
    expect(document.activeElement!.getAttribute('role')).toBe('menuitem')
    expect(current()).toEqual(['main.people'])
    press('Escape')
    act(() => box().focus())
    expect(current()).toEqual(['main.people'])
    // Its row gone, no other is taken for it.
    draw({ catalog: [shop()] })
    expect(current()).toEqual([])
  })

  it('is marked again once a filter that left it out is cleared, in whatever way, unless another was gone to', () => {
    draw()
    act(() => row('main.pets').focus())
    act(() => box().focus())
    const clear = (): void => click(host.querySelector('[aria-label="Clear Filter"]')!)
    for (const cleared of [clear, () => filter('')]) {
      filter('order')
      filter('zz')
      expect(current()).toEqual([])
      cleared()
      expect(current()).toEqual(['main.pets'])
      expect(row('main.pets').tabIndex).toBe(0)
    }
    filter('order')
    act(() => row('main.Orders').focus())
    clear()
    expect(current()).toEqual(['main.Orders'])
    // Also one that was gone to among the things found, and then left out in its turn.
    filter('pets')
    act(() => row('main.pets').focus())
    act(() => box().focus())
    filter('zz')
    clear()
    expect(current()).toEqual(['main.pets'])
  })

  it('is the one before it where the last one, left out in its turn, is not there without the filter either', () => {
    draw()
    act(() => row('main.pets').focus())
    act(() => box().focus())
    // A column that is found is shown under its table, which is closed again without the filter.
    filter('full')
    act(() => row('full name').focus())
    act(() => box().focus())
    filter('fullest')
    expect(current()).toEqual([])
    click(host.querySelector('[aria-label="Clear Filter"]')!)
    expect(labels()).not.toContain('full name')
    expect(current()).toEqual(['main.pets'])
  })

  it('is not lost to a press on the title or the scrollbar, which leaves a keyboard in here where it was', () => {
    draw()
    const editor = document.body.appendChild(document.createElement('input'))
    // As the browser does for a press on what cannot have the keyboard itself.
    const pressTitle = (): void => act(() => host.querySelector<HTMLElement>('.explorer')!.focus())
    act(() => row('main.pets').focus())
    act(() => box().focus())
    pressTitle()
    expect(document.activeElement).toBe(box())
    filter('order')
    pressTitle()
    expect(document.activeElement).toBe(box())
    // From elsewhere it comes to the box while the row is left out, and to the row again after that.
    act(() => editor.focus())
    pressTitle()
    expect(document.activeElement).toBe(box())
    expect(current()).toEqual([])
    click(host.querySelector('[aria-label="Clear Filter"]')!)
    expect(current()).toEqual(['main.pets'])
    act(() => editor.focus())
    pressTitle()
    expect(focused()).toBe('main.pets')
    editor.remove()
  })
})

describe('the filter box and databases', () => {
  it('finds a database by its name and shows what is in it as it is otherwise', () => {
    draw()
    const before = labels()
    filter('shop')
    expect(labels()).toEqual([before[0], ...before.slice(before.indexOf('shop'), before.indexOf('gone'))])
    expect(says()).toBe('1 match')
    expect(detail('Tables')).toBe('3')
    act(() => box().focus())
    press('ArrowDown')
    expect(focused()).toBe('shop')
  })

  it('has one row for a database that only a part of the name is typed of, which opens', () => {
    draw()
    filter('memo')
    expect(labels()).toEqual(['Local (DuckDB 1.2.3)', 'memory'])
    act(() => box().focus())
    press('ArrowDown')
    expect(focused()).toBe('memory')
    press('ArrowRight')
    expect(labels()).toContain('main.people')
  })

  it('finds one that could not be opened as well', () => {
    draw()
    filter('gone')
    expect(labels()).toEqual(['Local (DuckDB 1.2.3)', 'gone'])
    expect(says()).toBe('1 match')
    filter('orders')
    expect(labels()).not.toContain('gone')
  })

  it('starts a folder of hundreds of tables closed in a database found by its name', () => {
    draw({ catalog: [database('big', Array.from({ length: 153 }, (_each, index) => table(`t${index}`)))] })
    filter('big')
    expect(labels().slice(1)).toEqual(['big', 'Tables', 'Views', 'Macros'])
    expect(detail('Tables')).toBe('153')
  })

  it('finds a table by the name the tree itself copies', () => {
    draw()
    act(() => row('sales.order').focus())
    press('c', { ctrlKey: true, code: 'KeyC' })
    filter(String(copied.mock.calls[0][0]))
    expect(labels().slice(1)).toEqual(['shop', 'Tables', 'sales.order'])
  })
})

describe('the folders of Object Explorer', () => {
  it('say how many are in them, and how many of those were found', () => {
    draw()
    expect(['Tables', 'Views', 'Macros'].map(detail)).toEqual(['3', '0', '0'])
    draw({ catalog: [database('big', Array.from({ length: 1530 }, (_each, index) => table(`t${index}`)))] })
    expect(detail('Tables')).toBe('1,530')
    filter('t152')
    expect(detail('Tables')).toBe('11 of 1,530')
  })

  it('have nothing to open where nothing is in them, for the mouse, the keyboard and a screen reader', () => {
    draw({ catalog: [database('memory', [])] })
    const tables = row('Tables')
    expect(tables.hasAttribute('aria-expanded')).toBe(false)
    expect(tables.querySelector('.tree-caret path')).toBeNull()
    const before = labels()
    click(tables)
    act(() => tables.focus())
    for (const key of ['Enter', ' ', 'ArrowRight']) press(key)
    expect(focused()).toBe('Tables')
    press('ArrowLeft')
    expect(focused()).toBe('memory')
    expect(labels()).toEqual(before)
    // With the first table it is open, as it would have been.
    draw({ catalog: [database('memory', [table('people')])] })
    expect(row('Tables').getAttribute('aria-expanded')).toBe('true')
    expect(labels()).toContain('main.people')
  })

  it('have another arrow open than closed', () => {
    draw()
    const arrow = (): string => row('Tables').querySelector('.tree-caret path')!.getAttribute('d')!
    const open = arrow()
    click(row('Tables'))
    expect(arrow()).not.toBe(open)
  })

  it('have a menu with Refresh', () => {
    draw()
    const items = menuItems('Tables')
    expect(items.map((each) => each.textContent)).toEqual(['Refresh'])
    click(items[0])
    expect(actions.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('the file of a database', () => {
  it.each([
    ['shop', 'C:/data/shop.duckdb'],
    ['gone', '/tmp/gone.duckdb']
  ])('is copied and shown from the menu of %s', (label, path) => {
    draw()
    const item = (text: string): HTMLElement => menuItems(label).find((each) => each.textContent === text)!
    click(item('Copy Full Path'))
    expect(copied.mock.calls).toEqual([[path]])
    click(item('Open Containing Folder'))
    expect(vi.mocked(actions.showInFolder).mock.calls).toEqual([[path]])
  })

  it('is not there for one in memory, and is in no folder where it is an address', () => {
    draw({ catalog: [database('memory', []), database('remote', [], { path: 'https://example.com/a.duckdb' })] })
    const items = (label: string): (string | null)[] => {
      const found = menuItems(label).map((each) => each.textContent)
      press('Escape')
      return found
    }
    expect(items('memory')).not.toContain('Copy Full Path')
    expect(items('remote').slice(-3)).toEqual(['Copy Name', 'Copy Full Path', 'Refresh'])
  })
})

describe('the menu of a database', () => {
  const items = (label: string): (string | null)[] => {
    const found = menuItems(label).map((each) => each.textContent)
    press('Escape')
    return found
  }

  it('has Refresh last, and Detach for all but the database of the session itself', () => {
    draw({ catalog: [database('memory', []), database('scratch', [], { path: null }), database('shop', [])] })
    for (const label of ['memory', 'scratch', 'shop']) expect(items(label).at(-1)).toBe('Refresh')
    expect(items('memory').filter((item) => item?.includes('Detach'))).toEqual([])
    expect(items('scratch')).toEqual(['New Query', 'Save to Database File…', 'Detach', 'Copy Name', 'Refresh'])
    expect(items('shop')).toContain('Detach (Release File)')
    click(menuItems('scratch').find((each) => each.textContent === 'Detach')!)
    expect(vi.mocked(actions.detach).mock.calls).toEqual([['scratch']])
  })
})

describe('a database that was just opened', () => {
  const handle = createRef<ObjectExplorerHandle>()
  const marked = (): (string | null)[] =>
    rows().filter((each) => each.getAttribute('aria-selected') === 'true').map((each) => each.querySelector('.tree-label')!.textContent)
  /** Rows of 20 pixels under each other, in a tree that is as high as 5 of them. */
  const laidOut = (): HTMLElement => {
    const tree = host.querySelector<HTMLElement>('[role="tree"]')!
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(20)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const at = rows().indexOf(this)
      return at < 0 ? new DOMRect(0, 0, 100, 100) : new DOMRect(0, at * 20 - tree.scrollTop, 100, 20)
    })
    return tree
  }
  const show = (name: string): void => act(() => handle.current!.showDatabase(name))

  afterEach(() => void vi.restoreAllMocks())

  it('is marked with its row near the top of the tree as soon as it is there, and the keyboard is left where it was', () => {
    const many = database('memory', Array.from({ length: 30 }, (_each, index) => table(`t${index}`)))
    draw({ catalog: [many], ref: handle })
    const tree = laidOut()
    const editor = document.body.appendChild(document.createElement('textarea'))
    editor.focus()
    show('shop')
    expect(marked()).toEqual([])
    draw({ catalog: [many, database('shop', [table('orders')])], ref: handle })
    expect(marked()).toEqual(['shop'])
    expect(tree.scrollTop).toBe((labels().indexOf('shop') - 1) * 20)
    expect(document.activeElement).toBe(editor)
    // Once: the next catalog leaves the tree where the user has it.
    tree.scrollTop = 0
    draw({ catalog: [many, database('shop', [])], ref: handle })
    expect(tree.scrollTop).toBe(0)
    editor.remove()
  })

  it('is shown also where the filter or a tree closed at its top left it out', () => {
    draw({ ref: handle })
    click(row('Local (DuckDB 1.2.3)'))
    filter('people')
    show('shop')
    expect(box().value).toBe('')
    expect(marked()).toEqual(['shop'])
  })

  it('takes the keyboard along where that is on another row', () => {
    draw({ ref: handle })
    act(() => row('main.people').focus())
    show('shop')
    expect(document.activeElement).toBe(row('shop'))
  })
})

describe('Script as CREATE OR REPLACE', () => {
  it('is in the menus of views and macros right after Script as CREATE, and not in that of a table', () => {
    draw()
    const items = (label: string): (string | null)[] => {
      const found = menuItems(label).map((each) => each.textContent)
      press('Escape')
      return found
    }
    for (const label of ['main.recent_orders', 'main.order_total']) {
      const all = items(label)
      expect(all[all.indexOf('Script as CREATE') + 1]).toBe('Script as CREATE OR REPLACE')
    }
    expect(items('main.people')).not.toContain('Script as CREATE OR REPLACE')
  })
})

describe('Refresh in Object Explorer', () => {
  it('shows its key on the button and in the menu', () => {
    draw()
    expect(host.querySelector('[aria-label="Refresh Object Explorer"]')!.getAttribute('title')).toBe('Refresh (F5)')
    const refresh = menuItems('Local (DuckDB 1.2.3)').at(-1)!
    expect([refresh.textContent, refresh.getAttribute('aria-keyshortcuts')]).toEqual(['Refresh', 'F5'])
  })
})

describe('typing to find a row of Object Explorer', () => {
  it('finds the next name that starts so, going round, and steps on with the same letter', () => {
    const names = ['Local', 'memory', 'Tables', 'people', 'pets', 'tasks']
    expect(typedTarget(names, 0, 'p')).toBe(3)
    expect(typedTarget(names, 3, 'p')).toBe(4)
    expect(typedTarget(names, 4, 'pp')).toBe(3)
    // More letters stay on the row as long as it is one of those meant.
    expect(typedTarget(names, 3, 'pe')).toBe(3)
    expect(typedTarget(names, 3, 'PET')).toBe(4)
    expect(typedTarget(names, 5, 't')).toBe(2)
    expect(typedTarget(names, 5, 'ta')).toBe(5)
    expect(typedTarget(names, 0, 'x')).toBe(-1)
    // The only one there is.
    expect(typedTarget(names, 1, 'm')).toBe(1)
  })

  it('goes by the name without its schema, and by the whole label too', () => {
    draw()
    act(() => rows()[0].focus())
    type('pe')
    expect(focused()).toBe('main.people')
    type('t')
    expect(focused()).toBe('main.pets')
  })

  it('takes a name typed with its schema', () => {
    draw()
    act(() => rows()[0].focus())
    type('sales.o')
    expect(focused()).toBe('sales.order')
  })

  it('starts again after a pause', () => {
    draw()
    act(() => rows()[0].focus())
    const at = (key: string, timeStamp: number): void => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      Object.defineProperty(event, 'timeStamp', { value: timeStamp })
      act(() => void document.activeElement!.dispatchEvent(event))
    }
    at('p', 5000)
    at('e', 5300)
    expect(focused()).toBe('main.people')
    at('t', 9000)
    expect(focused()).toBe('main.tasks')
  })

  it('leaves keys held with a modifier alone', () => {
    draw()
    act(() => rows()[0].focus())
    for (const held of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      expect(press('p', held)).toBe(false)
      expect(focused()).toBe('Local (DuckDB 1.2.3)')
    }
  })

  it('opens and closes a node with a space, but not one in the middle of a name', () => {
    draw({ catalog: [database('memory', [table('my cats'), table('my table')])] })
    act(() => row('memory').focus())
    press(' ')
    expect(labels()).not.toContain('Tables')
    press(' ')
    expect(labels()).toContain('Tables')
    type('my t')
    expect(focused()).toBe('main.my table')
    expect(row('main.my table').getAttribute('aria-expanded')).toBe('false')
  })
})

describe('what is open in Object Explorer', () => {
  it('is as it was at the next launch, also before the databases are there again', () => {
    draw()
    click(row('main.people'))
    click(row('shop'))
    const before = labels()
    relaunch({ catalog: [] })
    // The databases come back one after the other.
    draw({ catalog: [database('memory', [table('people'), table('pets'), table('tasks')])] })
    draw({ catalog: [database('memory', [table('people'), table('pets'), table('tasks')]), shop()] })
    expect(labels()).toEqual(before)
    expect(row('main.people').getAttribute('aria-expanded')).toBe('true')
    expect(row('shop').getAttribute('aria-expanded')).toBe('false')
  })

  it('is kept for a database that is gone at one launch and back at the next', () => {
    draw()
    click(row('shop'))
    relaunch({ catalog: [database('memory', [table('people')])] })
    click(row('memory'))
    relaunch({ catalog: [database('memory', [table('people')]), shop()] })
    expect(row('shop').getAttribute('aria-expanded')).toBe('false')
    expect(row('memory').getAttribute('aria-expanded')).toBe('false')
  })

  it.each(['', '{', 'null', '{"a":1}', '[1,null,["x"],[3,true],["[\\"database\\",\\"memory\\"]",0]]'])('starts afresh from storage that holds %j', (text) => {
    localStorage.setItem('queryworkshop.explorerNodes', text)
    draw()
    expect(labels()).toContain('main.people')
  })

  it('does not need storage', () => {
    const full = vi.fn(() => {
      throw new Error('full')
    })
    vi.stubGlobal('localStorage', { getItem: full, setItem: full })
    draw()
    click(row('shop'))
    expect(row('shop').getAttribute('aria-expanded')).toBe('false')
    // Read from once, and written to once.
    expect(full).toHaveBeenCalledTimes(2)
    vi.unstubAllGlobals()
  })

  it('keeps the latest choices when there are more than there is room for', () => {
    let nodes = loadOpenNodes()
    for (let index = 0; index < 5000; index++) nodes = withChoice(nodes, `["object","memory","table","main","t${index}"]`, true)
    // Chosen again, the first is among the latest.
    nodes = withChoice(nodes, '["object","memory","table","main","t0"]', false)
    saveOpenNodes(nodes)
    const kept = loadOpenNodes()
    expect(localStorage.getItem('queryworkshop.explorerNodes')!.length).toBeLessThanOrEqual(100_000)
    expect(kept.size).toBeGreaterThan(1000)
    expect(kept.get('["object","memory","table","main","t0"]')).toBe(false)
    expect(kept.get('["object","memory","table","main","t4999"]')).toBe(true)
    expect(kept.has('["object","memory","table","main","t1"]')).toBe(false)
  })

  const many = (count: number): CatalogDatabase[] => [database('memory', Array.from({ length: count }, (_each, index) => table(`t${index}`)))]

  it('leaves out the tables when there are more than a hundred, until the user opens the folder', () => {
    draw({ catalog: many(101) })
    expect(row('Tables').getAttribute('aria-expanded')).toBe('false')
    expect(detail('Tables')).toBe('101')
    click(row('Tables'))
    expect(labels()).toContain('main.t100')
    // The choice was to have it open, which it stays also where it starts open.
    draw({ catalog: many(3) })
    expect(row('Tables').getAttribute('aria-expanded')).toBe('true')
    relaunch({ catalog: many(500) })
    expect(row('Tables').getAttribute('aria-expanded')).toBe('true')
  })

  // Only how it first shows: the rows the user is working with do not go as a table is made, or come as one is dropped.
  it('keeps the folder of tables as it first showed while tables are made and dropped', () => {
    draw({ catalog: many(100) })
    act(() => row('main.t50').focus())
    draw({ catalog: many(101) })
    expect(row('Tables').getAttribute('aria-expanded')).toBe('true')
    expect(focused()).toBe('main.t50')
    relaunch({ catalog: many(101) })
    expect(row('Tables').getAttribute('aria-expanded')).toBe('false')
    draw({ catalog: many(100) })
    expect(row('Tables').getAttribute('aria-expanded')).toBe('false')
    // Gone and back, as a file detached and attached again, it shows as anything new does.
    draw({ catalog: [] })
    draw({ catalog: many(3) })
    expect(row('Tables').getAttribute('aria-expanded')).toBe('true')
  })

  // As a database that could not be read is listed with nothing in it, and has its tables once it is read.
  it('shows the folder of a database listed with no tables as it first shows with some', () => {
    draw({ catalog: many(0) })
    draw({ catalog: many(500) })
    expect(row('Tables').getAttribute('aria-expanded')).toBe('false')
    draw({ catalog: many(3) })
    expect(row('Tables').getAttribute('aria-expanded')).toBe('false')
    relaunch({ catalog: many(0) })
    draw({ catalog: many(3) })
    draw({ catalog: many(500) })
    expect(row('Tables').getAttribute('aria-expanded')).toBe('true')
  })
})

describe('names out of Object Explorer', () => {
  it('are quoted only where SQL needs it', () => {
    const reserved = new Set(['order'])
    expect(nameInSql('people', reserved)).toBe('people')
    expect(nameInSql('My_Table1', reserved)).toBe('My_Table1')
    expect(nameInSql('my table', reserved)).toBe('"my table"')
    expect(nameInSql('1st', reserved)).toBe('"1st"')
    expect(nameInSql('sa"y', reserved)).toBe('"sa""y"')
    expect(nameInSql('größe', reserved)).toBe('"größe"')
    expect(nameInSql('Order', reserved)).toBe('"Order"')
    expect(nameInSql('go', reserved)).toBe('"go"')
    // Not known yet which words are reserved.
    expect(nameInSql('people', null)).toBe('"people"')
  })

  it('are copied with Ctrl+C from the row the keyboard is on', () => {
    draw()
    click(row('main.customers'))
    for (const [label, name] of [
      ['memory', 'memory'],
      ['main.people', 'people'],
      ['shop', 'shop'],
      // In another database than the query window is in.
      ['main.customers', 'shop.main.customers'],
      ['full name', '"full name"'],
      ['sales.order', 'shop.sales."order"'],
      ['main.recent_orders', 'shop.main.recent_orders'],
      ['main.order_total', 'shop.main.order_total']
    ]) {
      copied.mockClear()
      act(() => row(label).focus())
      expect(press('c', { ctrlKey: true, code: 'KeyC' })).toBe(true)
      expect(copied.mock.calls).toEqual([[name]])
    }
  })

  it('have their database where their schema has the name of one, which DuckDB would not know them by otherwise', () => {
    const odd = database('memory', [table('people'), table('items', ['id'], 'Shop'), table('logs', ['id'], 'system'), table('t', ['id'], 'TEMP')])
    draw({ catalog: [odd, shop()] })
    for (const [label, name] of [
      ['main.people', 'people'],
      ['Shop.items', 'memory.Shop.items'],
      ['system.logs', 'memory.system.logs'],
      ['TEMP.t', 'memory.TEMP.t']
    ]) {
      copied.mockClear()
      act(() => row(label).focus())
      press('c', { ctrlKey: true, code: 'KeyC' })
      expect(copied.mock.calls).toEqual([[name]])
    }
  })

  it('leave the database out in the query window that is in it, and where it is not known', () => {
    draw({ currentDatabase: 'SHOP' })
    act(() => row('sales.order').focus())
    press('c', { ctrlKey: true, code: 'KeyC' })
    draw({ currentDatabase: undefined })
    act(() => row('main.customers').focus())
    press('c', { metaKey: true, code: 'KeyC' })
    expect(copied.mock.calls).toEqual([['sales."order"'], ['customers']])
  })

  it('are not copied in place of text that is selected, or from a row without one', () => {
    draw()
    act(() => row('Tables').focus())
    expect(press('c', { ctrlKey: true, code: 'KeyC' })).toBe(false)
    const message = host.appendChild(document.createElement('p'))
    message.textContent = 'Catalog Error'
    window.getSelection()!.selectAllChildren(message)
    act(() => row('main.people').focus())
    expect(press('c', { ctrlKey: true, code: 'KeyC' })).toBe(false)
    const copy = new Event('copy', { bubbles: true, cancelable: true })
    act(() => void row('main.people').dispatchEvent(copy))
    expect(copy.defaultPrevented).toBe(false)
    expect(copied).not.toHaveBeenCalled()
    // Not text the user sees selected: what the editor keeps on the page for a screen reader.
    message.className = 'monaco-editor'
    press('c', { ctrlKey: true, code: 'KeyC' })
    expect(copied.mock.calls).toEqual([['people']])
    copied.mockClear()
    window.getSelection()!.removeAllRanges()
    // What Edit > Copy sends.
    act(() => void row('main.people').dispatchEvent(new Event('copy', { bubbles: true, cancelable: true })))
    expect(copied.mock.calls).toEqual([['people']])
  })

  it.each([
    ['memory', 'memory'],
    ['main.people', 'people'],
    ['main.recent_orders', 'shop.main.recent_orders'],
    ['main.order_total', 'shop.main.order_total'],
    ['id', 'id']
  ])('are copied by Copy Name in the menu of %s', (label, name) => {
    draw()
    click(row('main.people'))
    const item = menuItems(label).find((each) => each.textContent === 'Copy Name')!
    expect(item.getAttribute('aria-keyshortcuts')).toBe('Control+C')
    click(item)
    expect(copied.mock.calls).toEqual([[name]])
  })

  it('are dragged as text, to be copied', () => {
    draw()
    const drag = (label: string): { data: Record<string, string>; effect: string } => {
      const data: Record<string, string> = {}
      const dataTransfer = {
        effectAllowed: 'uninitialized',
        setData: (kind: string, text: string) => void (data[kind] = text),
        // The name alone is what is seen of it, and not a row as wide as the longest.
        setDragImage: (image: Element) => expect(image.textContent).toBe(label)
      }
      const event = Object.assign(new Event('dragstart', { bubbles: true, cancelable: true }), { dataTransfer })
      act(() => void row(label).dispatchEvent(event))
      return { data, effect: dataTransfer.effectAllowed }
    }
    expect(row('sales.order').getAttribute('draggable')).toBe('true')
    expect(drag('sales.order')).toEqual({ data: { 'text/plain': 'shop.sales."order"' }, effect: 'copy' })
    // A folder has no name of its own, and a file that could not be opened none that SQL knows.
    expect(row('Tables').getAttribute('draggable')).toBe('false')
    expect(row('gone').getAttribute('draggable')).toBe('false')
  })
})

describe('a catalog that could not be read', () => {
  it('is said above the tree, with the reason and a way to try again', () => {
    draw()
    const line = (): HTMLElement | null => host.querySelector('.explorer-problem')
    const status = [...host.querySelectorAll('[role="status"]')].at(-1)!
    expect(line()).toBeNull()
    expect(status.textContent).toBe('')
    const reason = 'Failed to prepare query: file is not a database\nand more'
    draw({ catalogProblem: reason })
    // In the element that was there before, which is what has it read out.
    expect(status.isConnected).toBe(true)
    expect(status.textContent).toBe(`Not up to date: ${reason}`)
    expect(line()!.title).toBe(reason)
    expect(line()!.closest('[role="tree"]')).toBeNull()
    click(line()!.querySelector('button')!)
    expect(actions.refresh).toHaveBeenCalledTimes(1)
    draw({ catalogProblem: null })
    expect(line()).toBeNull()
  })

  it('of one database is said under it, in place of folders that would look empty', () => {
    const locked = database('locked', [], { problem: 'database is locked\nby another program', readOnly: true })
    draw({ catalog: [database('memory', [table('people')]), locked] })
    expect(labels().slice(-3)).toEqual(['locked', 'Could not be read: database is locked', 'gone'])
    expect(row('locked').querySelector('.problem-mark')).not.toBeNull()
    expect(row('memory').querySelector('.problem-mark')).toBeNull()
    expect(detail('locked')).toBe('read-only, could not be read')
    expect(row('Could not be read: database is locked').title).toBe(locked.problem)
    expect(menuItems('locked').map((item) => item.textContent)).toContain('Detach (Release File)')
  })

  it('of one database is still said while filtering, as nothing in it can be found', () => {
    draw({ catalog: [database('memory', [table('people')]), database('locked', [], { problem: 'database is locked' })] })
    filter('orders')
    expect(says()).toBe('(no matches)')
    expect(labels()).toEqual(['Local (DuckDB 1.2.3)', 'locked', 'Could not be read: database is locked'])
  })
})
