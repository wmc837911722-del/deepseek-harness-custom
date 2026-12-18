import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { windowsCatalog } from './windows-discover.mjs'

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
    return readdirSync(root)
      .filter(name => /^v?\d+\.\d+\.\d+$/.test(name))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map(name => join(root, name, 'bin'))
  } catch { return [] }
}

function paths() {
  const home = homedir()
  const apps = ['/Applications', join(home, 'Applications')]
  const local = join(home, '.local/share/dsh/agent-workbench/bin')
  const managed = []
  try {
    const dir = statSync(local)
    if (dir.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o022)) { managed.push(local); apps.push(join(home, ".local/share/dsh/agent-workbench/apps")) }
  } catch { /* The workbench CLI directory is optional. */ }
  const folders = [
    ...['.local/bin', '.opencode/bin', '.bun/bin', '.volta/bin', '.npm-global/bin']
      .map(folder => join(home, folder)),
    '/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
    ...versions(join(home, '.local/share/mise/installs/node')),
    ...versions(join(home, '.nvm/versions/node')),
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

function environment({ folders }, command, id) {
  // Each agent authenticates via its own CLI. Never pass the desktop host's
  // IPC endpoints, startup flags, access tokens or other agents' API keys.
  const env = { HOME: homedir(), LANG: process.env.LANG || 'en_US.UTF-8' }
  for (const name of [
    'USER', 'LOGNAME', 'TMPDIR', 'TZ', 'LC_ALL', 'LC_CTYPE', 'SHELL', 'SSH_AUTH_SOCK',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy',
    'no_proxy', 'all_proxy', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'XDG_CONFIG_HOME',
    'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
    ...({ codex: ['CODEX_HOME'], claude: ['CLAUDE_CONFIG_DIR'], dsh: ['DSH_HOME'] }[id] || []),
  ]) {
    if (process.env[name]) env[name] = process.env[name]
  }
  // For npm bin links prefer their own node version. Do not shadow e.g. git
  // by adding an executable's directory when that directory is inside a project.
  const preferred = command && folders.includes(dirname(command)) ? [dirname(command)] : []
  env.PATH = [...new Set([...preferred, ...folders])].join(':')
  return env
}

function productMetadata(file) {
  const stat = statSync(file)
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('无效的产品信息')
  return JSON.parse(readFileSync(file, 'utf8'))
}

function installedTui() {
  // Running the global dsh-tui shim can install or update plugins. Only
  // launch an existing profile's own entrypoint and never bootstrap one.
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  if (!isAbsolute(home)) return ''
  const pkg = join(home, 'profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui')
  const launcher = join(pkg, 'bin/dsh-tui.js')
  try {
    return executable(launcher) && productMetadata(join(pkg, 'package.json')).name === '@deepseek-harness-tui/dsh-tui'
      ? launcher : ''
  } catch { return '' }
}

function workBuddy({ apps }) {
  // The desktop distribution happens to call its CLI "codebuddy" as well.
  // Do not treat a separate CodeBuddy install as WorkBuddy or share its login.
  let reason = '未找到 WorkBuddy 桌面版内置 CLI'
  for (const product of ['WorkBuddy', 'WorkBuddy AI']) {
    for (const root of apps) {
      const contents = join(root, product + '.app/Contents')
      const command = join(contents, 'MacOS/Electron')
      const cli = join(contents, 'Resources/app.asar.unpacked/cli')
      const script = join(cli, 'bin/codebuddy')
      if (!executable(command)) continue
      try {
        const { dataFolderName } = productMetadata(join(cli, 'product.json'))
        if (dataFolderName !== (product === 'WorkBuddy' ? '.workbuddy' : '.workbuddy-ai')) continue
        if (!statSync(script).isFile()) continue
        const bundle = readdirSync(join(cli, 'dist'))
        const tui = bundle.includes('codebuddy.js')
        if (!tui && !bundle.includes('codebuddy-headless.js')) {
          reason = '内置 CLI 为精简版，暂不支持独立会话。可另选腾讯 CodeBuddy CLI'
          continue
        }
        const dir = join(homedir(), dataFolderName)
        return {
          command, args: [script], terminal: tui, name: product,
          extra: { ELECTRON_RUN_AS_NODE: '1', WORKBUDDY_CONFIG_DIR: dir, CODEBUDDY_CONFIG_DIR: dir },
          reason: tui ? '' : '仅支持 ACP 聊天，需要在 WorkBuddy 中登录',
        }
      } catch { reason = '无法识别 WorkBuddy 内置 CLI 的版本' }
    }
  }
  return { command: '', reason }
}

export function catalog() {
  if (process.platform === 'win32') return windowsCatalog()
  const search = paths()
  const { find, managedCli, appFiles, dshFiles, python } = search
  const shell = ['/bin/zsh', '/bin/bash', '/bin/sh'].filter(executable)
  const dsh = find('dsh', dshFiles('cli/bin/dsh'))
  const tui = dsh && installedTui()
  const work = workBuddy(search)
  const entries = [
    { id: 'codex', name: 'Codex', command: find('codex', [
      ...appFiles('ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
      ...appFiles('Codex.app/Contents/Resources/codex'),
    ]) },
    { id: 'claude', name: 'Claude Code', command: find('claude') },
    { id: 'dsh', name: 'DeepSeek Harness', command: dsh,
      terminal: !!tui, chat: !!dsh,
      reason: !dsh ? '未安装 dsh' : !tui ? '支持 ACP 聊天。终端模式需要已初始化的 dsh-tui' : '' },
    { id: 'gemini', name: 'Gemini CLI', command: managedCli('gemini') },
    { id: 'opencode', name: 'OpenCode', command: managedCli('opencode') },
    { id: 'codebuddy', name: '腾讯 CodeBuddy CLI', command: managedCli('codebuddy') },
    { id: 'workbuddy', name: 'WorkBuddy', ...work },
    { id: 'shell', name: '本机终端', command: shell.includes(process.env.SHELL) ? process.env.SHELL : shell[0] || '', chat: false },
  ]
  const agents = entries.map(({ id, name, command, args = [], chat = true, terminal = true, reason, extra }) => {
    const env = { ...environment(search, command, id), ...extra }
    return {
      id, name, command, args, env, chat: !!command && chat,
      terminal: !!(command && python && terminal),
      reason: (command && terminal && !python) ? '本机终端需要 Python 3' : reason || (command ? '' : '未检测到 ' + name),
    }
  })
  return { python, tui, agents }
}

export function discoverAgents() {
  return catalog().agents
}
