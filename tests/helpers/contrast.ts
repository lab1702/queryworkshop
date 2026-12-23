/** How well colours are told apart, for the tests of what can be read and seen. */

/** How light a colour is to the eye, by WCAG 2: `#rrggbb`, or the same without the #. */
function luminance(hex: string): number {
  const [r, g, b] = [0, 2, 4]
    .map((at) => parseInt(hex.replace('#', '').slice(at, at + 2), 16) / 255)
    .map((part) => (part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** The contrast between two colours, by WCAG 2: from 1, for the same colour, to 21. */
export const contrast = (a: string, b: string): number => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (light + 0.05) / (dark + 0.05)
}
