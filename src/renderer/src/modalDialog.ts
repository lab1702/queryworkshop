import { useEffect, useRef } from 'react'
import type { MouseEvent as ReactMouseEvent, RefObject } from 'react'
import { keyboardBack } from './dialogs'

type DialogMouseEvent = ReactMouseEvent<HTMLDialogElement>

/**
 * A modal dialog that is open for as long as it is drawn: `props` are for its element. The keyboard goes to `body`, so
 * that the arrow keys and Page Down scroll it at once. When the dialog closes, the keyboard goes back to what had it, and
 * `onKeyboardLost` is called where that has gone meanwhile.
 */
export function useModalDialog(body: RefObject<HTMLElement | null>, onClose: () => void, onKeyboardLost?: () => void) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    if (!dialog.open) dialog.showModal()
    body.current?.focus()
  }, [body])
  return {
    ref,
    close: (): void => ref.current?.close(),
    props: {
      ref,
      onClose: (): void => {
        onClose()
        keyboardBack(onKeyboardLost)
      }
    }
  }
}

/** Whether the mouse is beside the dialog. Its backdrop is a part of it, so events there have it for their target. */
function beside({ target, currentTarget, clientX, clientY }: DialogMouseEvent): boolean {
  if (target !== currentTarget) return false
  const { left, right, top, bottom } = currentTarget.getBoundingClientRect()
  return clientX < left || clientX >= right || clientY < top || clientY >= bottom
}

/** What has a click beside a dialog close it, for its element. */
export function useCloseBeside(close: () => void) {
  /** Whether the mouse went down beside the dialog: text selected out of it and let go of there does not close it. */
  const pressedBeside = useRef(false)
  return {
    onMouseDown: (event: DialogMouseEvent): void => void (pressedBeside.current = beside(event)),
    onClick: (event: DialogMouseEvent): void => {
      if (pressedBeside.current && beside(event)) close()
    }
  }
}

/** Selects all of the text in `element`, in place of what the browser's own Select All would, which is the page's. */
export function selectAllIn(element: HTMLElement | null, event: { preventDefault(): void }): void {
  event.preventDefault()
  if (element) window.getSelection()?.selectAllChildren(element)
}
