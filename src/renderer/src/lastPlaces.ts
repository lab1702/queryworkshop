/** Where the cursor was in each query window and what was in view there, kept for the next launch. */
import { placeNow } from './places'

/** The cursor's line and column in a script, and the line at the top of the editor. */
export interface ScriptView {
  line: number
  column: number
  top: number
}

const KEY = 'queryworkshop.places'

const isPlace = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0

/** The places kept from the last session, by query window. What cannot be read is as if it were not there. */
export function loadPlaces(): Map<string, ScriptView> {
  const places = new Map<string, ScriptView>()
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    for (const [tabId, value] of Object.entries(saved ?? {})) {
      const { line, column, top } = (value ?? {}) as Partial<ScriptView>
      if (isPlace(line) && isPlace(column) && isPlace(top)) places.set(tabId, { line, column, top })
    }
  } catch {
    // The scripts then open at their start.
  }
  return places
}

/** Keeps the places. Without a word where there is no room for them: of the text, which matters, the user is told. */
export function savePlaces(places: ReadonlyMap<string, ScriptView>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(places)))
  } catch {
    // Those kept before are still there, and are for the lines the scripts had then.
  }
}

/** Where a place in the script `before` is in `now`, as when another program has written its file anew. */
export function viewNow({ line, column, top }: ScriptView, before: string, now: string): ScriptView {
  const place = placeNow({ line, column }, before, now)
  return { ...place, top: placeNow({ line: top, column: 1 }, before, now).line }
}

/** A place in a script of so many lines, or null where the script does not go as far: it is then not the one it was in. */
export function viewIn(view: ScriptView | undefined, lines: number): ScriptView | null {
  return view && view.line <= lines ? { ...view, top: Math.min(view.top, lines) } : null
}
