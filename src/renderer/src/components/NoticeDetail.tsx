import { useEffect, useRef } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import type { ScriptPlace } from '../../../shared/protocol'
import { keyboardBack } from '../dialogs'
import { SELECT_ALL_EVENT, letterOf } from '../keys'
import { linkedText } from '../places'
import { PlaceLink } from './PlaceLink'

/** Whether the mouse is beside the dialog. Its backdrop is a part of it, so events there have it for their target. */
function beside({ target, currentTarget, clientX, clientY }: ReactMouseEvent<HTMLDialogElement>): boolean {
  if (target !== currentTarget) return false
  const { left, right, top, bottom } = currentTarget.getBoundingClientRect()
  return clientX < left || clientX >= right || clientY < top || clientY >= bottom
}

interface Props {
  text: string
  at: { left: number; bottom: number }
  /** The places in the script that the text names after a "LINE", each of which `onPlace` goes to. */
  places?: ScriptPlace[]
  onPlace?(place: ScriptPlace): void
  /** Opens the query the text offers in a query window of its own. Left out where it offers none. */
  onOpenQuery?(): void
  onClose(): void
  /** Called as it closes when what had the keyboard before has gone meanwhile. */
  onKeyboardLost?(): void
}

/**
 * All that the status bar has to say of a problem, which it has no room for: over the bar, from where it was asked
 * for (`at`), and to be read, selected and copied. A modal dialog, so that Escape closes it, and the keyboard goes
 * back by itself to where it was.
 */
export function NoticeDetail({ text, at, places = [], onPlace, onOpenQuery, onClose, onKeyboardLost }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const bodyRef = useRef<HTMLPreElement>(null)
  /** Whether the mouse went down beside the dialog: text selected out of it and let go of there does not close it. */
  const pressedBeside = useRef(false)

  const selectAll = (event: { preventDefault(): void }): void => {
    event.preventDefault()
    if (bodyRef.current) window.getSelection()?.selectAllChildren(bodyRef.current)
  }
  useEffect(() => {
    const dialog = ref.current!
    if (!dialog.open) dialog.showModal()
    // The keyboard goes to the text, so that the arrow keys scroll a long one and Ctrl+A selects it.
    const body = bodyRef.current!
    body.focus()
    body.addEventListener(SELECT_ALL_EVENT, selectAll)
    return () => body.removeEventListener(SELECT_ALL_EVENT, selectAll)
  }, [])

  return (
    <dialog
      className="notice-detail"
      ref={ref}
      aria-label="Message"
      style={{ left: at.left, bottom: at.bottom, maxWidth: `min(680px, calc(100vw - ${at.left + 8}px))` }}
      onClose={() => {
        onClose()
        keyboardBack(onKeyboardLost)
      }}
      onMouseDown={(event) => (pressedBeside.current = beside(event))}
      onClick={(event) => {
        if (pressedBeside.current && beside(event)) ref.current?.close()
      }}
    >
      <pre
        className="notice-detail-text"
        ref={bodyRef}
        tabIndex={0}
        onKeyDown={(event) => {
          const held = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
          const all = held && letterOf(event.nativeEvent) === 'a'
          if (all) selectAll(event)
        }}
      >
        {linkedText(text, places).map((piece, index) =>
          piece.place && onPlace ? (
            <PlaceLink
              text={piece.text}
              onGo={() => {
                // First, as the keyboard goes back by itself to where it was, and only then to the place.
                ref.current?.close()
                onPlace(piece.place!)
              }}
              key={index}
            />
          ) : (
            piece.text
          )
        )}
      </pre>
      <div className="notice-detail-foot">
        {onOpenQuery && (
          <button
            className="dialog-button"
            onClick={() => {
              // First, as for a place in the script: the new query window then takes the keyboard.
              ref.current?.close()
              onOpenQuery()
            }}
          >
            Open in New Query
          </button>
        )}
        <button className="dialog-button" onClick={() => window.queryWorkshop.copyText(text)}>Copy</button>
        <button className="dialog-button" onClick={() => ref.current?.close()}>Close</button>
      </div>
    </dialog>
  )
}
