import { Fragment, useId, useRef } from 'react'
import { SHORTCUTS, SHORTCUT_GROUPS } from '../../../shared/shortcutList'
import { useCloseBeside, useModalDialog } from '../modalDialog'
import { isMac } from '../platform'

/**
 * Help > Keyboard Shortcuts: what each key does, for the system the app runs on. `onKeyboardLost` is called when it
 * closes and what had the keyboard before has gone meanwhile, as the box a query is renamed in does.
 */
export function ShortcutsDialog({ onClose, onKeyboardLost }: { onClose(): void; onKeyboardLost?(): void }) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const { close, props } = useModalDialog(bodyRef, onClose, onKeyboardLost)
  const closeBeside = useCloseBeside(close)
  const titleId = useId()
  const mac = isMac()

  return (
    <dialog
      className="shortcuts"
      aria-labelledby={titleId}
      {...props}
      {...closeBeside}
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
                  const shown = mac ? macKeys : keys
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
        <button className="dialog-button" onClick={close}>Close</button>
      </div>
    </dialog>
  )
}
