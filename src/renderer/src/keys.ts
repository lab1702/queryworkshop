/**
 * The letter a key press stands for. Uses the character the layout produces,
 * so Ctrl+E is the key labelled E on Dvorak or Colemak too; falls back to the
 * key's position only for layouts without Latin letters.
 */
export function letterOf(event: KeyboardEvent): string {
  const key = event.key.length === 1 ? event.key.toLowerCase() : ''
  if (/^[a-z]$/.test(key)) return key
  if (key === '' || key.charCodeAt(0) > 127) return event.code.startsWith('Key') ? event.code.slice(3).toLowerCase() : ''
  return ''
}
