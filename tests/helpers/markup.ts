// What the tests look for in what a component is drawn as.

/** The opening tags in `html` that carry `text`, an attribute or a class name. */
export const tagsWith = (html: string, text: string): string[] => (html.match(/<[a-z][^>]*>/g) ?? []).filter((tag) => tag.includes(text))
