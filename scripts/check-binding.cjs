/**
 * Run by electron-builder once the app is laid out (`afterPack`). Stops the
 * build unless DuckDB's library for the platform and processor being packed
 * is in it. The bindings are whatever `npm install` fetched for this machine,
 * so an installer built for another processor would start and then fail at
 * the first query.
 */
const { existsSync, readdirSync } = require('node:fs')
const { basename, dirname, join } = require('node:path')

/** electron-builder's numbers for processors, in its own order. */
const ARCH_NAMES = ['ia32', 'x64', 'armv7l', 'arm64', 'universal']

/** The binding packages an app for this platform and processor loads. A universal macOS app needs both. */
function bindingPackages(platform, arch) {
  const archs = arch === 'universal' ? ['x64', 'arm64'] : [arch]
  return archs.map((name) => `node-bindings-${platform}-${name}`)
}

/**
 * The binding packages that should be among the app's unpacked files and are
 * not. They are looked for by name wherever they are, since where a package
 * lands under node_modules is up to npm.
 */
function missingBindings(resourcesDir, platform, arch) {
  const unpacked = join(resourcesDir, 'app.asar.unpacked')
  const found = new Set()
  if (existsSync(unpacked)) {
    for (const file of readdirSync(unpacked, { recursive: true })) {
      if (basename(file) === 'duckdb.node') found.add(basename(dirname(file)))
    }
  }
  return bindingPackages(platform, arch).filter((name) => !found.has(name))
}

async function checkBinding(context) {
  const platform = context.electronPlatformName
  const arch = ARCH_NAMES[context.arch]
  const missing = missingBindings(context.packager.getResourcesDir(context.appOutDir), platform, arch)
  if (missing.length === 0) return
  throw new Error(
    `The app packed for ${platform} ${arch} has no DuckDB library for it (${missing.map((name) => `@duckdb/${name}`).join(', ')}). ` +
      `npm installs only the one for the machine it runs on, and this is ${process.platform} ${process.arch}: ` +
      `build on a ${platform} ${arch} machine.`
  )
}

module.exports = checkBinding
module.exports.bindingPackages = bindingPackages
module.exports.missingBindings = missingBindings
