/** The check electron-builder runs on a packed app: is DuckDB's library for that platform and processor in it? */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

interface PackContext {
  appOutDir: string
  electronPlatformName: string
  arch: number
  packager: { getResourcesDir(appOutDir: string): string }
}

const checkBinding = createRequire(import.meta.url)('../scripts/check-binding.cjs') as {
  (context: PackContext): Promise<void>
  bindingPackages(platform: string, arch: string): string[]
  missingBindings(resourcesDir: string, platform: string, arch: string): string[]
}

let dir: string

/** A packed app's resources folder holding these binding packages. */
function resources(name: string, ...packages: string[]): string {
  const folder = join(dir, name)
  mkdirSync(join(folder, 'app.asar.unpacked'), { recursive: true })
  for (const binding of packages) {
    const at = join(folder, 'app.asar.unpacked', 'node_modules', '@duckdb', binding)
    mkdirSync(at, { recursive: true })
    writeFileSync(join(at, 'duckdb.node'), '')
  }
  return folder
}

const context = (resourcesDir: string, electronPlatformName: string, arch: number): PackContext => ({
  appOutDir: resourcesDir,
  electronPlatformName,
  arch,
  packager: { getResourcesDir: (appOutDir) => appOutDir }
})

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-binding-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('the packed app', () => {
  it('needs the binding of the platform and processor it is packed for', () => {
    expect(checkBinding.bindingPackages('win32', 'x64')).toEqual(['node-bindings-win32-x64'])
    expect(checkBinding.bindingPackages('darwin', 'universal')).toEqual(['node-bindings-darwin-x64', 'node-bindings-darwin-arm64'])
  })

  it('passes when that binding is in it', async () => {
    const folder = resources('good', 'node-bindings-darwin-arm64')
    expect(checkBinding.missingBindings(folder, 'darwin', 'arm64')).toEqual([])
    // 3 is electron-builder's number for arm64.
    await expect(checkBinding(context(folder, 'darwin', 3))).resolves.toBeUndefined()
  })

  it('finds the binding wherever npm nested it', () => {
    const folder = resources('nested')
    const at = join(folder, 'app.asar.unpacked/node_modules/@duckdb/node-bindings/node_modules/@duckdb/node-bindings-linux-x64')
    mkdirSync(at, { recursive: true })
    writeFileSync(join(at, 'duckdb.node'), '')
    expect(checkBinding.missingBindings(folder, 'linux', 'x64')).toEqual([])
  })

  it('stops the build when only the build machine\'s binding is in it', async () => {
    // Built on an Intel Mac for Apple Silicon: the app would start and fail at the first query.
    const folder = resources('wrong', 'node-bindings-darwin-x64')
    expect(checkBinding.missingBindings(folder, 'darwin', 'arm64')).toEqual(['node-bindings-darwin-arm64'])
    await expect(checkBinding(context(folder, 'darwin', 3))).rejects.toThrow(
      /packed for darwin arm64 has no DuckDB library for it \(@duckdb\/node-bindings-darwin-arm64\)/
    )
  })

  it('stops the build when nothing was unpacked at all', () => {
    expect(checkBinding.missingBindings(join(dir, 'nowhere'), 'win32', 'x64')).toEqual(['node-bindings-win32-x64'])
  })

  it('is not satisfied by a package folder without the library in it', () => {
    const folder = resources('empty')
    mkdirSync(join(folder, 'app.asar.unpacked/node_modules/@duckdb/node-bindings-win32-x64'), { recursive: true })
    expect(checkBinding.missingBindings(folder, 'win32', 'x64')).toEqual(['node-bindings-win32-x64'])
  })
})
