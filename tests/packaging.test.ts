// The app as it is built and packaged: the page's policy, the file types, the menu entry on Linux, the switches of the installers, what the Windows installer does about an app that is open, and the test of the packaged app.
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { DEBUG_SWITCHES, dropDebugSwitches, TEST_PACK } from '../src/main/debugSwitches'

const require = createRequire(import.meta.url)
const yaml = require('js-yaml') as { load(text: string): unknown }
const root = resolve(__dirname, '..')

let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-packaging-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('the Content-Security-Policy of the page', () => {
  type Transform = (html: string, context: { server?: object }) => string
  async function transform(): Promise<Transform> {
    // By a name the type checker does not follow: the file belongs to the build, not to the tests.
    const file = '../electron.vite.config.mts'
    const { default: config } = (await import(/* @vite-ignore */ file)) as {
      default: { renderer: { plugins: { name?: string; transformIndexHtml?: Transform }[] } }
    }
    return config.renderer.plugins.flat().find((plugin) => plugin.name === 'queryworkshop-csp')!.transformIndexHtml!
  }
  const page = readFileSync(join(root, 'src/renderer/index.html'), 'utf8')

  it('is in the page as it is built', async () => {
    const built = (await transform())(page, {})
    expect(built).toMatch(/<head>[\s\S]*<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; [^"]*" \/>[\s\S]*<script/)
  })

  it('stops the build when the page has no place for it', async () => {
    const add = await transform()
    // The page used to be built without a policy, and nothing said so.
    expect(() => add(page.replace('<!-- csp -->', ''), {})).toThrow('Content-Security-Policy')
    // The development server's page has none: the policy forbids what hot reload needs.
    expect(add(page, { server: {} })).not.toContain('Content-Security-Policy')
  })
})

describe('the AppImage file types', () => {
  interface Association {
    ext: string | string[]
    mimeType?: string
  }
  const config = yaml.load(readFileSync(join(root, 'electron-builder.yml'), 'utf8')) as {
    fileAssociations?: Association[]
    linux: { fileAssociations?: Association[]; mimeTypes?: string[] }
  }
  // As electron-builder gathers them for a Linux target.
  const associations = [...(config.fileAssociations ?? []), ...(config.linux.fileAssociations ?? [])]

  it('defines only the DuckDB type, once, for both its extensions', async () => {
    const { copyMimeTypes } = require('app-builder-lib/out/targets/appimage/appLauncher.js') as {
      copyMimeTypes(stageDir: string, options: { fileAssociations: Association[]; productName: string; executableName: string }): Promise<string | null>
    }
    const stage = join(dir, 'appimage')
    const written = await copyMimeTypes(stage, { fileAssociations: associations, productName: 'Query Workshop', executableName: 'queryworkshop' })
    const xml = readFileSync(join(stage, written!), 'utf8')
    // electron-builder labels every type it defines "Query Workshop document"; .sql files must keep the desktop's own label.
    expect(xml).not.toContain('application/sql')
    expect(xml.match(/<mime-type /g)).toHaveLength(1)
    expect(xml).toContain('<mime-type type="application/x-duckdb">')
    expect(xml).toContain('<glob pattern="*.duckdb"/>')
    expect(xml).toContain('<glob pattern="*.ddb"/>')
  })

  it('still offers the app for scripts and DuckDB databases', () => {
    // The desktop file's MimeType= line: linux.mimeTypes, then each association's type.
    const offered = [...(config.linux.mimeTypes ?? []), ...associations.flatMap((association) => association.mimeType ?? [])]
    expect(offered).toEqual(expect.arrayContaining(['application/sql', 'application/x-duckdb']))
  })
})

describe('the menu entry of the AppImage', () => {
  type AppImageClass = new (name: string, packager: object, helper: object, outDir: string) => { desktopEntry: { value: Promise<string> } }

  it('leaves it to the start script whether the app has its sandbox', async () => {
    const { default: AppImageTarget } = require('app-builder-lib/out/targets/appimage/AppImageTarget.js') as { default: AppImageClass }
    const config = yaml.load(readFileSync(join(root, 'electron-builder.yml'), 'utf8')) as { linux: object }
    const packager = { platformSpecificBuildOptions: config.linux, config, appInfo: { buildVersion: '1' } }
    // The line electron-builder would put in the desktop file.
    const target = new AppImageTarget('AppImage', packager, { computeDesktopEntry: (_options: object, exec: string) => exec }, dir)
    expect(await target.desktopEntry.value).toBe('AppRun %U')
  })
})

describe('the switches that let other programs into the page', () => {
  function removed(isPackaged: boolean, packageJson: object): string[] {
    const removeSwitch = vi.fn<(name: string) => void>()
    dropDebugSwitches({ isPackaged, commandLine: { removeSwitch } }, () => packageJson)
    return removeSwitch.mock.calls.map(([name]) => name)
  }

  it('are taken from the command line of the app as it is installed', () => {
    const shipped = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as object
    expect(removed(true, shipped)).toEqual(DEBUG_SWITCHES)
    expect(DEBUG_SWITCHES).toEqual(expect.arrayContaining(['remote-debugging-port', 'remote-debugging-pipe']))
  })

  it('are kept in development and in the pack for test:dist only', () => {
    const { TEST_DIST_CONFIG } = require('../scripts/test-dist.cjs') as { TEST_DIST_CONFIG: { extraMetadata: object } }
    expect(removed(false, {})).toEqual([])
    expect(removed(true, TEST_DIST_CONFIG.extraMetadata)).toEqual([])
    // Nothing that is shipped may have the mark.
    for (const file of ['package.json', 'electron-builder.yml']) expect(readFileSync(join(root, file), 'utf8')).not.toContain(TEST_PACK)
  })
})

describe('the Windows installer, with Query Workshop open', () => {
  // electron-builder fetches NSIS the first time it builds an installer. Where it has not yet, there is nothing to try
  // this with, unless it is asked for by name, as release.yml does.
  const cache = join(process.env.LOCALAPPDATA ?? '', 'electron-builder', 'Cache')
  const hasNsis = process.platform === 'win32' && existsSync(cache) && readdirSync(cache).some((name) => /^nsis-\d/.test(name))
  const asked = process.env.QUERY_WORKSHOP_TEST_INSTALLER === '1'

  /** Compiles a program that does what build/installer.nsh has the installer do first, and nothing else. It installs nothing. */
  async function makeCheck(): Promise<string> {
    const { getMakeNsisPath } = require('app-builder-lib/out/toolsets/windows.js') as {
      getMakeNsisPath(nsis?: string): Promise<{ path: string; env?: NodeJS.ProcessEnv }>
    }
    const makensis = await getMakeNsisPath()
    const check = join(dir, 'check.exe')
    const script = join(dir, 'check.nsi')
    writeFileSync(
      script,
      `Unicode true
Name "check"
OutFile "${check}"
RequestExecutionLevel user
SilentInstall silent
Var installMode
!define APP_EXECUTABLE_FILENAME "Query Workshop.exe"
!define INSTALL_REGISTRY_KEY "Software\\QueryWorkshop no such key"
!include "${join(root, 'build', 'installer.nsh')}"
!insertmacro customHeader
Function .onInit
  StrCpy $installMode CurrentUser
FunctionEnd
Section
  !insertmacro customCheckAppRunning
  SetErrorLevel 0
SectionEnd
`
    )
    const made = spawnSync(makensis.path, ['-V2', '-WX', '-INPUTCHARSET', 'UTF8', script], { env: { ...process.env, ...makensis.env }, encoding: 'utf8' })
    expect(made.status, made.stdout + made.stderr).toBe(0)
    return check
  }

  it.skipIf(!asked && !hasNsis)('stops with an error where nobody is asked, and ends nothing', async () => {
    const check = await makeCheck()
    /** The exit code for a folder. /D= takes the rest of the command line as it is, without quotes. */
    const exitCodeFor = (folder: string): number | null =>
      spawnSync(check, ['/S', `/D=${folder}`], { windowsVerbatimArguments: true }).status

    // Any program will do for the app; this one is at hand.
    const [here, beside] = ['with spaces', 'with spaces too'].map((name) => join(dir, name)) as [string, string]
    const executable = join(here, 'Query Workshop.exe')
    for (const folder of [here, beside]) {
      mkdirSync(folder)
      copyFileSync(process.execPath, join(folder, 'Query Workshop.exe'))
    }
    expect(exitCodeFor(here)).toBe(0)
    expect(exitCodeFor(join(dir, 'not there'))).toBe(0)

    const open = spawn(executable, ['-e', "console.log('open'); setInterval(() => undefined, 1000)"], { stdio: ['ignore', 'pipe', 'inherit'] })
    try {
      await new Promise((resolve) => open.stdout.once('data', resolve))
      expect(exitCodeFor(here)).toBe(2)
      // One in another folder is another installation.
      expect(exitCodeFor(beside)).toBe(0)

      // Where the user may not write to it, which a file marked read-only is as good as, the list of processes tells.
      for (const folder of [here, beside]) chmodSync(join(folder, 'Query Workshop.exe'), 0o444)
      expect(exitCodeFor(here)).toBe(2)
      expect(exitCodeFor(beside)).toBe(0)

      expect(open.exitCode).toBeNull()
      expect(open.signalCode).toBeNull()
    } finally {
      const gone = new Promise((resolve) => open.once('exit', resolve))
      open.kill()
      await gone
    }
    expect(exitCodeFor(here)).toBe(0)
    for (const folder of [here, beside]) chmodSync(join(folder, 'Query Workshop.exe'), 0o666)
    expect(exitCodeFor(here)).toBe(0)
  }, 120_000)

  it('has its own check in place of the one of electron-builder, which ends the app', () => {
    const { nsis } = yaml.load(readFileSync(join(root, 'electron-builder.yml'), 'utf8')) as { nsis: { include: string } }
    const own = readFileSync(join(root, nsis.include), 'utf8')
    expect(own).toContain('!macro customCheckAppRunning')
    expect(own).not.toMatch(/taskkill|Stop-Process|TerminateProcess|KillProcess/i)
    // The name electron-builder looks for.
    const template = join(root, 'node_modules/app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh')
    expect(readFileSync(template, 'utf8')).toContain('!ifmacrodef customCheckAppRunning')
  })
})

describe('the installers and the packaged-app test', () => {
  const config = yaml.load(readFileSync(join(root, 'electron-builder.yml'), 'utf8')) as {
    electronFuses: { [fuse: string]: boolean }
  }
  const { TEST_DIST_CONFIG } = require('../scripts/test-dist.cjs') as { TEST_DIST_CONFIG: object }

  it('ship with --inspect turned off', () => {
    expect(config.electronFuses).toEqual({
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
      enableEmbeddedAsarIntegrityValidation: true
    })
  })

  it('packs the app for test:dist with --inspect on and every other switch as the installers have it', async () => {
    // electron-builder's own reading of its configuration, with the test's laid over it as build() does.
    const { getConfig } = require('app-builder-lib/out/util/config/config') as {
      getConfig(projectDir: string, configPath: string | null, configFromOptions: object | null): Promise<{ electronFuses?: object }>
    }
    const packed = await getConfig(root, null, structuredClone(TEST_DIST_CONFIG))
    expect(packed.electronFuses).toEqual({ ...config.electronFuses, enableNodeCliInspectArguments: true })
    const script = readFileSync(join(root, 'scripts/test-dist.cjs'), 'utf8')
    expect(script).toMatch(/await build\(\{ dir: true, projectDir: join\(__dirname, '\.\.'\), config: TEST_DIST_CONFIG \}\)/)
    expect(script).not.toContain("run('npx electron-builder")
  })
})

describe('the packaged-app test', () => {
  const { unpackedFolder, executableIn } = require('../scripts/test-dist.cjs') as {
    unpackedFolder(platform: string, arch: string): string
    executableIn(folder: string, platform: string): string
  }

  it('tests the folder electron-builder packs for this platform and processor, not another left in dist/', () => {
    expect(unpackedFolder('win32', 'x64')).toBe('win-unpacked')
    expect(unpackedFolder('win32', 'arm64')).toBe('win-arm64-unpacked')
    expect(unpackedFolder('linux', 'x64')).toBe('linux-unpacked')
    expect(unpackedFolder('linux', 'arm64')).toBe('linux-arm64-unpacked')
    expect(unpackedFolder('darwin', 'x64')).toBe('mac')
    expect(unpackedFolder('darwin', 'arm64')).toBe('mac-arm64')
  })

  it('names the folder as electron-builder does', () => {
    const { getArchSuffix, archFromString } = require('builder-util') as {
      getArchSuffix(arch: number, defaultArch?: string): string
      archFromString(name: string): number
    }
    for (const arch of ['x64', 'arm64', 'ia32']) {
      expect(unpackedFolder('win32', arch)).toBe(`win${getArchSuffix(archFromString(arch))}-unpacked`)
      expect(unpackedFolder('darwin', arch)).toBe(`mac${getArchSuffix(archFromString(arch))}`)
    }
  })

  it('finds the executable in it', () => {
    expect(executableIn('d', 'win32')).toBe(join('d', 'Query Workshop.exe'))
    expect(executableIn('d', 'darwin')).toBe(join('d', 'Query Workshop.app/Contents/MacOS/Query Workshop'))
    expect(executableIn('d', 'linux')).toBe(join('d', 'queryworkshop'))
  })
})
