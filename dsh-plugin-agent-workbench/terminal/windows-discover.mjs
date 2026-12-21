import { rustCall } from '../rust-core.mjs'
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { win32 } from 'node:path'
import { windowsHome } from '../windows/setup/home.mjs'
import { npmCandidate } from './windows-npm.mjs'
import { bridgePath } from './windows-bridge.mjs'

const { basename, dirname, join, normalize } = win32

// Never let a relative, UNC, device or PATH-list value turn into a search
// directory. All candidates are installation locations, never the project.
function local(path) {
  if (!path) return ''
  return rustCall('workbench.terminal.local', path ?? null) ? normalize(path) : ''
}

function file(path) {
  try { return statSync(path).isFile() } catch { return false }
}

function metadata(path, limit) {
  try {
    const item = statSync(path)
    if (item.isFile() && item.size <= limit) return readFileSync(path, 'utf8')
  } catch { /* Optional application or package not installed. */ }
  return ''
}

// Some npm packages ship a text placeholder with an .exe suffix until their
// postinstall has copied the real binary. Do not offer that as an assistant.
function executable(path) {
  let fd
  try {
    if (!file(path)) return false
    fd = openSync(path, 'r')
    const head = Buffer.alloc(64)
    if (readSync(fd, head, 0, 64, 0) !== 64 || head.readUInt16LE(0) !== 0x5a4d) return false
    const offset = head.readUInt32LE(60)
    return readSync(fd, head, 0, 4, offset) === 4 && head.readUInt32LE(0) === 0x4550
  } catch { return false }
  finally { if (fd !== undefined) closeSync(fd) }
}

function desktop({ execPath, resourcesPath, apps, isExe, hasFile, read, policy }) {
  const candidates = []
  if (local(execPath) && /\.exe$/i.test(execPath)) {
    // Under the setup tool the host executable is the bundled Node.
    const suffix = '\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe'
    if (normalize(execPath).toLowerCase().endsWith(suffix)) {
      candidates.push(join(normalize(execPath).slice(0,-suffix.length), 'DeepSeek Harness.exe'))
    }
    const resources = join(dirname(execPath), 'resources')
    if (local(resourcesPath).toLowerCase() === resources.toLowerCase()
        || /^deepseek[ -]harness\.exe$/i.test(basename(execPath))) candidates.push(execPath)
  }
  for (const root of apps) {
    for (const folder of policy.hostFolders) {
      candidates.push(join(root, folder, 'DeepSeek Harness.exe'))
    }
  }
  for (const command of new Set(candidates)) {
    if (!isExe(command)) continue
    const resources = join(dirname(command), 'resources')
    const asar = join(resources, 'app.asar')
    const shim = join(resources, 'runtime/cli/bin/dsh.cmd')
    if (!hasFile(shim)) continue
    // Electron can stat ASAR contents. In ordinary Node (diagnostics), use
    // dsh.cmd only to identify which known, fixed entry is present.
    const launcher = read(shim).replaceAll('\\', '/')
    for (const path of policy.hostEntries) {
      const entry = join(asar, 'dsh/node_modules', path)
      if (hasFile(entry) || (hasFile(asar) && launcher.includes('/dsh/node_modules/' + path))) {
        return { command, args: ['--expose-internals', entry], resources }
      }
    }
  }
}

function npmEntry({ prefixes, node, isExe, hasFile, read }, id, pkg, entries) {
  for (const prefix of prefixes) {
    const dir = join(prefix, 'node_modules', pkg)
    const manifest = read(join(dir, 'package.json'))
    if (!manifest) continue
    let data
    try { data = npmCandidate(JSON.parse(manifest), id) } catch { continue }
    if (!data) continue
    const entry = rustCall('workbench.windows.npm', {manifest:data, package:pkg, id, entries})
    if (entry) {
      const script = join(dir, entry)
      if (entry.endsWith('.exe')) {
        if (isExe(script)) return { command: script }
      } else if (node && hasFile(script)) return { command: node, args: [script] }
    }
  }
}

export function windowsCatalog({
  env = process.env, home = homedir(), execPath = process.execPath, resourcesPath = process.resourcesPath,
  arch = process.arch, bridge, isExe = executable, hasFile = file, read = metadata,
} = {}) {
  const source = Object.fromEntries(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]))
  const roots = {user:home, systemRoot:source.SYSTEMROOT, windir:source.WINDIR, programFiles:source.PROGRAMFILES,
    appData:source.APPDATA, localAppData:source.LOCALAPPDATA}
  const layout = rustCall('workbench.windows.layout',roots)
  const {user,windows,program,app,data,apps,prefixes,bins} = layout
  const system = join(windows,'System32')
  const policy = rustCall('workbench.terminal.windows')
  if (read === metadata) read = path => metadata(path, policy.metadataBytes)
  const dsh = desktop({ execPath, resourcesPath, apps, isExe, hasFile, read, policy })
  const {nodes} = dsh ? rustCall('workbench.windows.layout',{...roots,resources:dsh.resources}) : layout
  const node = nodes.find(isExe)
  const find = (id, pkg, entries) => {
    const command = bins.map(dir => join(dir, id + '.exe')).find(isExe)
    if (command) return { command }
    if (pkg) return npmEntry({ prefixes, node, isExe, hasFile, read }, id, pkg, entries)
  }
  const git = apps.map(dir => join(dir, 'Git')).find(dir => isExe(join(dir, 'cmd/git.exe')))
  const bash = git && join(git, 'bin/bash.exe')
  const ps = join(system, 'WindowsPowerShell/v1.0')
  const shell = [join(program, 'PowerShell/7/pwsh.exe'), join(ps, 'powershell.exe')].find(isExe)
  const path = [system, windows, join(system, 'Wbem'), ps,
    git && join(git, 'cmd'), node && dirname(node), shell && dirname(shell)]
  // No NODE_OPTIONS, ELECTRON flags, desktop credentials, inherited PATH,
  // cross-agent API keys or cwd-based fallback when a tool looks for helpers.
  const base = {
    SystemRoot: windows, WINDIR: windows, ComSpec: join(system, 'cmd.exe'),
    ProgramFiles: program, PATHEXT: '.COM;.EXE;.BAT;.CMD', NoDefaultCurrentDirectoryInExePath: '1',
    PATH: [...new Set(path.filter(Boolean))].join(';'), LANG: source.LANG || 'en_US.UTF-8',
  }
  if (user) Object.assign(base, {
    HOME: user, USERPROFILE: user, HOMEDRIVE: user.slice(0, 2), HOMEPATH: user.slice(2),
  })
  if (app) base.APPDATA = app
  if (data) base.LOCALAPPDATA = data
  for (const key of policy.pathKeys) {
    const dir = local(source[key])
    if (dir) base[key] = dir
  }
  for (const key of policy.envKeys) {
    if (source[key]) base[key] = source[key]
  }

  const entries = [
    ...policy.tools.map(([id, name, pkg, paths]) => ({
      id, name, ...(id === 'dsh' && dsh || find(id, pkg, paths))
    })),
    { id: 'workbuddy', name: 'WorkBuddy' },
    { id: 'shell', name: '本机终端', command: shell, args: policy.shellArgs },
  ]
  const expectedBridge = bridgePath(arch)
  if (bridge === undefined) bridge = expectedBridge
  const ready = !!expectedBridge && !!local(bridge) && isExe(bridge)
  const capabilities = rustCall('workbench.terminal.availability', { ready, windows: true,
    entries: entries.map(({ id, name, command }) => ({ id, name, command: !!command })) })
  const agents = entries.map(({ id, name, command = '', args = [] }, index) => {
    const env = { ...base }
    if (id === 'shell') {
      // An interactive shell needs the trusted CLI install directories for
      // login and diagnostics. Do not inherit shell shims in chat adapters.
      const cli=dsh && join(dsh.resources,'runtime/cli/bin')
      env.PATH=[...new Set([...env.PATH.split(';'),cli,...bins].filter(Boolean))].join(';')
    }
    const config = policy.profiles[id]
    const profile = config && local(source[config])
    if (profile) env[config] = profile
    if (id === 'claude' && bash && isExe(bash)) env.CLAUDE_CODE_GIT_BASH_PATH = bash
    if (id === 'dsh') {
      env.DSH_HOME=windowsHome(source.DSH_HOME,user)
      if (dsh) env.ELECTRON_RUN_AS_NODE = '1'
    }
    return { id, name, command, args, env, ...capabilities[index] }
  })
  return { python: '', tui: '', agents }
}
