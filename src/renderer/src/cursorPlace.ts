/** Where the cursor is in the script, for the status bar: apart from the state of the page, as it changes with every key. */

export interface CursorPlace {
  line: number
  column: number
  /** How many characters are selected, a line break as one, in all the selections. */
  selected: number
}

let now: CursorPlace | null = null
const watchers = new Set<() => void>()

export const cursorPlace = (): CursorPlace | null => now

export function setCursorPlace(place: CursorPlace | null): void {
  if (now?.line === place?.line && now?.column === place?.column && now?.selected === place?.selected) return
  now = place
  for (const watcher of watchers) watcher()
}

export function watchCursorPlace(watcher: () => void): () => void {
  watchers.add(watcher)
  return () => void watchers.delete(watcher)
}

/** As the status bar has it: "Ln 4, Col 12 (23 selected)", in two parts, as the second is said only where there is room. */
export function placeText({ line, column, selected }: CursorPlace): [place: string, selection: string] {
  return [`Ln ${line}, Col ${column}`, selected === 0 ? '' : ` (${selected.toLocaleString('en-US')} selected)`]
}
