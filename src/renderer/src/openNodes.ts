/**
 * Which nodes of Object Explorer the user has opened and closed, kept from one launch to the next.
 *
 * What is kept is what the user chose, open or closed, and not that the node was flipped: how a node
 * starts can change, as the Tables folder does when there come to be many tables, and the choice still
 * stands then. Nothing is dropped because the catalog does not have it. A database may not be open yet, or be
 * gone for now, and finds its nodes as they were when it is back.
 */

/** The nodes the user has opened (true) or closed (false) by their ids, the one chosen last at the end. */
export type OpenNodes = ReadonlyMap<string, boolean>

const OPEN_NODES_KEY = 'queryworkshop.explorerNodes'

/** The room the choices may take, in characters. The scripts of the open query windows are kept in the same storage. */
const MOST_CHARACTERS = 100_000

/** The choices with one more, which becomes the last to be forgotten. */
export function withChoice(nodes: OpenNodes, id: string, open: boolean): OpenNodes {
  const next = new Map(nodes)
  next.delete(id)
  return next.set(id, open)
}

/** The choices kept, or none when nothing is, or something else is there. */
export function loadOpenNodes(): OpenNodes {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(OPEN_NODES_KEY) ?? '[]')
    if (!Array.isArray(saved)) return new Map()
    return new Map(
      saved.filter(
        (entry): entry is [string, boolean] =>
          Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'boolean'
      )
    )
  } catch {
    return new Map()
  }
}

/** Keeps the choices, the latest ones where there is not room for all of them. */
export function saveOpenNodes(nodes: OpenNodes): void {
  const kept: [string, boolean][] = []
  let characters = 2
  for (const entry of [...nodes].reverse()) {
    characters += JSON.stringify(entry).length + 1
    if (characters > MOST_CHARACTERS) break
    kept.push(entry)
  }
  try {
    localStorage.setItem(OPEN_NODES_KEY, JSON.stringify(kept.reverse()))
  } catch {
    // Not kept for the next launch; the tree is still right for this one.
  }
}
