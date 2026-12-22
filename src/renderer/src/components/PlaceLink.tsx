import type { KeyboardEvent } from 'react'

interface Props {
  text: string
  /** False for one that is reached with the arrow keys from another, and not with Tab. */
  isStop?: boolean
  onGo(): void
  /** Called for Up and Down, where these go from one place to the next. */
  onArrow?(event: KeyboardEvent<HTMLElement>): void
}

/** The "LINE 3" in the text of an error, or the line after a count, which goes to that place in the script. */
export function PlaceLink({ text, isStop = true, onGo, onArrow }: Props) {
  return (
    // No button: its text could not be selected with the rest.
    <span
      className="message-place"
      role="link"
      tabIndex={isStop ? 0 : -1}
      title="Go to this place in the query"
      onClick={onGo}
      onKeyDown={(event) => {
        if (onArrow && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) return onArrow(event)
        if (event.key !== 'Enter') return
        event.preventDefault()
        onGo()
      }}
    >
      {text}
    </span>
  )
}
