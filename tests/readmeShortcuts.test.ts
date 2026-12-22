// The shortcuts in the README are the ones the app lists under Help > Keyboard Shortcuts.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { SHORTCUTS } from '../src/shared/shortcutList'

it('has the keys of the app in its table of shortcuts, for each system', () => {
  const readme = readFileSync(join(__dirname, '../README.md'), 'utf8')
  const section = /## Keyboard shortcuts\r?\n([\s\S]*?)\n## /.exec(readme)?.[1] ?? ''
  const rows = [...section.matchAll(/^\| (.+?) \| (.+?) \| (.+?) \|\r?$/gm)].filter((row) => row[1] !== 'Does')
  expect(rows.length).toBeGreaterThan(15)
  const keysIn = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1])
  for (const [, action, keys, macKeys] of rows) {
    const listed = SHORTCUTS.filter((shortcut) => shortcut.action === action)
    expect(listed.map((shortcut) => shortcut.keys), action).toContainEqual(keysIn(keys))
    expect(listed.map((shortcut) => shortcut.macKeys), action).toContainEqual(keysIn(macKeys))
  }
})
