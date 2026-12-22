/** What Help > Report a Problem opens, and how the app and the computer are named in it and in the log. */
import { release } from 'node:os'

const SYSTEMS: Partial<Record<NodeJS.Platform, string>> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }

/** The operating system by its name and version, and the kind of processor. */
export function systemName(): string {
  // Electron's own answer is the version macOS goes by, where Node's is that of its kernel.
  const version = (process as { getSystemVersion?(): string }).getSystemVersion?.() ?? release()
  return `${SYSTEMS[process.platform] ?? process.platform} ${version} (${process.arch})`
}

/**
 * The address of a new issue that already says which version and system it is about. That is all it
 * says: an issue is public, and what else it should tell is for the user to write.
 */
export function problemReportUrl(projectUrl: string, version: string, system = systemName()): string {
  const body = [
    'What did you do, and what happened? Issues are public: leave out passwords and real data.',
    '',
    '',
    '---',
    `Query Workshop ${version} on ${system}`,
    'If it stopped working or crashed, please attach the log: Help > Open Log Folder shows where it is.'
  ].join('\n')
  return `${projectUrl}/issues/new?body=${encodeURIComponent(body)}`
}
