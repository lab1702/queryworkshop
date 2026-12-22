/** What a beta needs: a release marked as one, and a way from the app to the downloads and the issues. */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const yaml = require('js-yaml') as { load(text: string): unknown }
const root = join(__dirname, '..')

describe('the draft release', () => {
  const workflow = yaml.load(readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')) as {
    jobs: { release: { steps: { name?: string; run?: string }[] } }
  }
  const script = workflow.jobs.release.steps.find((step) => step.name === 'Make a draft release with the installers')!.run!
  // Git for Windows brings its own; the bash on the PATH there may be that of WSL.
  const shell = ['C:/Program Files/Git/bin/bash.exe', '/bin/bash'].find((path) => existsSync(path))

  /** Runs the step with a gh that finds no release yet and prints what it is asked to do. */
  function commandsFor(tag: string): string[] {
    const gh = 'gh() { if [ "$2" = view ]; then return 1; fi; echo "gh $*"; }\n'
    const { status, stdout } = spawnSync(shell!, ['-e', '-c', gh + script], {
      env: { ...process.env, GITHUB_REF_NAME: tag },
      encoding: 'utf8'
    })
    expect(status).toBe(0)
    return stdout.trim().split('\n')
  }

  it.skipIf(!shell)('of a beta is marked as a pre-release', () => {
    expect(commandsFor('v0.1.0-beta.1')[0]).toBe(
      'gh release create v0.1.0-beta.1 --draft --prerelease --title Query Workshop 0.1.0-beta.1 --generate-notes'
    )
  })

  it.skipIf(!shell)('of any other version is not', () => {
    expect(commandsFor('v0.1.0')[0]).toBe('gh release create v0.1.0 --draft --title Query Workshop 0.1.0 --generate-notes')
  })
})

describe('the Help menu', () => {
  afterEach(() => {
    vi.doUnmock('electron')
    vi.resetModules()
  })

  type Item = { role?: string; label?: string; enabled?: boolean; submenu?: Item[]; click?: () => void }

  it('opens the issues and the releases in the browser, and names the version', async () => {
    let built: Item[] = []
    // Opening fails where there is no browser, which must not surface as an unhandled rejection.
    const openExternal = vi.fn((_url: string) => Promise.reject(new Error('no browser')))
    vi.resetModules()
    vi.doMock('electron', () => ({
      app: { getVersion: () => '1.2.3-beta.4' },
      Menu: { buildFromTemplate: (template: Item[]) => template, setApplicationMenu: (menu: Item[]) => (built = menu) },
      shell: { openExternal }
    }))
    const { installMenu } = await import('../src/main/menu')
    installMenu(() => undefined)
    const help = built.find((menu) => menu.role === 'help')!.submenu!

    help.find((item) => item.label === '&Report a Problem')!.click!()
    expect(openExternal.mock.lastCall![0]).toMatch(/^https:\/\/github\.com\/lab1702\/queryworkshop\/issues\/new\?body=.*1\.2\.3-beta\.4/)
    help.find((item) => item.label === '&Downloads and Release Notes')!.click!()
    expect(openExternal).toHaveBeenLastCalledWith('https://github.com/lab1702/queryworkshop/releases')
    expect(help.at(-1)).toEqual({ label: 'Query Workshop 1.2.3-beta.4', enabled: false })
  })
})
