import { useLayoutEffect, useRef } from 'react'

/** How many characters a name can have: past that it is no longer one. */
const MOST_CHARACTERS = 100

/**
 * The name of a query window while it is being changed, in its tab. Enter and going elsewhere take the new name, Escape
 * and a name of nothing leave the old one. `onDone` has the new name, or null, and whether a key ended it: the keyboard
 * is then still to be given to something.
 */
export function TabRename({ title, onDone }: { title: string; onDone(title: string | null, byKey: boolean): void }) {
  const box = useRef<HTMLInputElement>(null)
  // Taking the box away can take the keyboard from it once more.
  const over = useRef(false)
  const done = (keep: boolean, byKey: boolean): void => {
    if (over.current) return
    over.current = true
    const name = box.current!.value.trim()
    onDone(keep && name !== '' && name !== title ? name : null, byKey)
  }
  useLayoutEffect(() => {
    box.current!.focus()
    // Without its extension, which typing over the name would otherwise take away.
    box.current!.setSelectionRange(0, title.replace(/\.sql$/i, '').length)
    // Only as it opens.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <input
      ref={box}
      className="doc-tab-rename"
      aria-label={`New name for ${title}`}
      defaultValue={title}
      maxLength={MOST_CHARACTERS}
      spellCheck={false}
      // Kept from the tab strip, whose keys these are not: the arrows go to another tab there, and Delete closes one.
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
        event.preventDefault()
        done(event.key === 'Enter', true)
      }}
      // Not when the whole window loses the keyboard: it comes back here with it.
      onBlur={() => {
        if (document.hasFocus()) done(true, false)
      }}
    />
  )
}
