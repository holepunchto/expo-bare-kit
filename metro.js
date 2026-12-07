const fs = require('fs')
const path = require('path')
const { fileURLToPath } = require('url')
const { getConfig } = require('expo/config')
const Bundle = require('bare-bundle')
const stow = require('bare-stow')
const target = require('bare-stow-target-react-native')
const options = require('./plugin/options')
const workers = require('./plugin/workers')

const prefix = 'expo-bare-kit/workers/'

// Elsewhere, Node watches a tree by walking it and watching every directory,
// which fails for a base as wide as the file system.
const recursive = process.platform === 'darwin' || process.platform === 'win32'

// Packs the workers listed in the options of the plugin before Metro starts,
// and again whenever a module of one of them changes, so that the application
// can import them as `expo-bare-kit/workers/<name>`.
module.exports = async function withBareKit(config) {
  const { projectRoot } = config

  const out = path.join(projectRoot, '.expo', 'bare-kit')

  const exp = pluginConfig(projectRoot)

  // The bundle of a worker runs on both platforms, so it suits the engines of
  // both.
  const targetOptions = {
    ios: { engine: options.engine(exp, 'ios') },
    android: { engine: options.engine(exp, 'android') }
  }

  const packed = new Map()

  for (const { entry, options: stowOptions } of workers(options.recorded(exp))) {
    const worker = new Worker(projectRoot, entry, { ...stowOptions, targetOptions }, out)

    const existing = packed.get(worker.name)

    if (existing) {
      throw new Error(
        `Workers '${existing.specifier}' and '${entry}' are both imported as '${prefix}${worker.name}'`
      )
    }

    packed.set(worker.name, worker)
  }

  await Promise.all([...packed.values()].map((worker) => worker.pack()))

  const upstream = config.resolver?.resolveRequest

  return {
    ...config,
    resolver: {
      ...config.resolver,
      resolveRequest(context, moduleName, platform) {
        const resolve = upstream ?? context.resolveRequest

        if (moduleName.startsWith(prefix)) {
          const worker = packed.get(moduleName.slice(prefix.length))

          if (worker) return { type: 'sourceFile', filePath: worker.harness }
        }

        // The harnesses import the dependencies of this package, which the
        // application need not depend on itself.
        if (isBare(moduleName) && context.originModulePath.startsWith(out + path.sep)) {
          return resolve({ ...context, originModulePath: __filename }, moduleName, platform)
        }

        return resolve(context, moduleName, platform)
      }
    }
  }
}

class Worker {
  constructor(projectRoot, entry, options, out) {
    const { filename, name } = workers.resolve(projectRoot, entry)

    this.specifier = entry
    this.entry = filename
    this.options = options
    this.name = name
    this.out = path.join(out, ...this.name.split('/'))
    this.harness = path.join(this.out, 'index.js')

    this._watchers = new Map()
    this._sources = new Set()
    this._timer = null
    this._packing = null
    this._stale = false
  }

  async pack() {
    let bundle = null

    for await (const artifact of stow(this.entry, target, this.out, this.options)) {
      if (artifact.type === 'bundle') bundle = artifact
    }

    this._sources = sources(bundle)
    this._watch(fileURLToPath(bundle.base))
  }

  // On macOS, the watchers of a process share one event stream with those of
  // Metro, which drops events while it's reconfigured. Watching the base of the
  // bundle keeps the watcher in place as long as the base doesn't move.
  _watch(base) {
    const directories = recursive
      ? new Set([base])
      : new Set([...this._sources].map((source) => path.dirname(source)))

    for (const [directory, watcher] of this._watchers) {
      if (directories.has(directory)) continue

      watcher.close()

      this._watchers.delete(directory)
    }

    for (const directory of directories) {
      if (this._watchers.has(directory)) continue

      const watcher = fs.watch(directory, { recursive, persistent: false }, (event, name) => {
        if (name === null || this._sources.has(path.join(directory, name))) this._schedule()
      })

      watcher.on('error', () => {})

      this._watchers.set(directory, watcher)
    }
  }

  // Saving a file may fire several events, which are batched into one pack.
  _schedule() {
    clearTimeout(this._timer)

    this._timer = setTimeout(() => this._update(), 50)
  }

  _update() {
    if (this._packing) {
      this._stale = true
      return
    }

    this._packing = this.pack()
      .catch((err) => {
        console.error(`Worker '${this.name}' could not be packed:`, err)
      })
      .finally(() => {
        this._packing = null

        if (this._stale) {
          this._stale = false
          this._update()
        }
      })
  }
}

function pluginConfig(projectRoot) {
  const { exp } = getConfig(projectRoot, { skipSDKVersionRequirement: true })

  if (options.recorded(exp) === undefined) {
    throw new Error("Plugin 'expo-bare-kit' is not configured")
  }

  return exp
}

function sources({ url, base }) {
  const source = fs.readFileSync(url, 'utf8')

  const bundle = Bundle.from(JSON.parse(source.replace(/^export default /, '')))

  return new Set(
    [...bundle.keys()]
      .filter((key) => !isVendored(key))
      .map((key) => fileURLToPath(new URL('.' + key, base)))
  )
}

// The modules that `bare-stow` brings along appear in the bundle under a
// directory that doesn't exist on disk.
function isVendored(key) {
  return key.includes('/node_modules/.bare-stow/')
}

function isBare(specifier) {
  return !specifier.startsWith('.') && !path.isAbsolute(specifier)
}
