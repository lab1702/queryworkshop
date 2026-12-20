// How the end-to-end tests end the app, as far as it can be told without running them.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const dir = join(__dirname, 'e2e')

describe('the end-to-end tests', () => {
  it('never wait for the app to close without a limit, which an app that asks before closing would not keep', () => {
    // Only the helper that closes the app may ask Playwright to, and it does not wait for the answer.
    const waiting = readdirSync(dir)
      .filter((name) => name.endsWith('.ts') && name !== 'app.ts')
      .flatMap((name) =>
        readFileSync(join(dir, name), 'utf8')
          .split('\n')
          .flatMap((line, index) => (/\bapp!?\.close\(\)/.test(line) ? [`${name}:${index + 1}`] : []))
      )
    expect(waiting).toEqual([])
    expect(readFileSync(join(dir, 'app.ts'), 'utf8')).toContain('void app.close().catch(() => undefined)')
  })
})
