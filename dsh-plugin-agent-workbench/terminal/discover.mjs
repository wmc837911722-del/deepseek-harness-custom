import { rustCall } from '../rust-core.mjs'
import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { windowsCatalog } from './windows-discover.mjs'

const policy = (op, args) => rustCall('workbench.terminal.' + op, args)

function executable(path) {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch { return false }
}

// No shell probes, project-local node_modules, implicit cwd or desktop host PATH.
// Resolve aliases such as "latest" only through their versioned toolchain path.
function versions(root) {
  try {
    return policy('versions', readdirSync(root))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map(name => join(root, name, 'bin'))
  } catch { return [] }
}

function paths(spec) {
  const home = homedir()
  const apps = ['/Applications', join(home, 'Applications')]
  const local = join(home, '.local/share/dsh/agent-workbench/bin')
  const managed = []
  try {
    const dir = statSync(local)
    if (dir.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o022)) { managed.push(local); apps.push(join(home, ".local/share/dsh/agent-workbench/apps")) }
  } catch { /* The workbench CLI directory is optional. */ }
  const folders = [
    ...spec.relativeBins.map(folder => join(home, folder)),
    ...spec.systemBins,
    ...spec.nodeRoots.flatMap(folder => versions(join(home, folder))),
  ]
  const appFiles = tail => apps.map(root => join(root, tail))
  const dshFiles = tail => appFiles('DeepSeek Harness.app/Contents/Resources/runtime/' + tail)
  const find = (name, preferred = []) =>
    [...preferred, ...folders.map(dir => join(dir, name))].find(executable) || ''
  const managedCli = name => find(name, managed.map(dir => join(dir, name)))
  const python = find('python3', [
    ...dshFiles('primary-runtime/dependencies/python/bin/python3'),
    ...versions(join(home, '.local/share/mise/installs/python')).map(dir => join(dir, 'python3')),
  ])
  return { apps, folders, appFiles, dshFiles, find, managedCli, python }
}

function environment({ folders }, command, spec, profile) {
  // Each agent authenticates via its own CLI. Never pass the desktop host's
  // IPC endpoints, startup flags, access tokens or other agents' API keys.
  const env = { HOME: homedir(), LANG: process.env.LANG || 'en_US.UTF-8' }
  for (const name of spec.envKeys) {
    if (process.env[name]) env[name] = process.env[name]
  }
  if (profile && process.env[profile]) env[profile] = process.env[profile]
  // For npm bin links prefer their own node version. Do not shadow e.g. git
  // by adding an executable's directory when that directory is inside a project.
  const preferred = command && folders.includes(dirname(command)) ? [dirname(command)] : []
  env.PATH = [...new Set([...preferred, ...folders])].join(':')
  return env
}

function productMetadata(file, spec) {
  const stat = statSync(file)
  if (!stat.isFile() || stat.size > spec.metadataBytes) throw new Error('无效的产品信息')
  return JSON.parse(readFileSync(file, 'utf8'))
}

function installedTui(spec) {
  // Running the global dsh-tui shim can install or update plugins. Only
  // launch an existing profile's own entrypoint and never bootstrap one.
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  if (!isAbsolute(home)) return ''
  const pkg = join(home, 'profiles/dsh-tui/node_modules', spec.tuiPackage)
  const launcher = join(pkg, 'bin/dsh-tui.js')
  try {
    return executable(launcher) && productMetadata(join(pkg, 'package.json'), spec).name === spec.tuiPackage
      ? launcher : ''
  } catch { return '' }
}

function workBuddy({ apps }, spec) {
  // The desktop distribution happens to call its CLI "codebuddy" as well.
  // Do not treat a separate CodeBuddy install as WorkBuddy or share its login.
  let reason = spec.missing
  for (const product of spec.workBuddy) {
    for (const root of apps) {
      const contents = join(root, product + '.app/Contents')
      const command = join(contents, 'MacOS/Electron')
      const cli = join(contents, 'Resources/app.asar.unpacked/cli')
      const script = join(cli, 'bin/codebuddy')
      if (!executable(command)) continue
      try {
        const { dataFolderName } = productMetadata(join(cli, 'product.json'), spec)
        if (!statSync(script).isFile()) continue
        const bundle = readdirSync(join(cli, 'dist'))
        const result = policy('workBuddy', { product, folder: dataFolderName,
          tui: bundle.includes('codebuddy.js'), headless: bundle.includes('codebuddy-headless.js') })
        if (!result) continue
        if (!result.folder) { reason = result.reason; continue }
        const dir = join(homedir(), result.folder)
        return {
          command, args: [script], terminal: result.terminal, name: product,
          extra: { ELECTRON_RUN_AS_NODE: '1', WORKBUDDY_CONFIG_DIR: dir, CODEBUDDY_CONFIG_DIR: dir },
          reason: result.reason,
        }
      } catch { reason = spec.unknown }
    }
  }
  return { command: '', reason }
}

export function catalog() {
  if (process.platform === 'win32') return windowsCatalog()
  const spec = policy('mac')
  const search = paths(spec)
  const { find, managedCli, appFiles, python } = search
  const shell = spec.shells.filter(executable)
  let tui = ''
  const entries = spec.tools.map(({ id, name, apps = [], managed }) => {
    if (id === 'workbuddy') return { id, name, ...workBuddy(search, spec) }
    if (id === 'shell') return { id, name, command: shell.includes(process.env.SHELL) ? process.env.SHELL : shell[0] || '' }
    const command = managed ? managedCli(id) : find(id, apps.flatMap(appFiles))
    if (id === 'dsh') {
      tui = command && installedTui(spec)
      return { id, name, command, terminal: !!tui }
    }
    return { id, name, command }
  })
  // Never pass agent environment values across the Wasm boundary.
  const capabilities = policy('availability', { ready: !!python, entries: entries.map(
    ({ id, name, command, terminal, reason }) => ({ id, name, command: !!command, terminal, reason })
  ) })
  const agents = entries.map(({ id, name, command, args = [], extra }, index) => {
    const env = { ...environment(search, command, spec, spec.tools[index].profile), ...extra }
    return { id, name, command, args, env, ...capabilities[index] }
  })
  return { python, tui, agents }
}

export function discoverAgents() {
  return catalog().agents
}
