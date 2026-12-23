/** Whether this is macOS, whose keyboard and shortcuts differ. */
export const isMac = (): boolean => window.queryWorkshop.platform === 'darwin'

/** The line end of a text for the clipboard. */
export const clipboardEol = (): string => (window.queryWorkshop.platform === 'win32' ? '\r\n' : '\n')
