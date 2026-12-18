import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { win32 } from 'node:path'
import { windowsHome } from '../windows/setup/home.mjs'
import { bridgePath } from './windows-bridge.mjs'

const { basename, dirname, join, normalize } = win32

// Never let a relative, UNC, device or PATH-list value turn into a search
// directory. All candidates are installation locations, never the project.
function local(path) {
  if (typeof path !== 'string' || !/^[A-Za-z]:[\\/]/.test(path)) return ''
  if (/[:;*?"<>|\x00-\x1f]/.test(path.slice(2))) return ''
  const parts = path.slice(3).split(/[\\/]/)
  if (parts.some(p => /[. ]$/.test(p))) return ''
  return normalize(path)
}

function file(path) {
  try { return statSync(path).isFile() } catch { return false }
}

function metadata(path) {
  try {
    const item = statSync(path)
    if (item.isFile() && item.size <= 1024 * 1024) return readFileSync(path, 'utf8')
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

function desktop({ execPath, resourcesPath, apps, isExe, hasFile, read }) {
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
    for (const folder of ['DeepSeek Harness', 'deepseek-harness']) {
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
    for (const path of ['@deepseek-ai/dsh-desktop-host/lib/cli.js', '@deepseek-ai/dsh/lib/bin.js']) {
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
    try { data = JSON.parse(manifest) } catch { continue }
    if (data?.name !== pkg) continue
    const declared = typeof data.bin === 'string' ? data.bin : data.bin?.[id]
    for (const entry of entries) {
      // Never interpret arbitrary bin paths, shell wrappers or package scripts.
      if (declared !== entry && declared !== './' + entry) continue
      const script = join(dir, entry)
      if (entry.endsWith('.exe')) {
        if (isExe(script)) return { command: script }
      } else if (node && hasFile(script)) return { command: node, args: [script] }
    }
  }
}

export function windowsCatalog({
  env = process.env, home = homedir(), execPath = process.execPath, resourcesPath = process.resourcesPath,
  arch = process.arch, bridge = bridgePath(arch), isExe = executable, hasFile = file, read = metadata,
} = {}) {
  const source = Object.fromEntries(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]))
  const user = local(home)
  const windows = local(source.SYSTEMROOT) || local(source.WINDIR) || 'C:\\Windows'
  const system = join(windows, 'System32')
  const program = local(source.PROGRAMFILES) || join(windows.slice(0, 3), 'Program Files')
  const app = local(source.APPDATA) || (user && join(user, 'AppData/Roaming'))
  const data = local(source.LOCALAPPDATA) || (user && join(user, 'AppData/Local'))
  const apps = [program, data && join(data, 'Programs')].filter(Boolean)
  const dsh = desktop({ execPath, resourcesPath, apps, isExe, hasFile, read })
  const managed = data && join(data, 'dsh/agent-workbench/bin')
  const prefixes = [managed, app && join(app, 'npm'), data && join(data, 'npm'),
    ...apps.map(dir => join(dir, 'nodejs'))].filter(Boolean)
  const bins = [...new Set([managed, user && join(user, '.local/bin'), user && join(user, '.bun/bin'),
    user && join(user, 'scoop/shims'), ...prefixes].filter(Boolean))]
  const node = [...apps.map(dir => join(dir, 'nodejs/node.exe')),
    dsh && join(dsh.resources, 'runtime/primary-runtime/dependencies/node/bin/node.exe'),
    ...bins.map(dir => join(dir, 'node.exe'))].find(path => path && isExe(path))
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
  for (const key of ['TEMP', 'TMP', 'PROGRAMDATA', 'PROGRAMFILES(X86)', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS']) {
    if (local(source[key])) base[key] = local(source[key])
  }
  for (const key of ['USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'TZ', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY']) {
    if (source[key]) base[key] = source[key]
  }

  const entries = [
    { id: 'codex', name: 'Codex', ...find('codex', '@openai/codex', ['bin/codex.js']) },
    { id: 'claude', name: 'Claude Code', ...find('claude', '@anthropic-ai/claude-code', ['bin/claude.exe', 'cli.js']) },
    { id: 'dsh', name: 'DeepSeek Harness', ...(dsh || find('dsh', '@deepseek-ai/dsh', ['lib/bin.js'])) },
    { id: 'gemini', name: 'Gemini CLI', ...find('gemini', '@google/gemini-cli', ['bundle/gemini.js', 'dist/index.js']) },
    { id: 'opencode', name: 'OpenCode', ...find('opencode', 'opencode-ai', ['bin/opencode.exe', 'bin/opencode']) },
    { id: 'codebuddy', name: '腾讯 CodeBuddy CLI', ...find('codebuddy', '@tencent-ai/codebuddy-code', ['bin/codebuddy']) },
    { id: 'workbuddy', name: 'WorkBuddy' },
    { id: 'shell', name: '本机终端', command: shell, args: ['-NoLogo', '-NoProfile'] },
  ]
  const ready = ['x64', 'arm64'].includes(arch) && !!local(bridge) && isExe(bridge)
  const agents = entries.map(({ id, name, command = '', args = [] }) => {
    const env = { ...base }
    if (id === 'shell') {
      // An interactive shell needs the trusted CLI install directories for
      // login and diagnostics. Do not inherit shell shims in chat adapters.
      const cli=dsh && join(dsh.resources,'runtime/cli/bin')
      env.PATH=[...new Set([...env.PATH.split(';'),cli,...bins].filter(Boolean))].join(';')
    }
    const config = { codex: 'CODEX_HOME', claude: 'CLAUDE_CONFIG_DIR', dsh: 'DSH_HOME' }[id]
    if (config && local(source[config])) env[config] = local(source[config])
    if (id === 'claude' && bash && isExe(bash)) env.CLAUDE_CODE_GIT_BASH_PATH = bash
    if (id === 'dsh') {
      env.DSH_HOME=windowsHome(source.DSH_HOME,user)
      if (dsh) env.ELECTRON_RUN_AS_NODE = '1'
    }
    let reason = ''
    if (!ready) reason = '缺少本机 Windows 工作台组件，需要 x64 或 ARM64 安装包'
    else if (id === 'workbuddy') reason = '办公版暂无已验证的独立会话入口。可另选腾讯 CodeBuddy CLI'
    else if (!command) reason = id === 'shell' ? '未检测到 PowerShell' : '未检测到 ' + name + ' 可执行文件或受支持的 npm 安装'
    else if (id === 'dsh') reason = 'Windows 版支持 ACP 聊天，终端可另开 PowerShell'
    const available = ready && !!command
    return { id, name, command, args, env, chat: available && id !== 'shell', terminal: available && id !== 'dsh', reason }
  })
  return { python: '', tui: '', agents }
}
