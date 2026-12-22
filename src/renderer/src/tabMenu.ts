import type { MenuItem } from './components/ContextMenu'
import { keyHint } from './keys'
import { isMac } from './platform'
import type { QueryTab } from './state/model'

/** What is done with a query window from its tab, besides going to it and closing it. */
export interface TabActions {
  save(id: string): void
  rename(id: string, title: string): void
  /** Moves the window to the place `to` among the others. */
  move(id: string, to: number): void
  closeAll(ids: string[]): void
  copyPath(path: string): void
  showInFolder(path: string): void
  /** The text of the window, for the list of all of them. */
  sqlOf(id: string): string
  /** Gives the keyboard to the editor. */
  toEditor(): void
}

/**
 * The right-click menu of a query's tab. The keys beside the items are those that do the same where the keyboard is:
 * most are for the window in front, and F2 for the tab that has the keyboard, as it has when `byKeys` opened the menu.
 */
export function tabMenu(
  tab: QueryTab,
  tabs: QueryTab[],
  { active, byKeys }: { active: boolean; byKeys: boolean },
  actions: TabActions,
  rename: () => void,
  close: () => void
): MenuItem[] {
  const { id, file } = tab
  const inFront = (keys: string): { shortcut?: string } => (active ? { shortcut: keyHint(keys) } : {})
  const others = tabs.filter((each) => each.id !== id).map((each) => each.id)
  return [
    { label: 'Save', ...inFront('Mod+S'), run: () => actions.save(id) },
    ...(file ? [] : [{ label: 'Rename', ...(byKeys ? { shortcut: 'F2' } : {}), run: rename }]),
    'separator',
    { label: 'Close', ...inFront(isMac() ? 'Mod+W' : 'Ctrl+F4'), run: close },
    ...(others.length > 0 ? [{ label: 'Close Others', run: () => actions.closeAll(others) }] : []),
    { label: 'Close All', run: () => actions.closeAll([...others, id]) },
    ...(file
      ? [
          'separator' as const,
          { label: 'Copy Full Path', run: () => actions.copyPath(file.path) },
          { label: 'Open Containing Folder', run: () => actions.showInFolder(file.path) }
        ]
      : [])
  ]
}
