/** The "LINE 3" in the text of an error, which goes to that place in the script. */
export function PlaceLink({ text, onGo }: { text: string; onGo(): void }) {
  return (
    // No button: its text could not be selected with the rest.
    <span
      className="message-place"
      role="link"
      tabIndex={0}
      title="Go to this place in the query"
      onClick={onGo}
      onKeyDown={(event) => {
        if (event.key !== 'Enter') return
        event.preventDefault()
        onGo()
      }}
    >
      {text}
    </span>
  )
}
