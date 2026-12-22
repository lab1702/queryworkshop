/** The title of the app's window, which the taskbar and Alt+Tab, and on macOS the Dock and the Window menu, show. */
import { useEffect } from 'react'
import { shownNames } from './tabNames'
import type { QueryTab } from './state/model'

/** What the page calls itself until it is drawn, and the end of every title. */
const APP_NAME = 'Query Workshop'

/** The most characters of one name. The taskbar has room for few, and a long one would leave none for the database. */
const MOST_CHARACTERS = 100

/**
 * What would break a title or turn the rest of it round: control characters, line breaks, and the marks that set the
 * direction of text. The name of a file may hold any of them.
 */
const UNSHOWN = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g

function inTitle(name: string): string {
  const characters = Array.from(name.replace(UNSHOWN, ' ').trim())
  return characters.length > MOST_CHARACTERS ? `${characters.slice(0, MOST_CHARACTERS - 1).join('')}…` : characters.join('')
}

/**
 * The title while the query window `active` is in front: its name as its tab has it, with the star its tab has for changes
 * that are not saved in its file, and its database.
 */
export function windowTitle(tabs: QueryTab[], active: QueryTab): string {
  const changed = active.file !== null && active.dirty ? '*' : ''
  return `${inTitle(shownNames(tabs).get(active.id) ?? active.title)}${changed} - ${inTitle(active.database)} - ${APP_NAME}`
}

/** Has the window called so. The system is only told when the title is another than it was, and so not as text is typed. */
export function useWindowTitle(tabs: QueryTab[], active: QueryTab): void {
  const title = windowTitle(tabs, active)
  // Electron gives the window the title of its page.
  useEffect(() => void (document.title = title), [title])
}
