import { Fragment, useEffect, useId, useRef } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { SHORTCUTS, SHORTCUT_GROUPS } from '../../../shared/shortcutList'
import { keyboardBack } from '../dialogs'

/** Whether the mouse is beside the dialog. Its backdrop is a part of it, so events there have the dialog for their target. */
function onBackdrop({ target, currentTarget, clientX, clientY }: ReactMouseEvent<HTMLDialogElement>): boolean {
  if (target !== currentTarget) return false
  const { left, right, top, bottom } = currentTarget.getBoundingClientRect()
  return clientX < left || clientX >= right || clientY < top || clientY >= bottom
}

/**
 * Help > Keyboard Shortcuts: what each key does, for the system the app runs on. `onKeyboardLost` is called when it
 * closes and what had the keyboard before has gone meanwhile, as the box a query is renamed in does.
 */
export function ShortcutsDialog({ onClose, onKeyboardLost }: { onClose(): void; onKeyboardLost?(): void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  /** Whether the mouse went down beside the dialog: text selected out of it and let go of there does not close it. */
  const pressedBeside = useRef(false)
  const titleId = useId()
  const isMac = window.queryWorkshop.platform === 'darwin'

  useEffect(() => {
    // A modal dialog gives the keyboard back to what had it when it is closed.
    const dialog = ref.current!
    if (!dialog.open) dialog.showModal()
    // The keyboard goes to the list, so that the arrow keys and Page Down scroll it at once.
    bodyRef.current?.focus()
  }, [])

  return (
    <dialog
      className="shortcuts"
      ref={ref}
      aria-labelledby={titleId}
      onClose={() => {
        onClose()
        keyboardBack(onKeyboardLost)
      }}
      onMouseDown={(event) => (pressedBeside.current = onBackdrop(event))}
      onClick={(event) => {
        if (pressedBeside.current && onBackdrop(event)) ref.current?.close()
      }}
    >
      <h2 className="shortcuts-title" id={titleId}>
        Keyboard Shortcuts
      </h2>
      <div className="shortcuts-body" ref={bodyRef} tabIndex={0} role="group" aria-labelledby={titleId}>
        <div className="shortcuts-columns">
          {SHORTCUT_GROUPS.map((group) => (
            <table className="shortcuts-group" key={group}>
              <caption>{group}</caption>
              <tbody>
                {SHORTCUTS.filter((shortcut) => shortcut.group === group).map(({ action, keys, macKeys }) => {
                  const shown = isMac ? macKeys : keys
                  if (shown.length === 0) return null
                  return (
                    <tr key={action}>
                      <th scope="row">{action}</th>
                      <td>
                        {shown.map((key, index) => (
                          <Fragment key={key}>
                            {index > 0 && ' or '}
                            <kbd>{key}</kbd>
                          </Fragment>
                        ))}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          ))}
        </div>
      </div>
      <div className="shortcuts-foot">
        <button className="dialog-button" onClick={() => ref.current?.close()}>Close</button>
      </div>
    </dialog>
  )
}
