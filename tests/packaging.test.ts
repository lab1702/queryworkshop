// The app as it is built and packaged: the page's policy, the file types, the switches of the installers, and the test of the packaged app.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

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
